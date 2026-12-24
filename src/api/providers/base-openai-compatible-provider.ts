import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI, { APIUserAbortError } from "openai"

import { type ModelInfo, openAiModelInfoSaneDefaults } from "@roo-code/types"

import { type ApiHandlerOptions, getModelMaxOutputTokens } from "../../shared/api"
import { TagMatcher } from "../../utils/tag-matcher"
import { ApiStream, ApiStreamUsageChunk } from "../transform/stream"
import { handleOpenAIRequestError, throwIfCancelled } from "./utils/error-handler"
import { convertToOpenAiMessages } from "../transform/openai-format"

import type { SingleCompletionHandler, ApiHandlerCreateMessageMetadata, CompletePromptOptions } from "../index"
import { DEFAULT_HEADERS } from "./constants"
import { BaseProvider } from "./base-provider"
import { calculateApiCostOpenAI } from "../../shared/cost"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import { RequestConfigBuilder } from "./config-builder/request-config-builder"
import {
	bridgeExternalAbortSignal,
	mergeAbortSignalAndTimeout,
	rejectOnAbort,
	throwIfAborted,
} from "./utils/abort-signal"
import { getRequestTimeoutMs } from "./utils/request-timeout"

type BaseOpenAiCompatibleProviderOptions<ModelName extends string> = ApiHandlerOptions & {
	providerName: string
	baseURL: string
	defaultProviderModelId: ModelName
	providerModels: Record<ModelName, ModelInfo>
	defaultTemperature?: number
}

/** Subset of OpenAI.RequestOptions built per request for the abort-signal wiring. */
type OpenAiRequestConfig = {
	signal?: AbortSignal
	/** Per-request SDK timeout (ms); overrides the client-level default when set. */
	timeout?: number
}

/**
 * Provider-shaped envelope error (base_resp): the message already carries the provider
 * name, so both request catches pass it through instead of re-prefixing it. Passing it
 * through also keeps it out of the abort branch of handleOpenAIRequestError, so a caller
 * that stops in the same window still receives the verdict the provider reported.
 */
class ProviderEnvelopeError extends Error {}

export abstract class BaseOpenAiCompatibleProvider<ModelName extends string>
	extends BaseProvider
	implements SingleCompletionHandler
{
	protected readonly providerName: string
	protected readonly baseURL: string
	protected readonly defaultTemperature: number
	protected readonly defaultProviderModelId: ModelName
	protected readonly providerModels: Record<ModelName, ModelInfo>

	protected readonly options: ApiHandlerOptions

	protected client: OpenAI

	constructor({
		providerName,
		baseURL,
		defaultProviderModelId,
		providerModels,
		defaultTemperature,
		...options
	}: BaseOpenAiCompatibleProviderOptions<ModelName>) {
		super()

		this.providerName = providerName
		this.baseURL = baseURL
		this.defaultProviderModelId = defaultProviderModelId
		this.providerModels = providerModels
		this.defaultTemperature = defaultTemperature ?? 0

		this.options = options

		if (!this.options.apiKey) {
			throw new Error("API key is required")
		}

		this.client = new OpenAI({
			baseURL,
			apiKey: this.options.apiKey,
			defaultHeaders: DEFAULT_HEADERS,
			timeout: this.timeoutMs,
		})
	}

	protected async createStream(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
		requestOptions?: OpenAI.RequestOptions,
	) {
		const { id: model, info } = this.getModel()

		// Centralized cap: clamp to 20% of the context window (unless provider-specific exceptions apply)
		const max_tokens =
			getModelMaxOutputTokens({
				modelId: model,
				model: info,
				settings: this.options,
				format: "openai",
			}) ?? undefined

		const temperature = this.options.modelTemperature ?? info.defaultTemperature ?? this.defaultTemperature

		const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
			model,
			max_tokens,
			temperature,
			messages: [{ role: "system", content: systemPrompt }, ...convertToOpenAiMessages(messages)],
			stream: true,
			stream_options: { include_usage: true },
			tools: this.convertToolsForOpenAI(metadata?.tools),
			tool_choice: metadata?.tool_choice,
			parallel_tool_calls: metadata?.parallelToolCalls ?? true,
		}

		// Add thinking parameter if reasoning is enabled and model supports it
		if (this.options.enableReasoningEffort && info.supportsReasoningBinary) {
			;(params as any).thinking = { type: "enabled" }
		}

		// Creation errors are normalized once in createMessage: subclasses can override this
		// method and return the SDK promise without awaiting it, so a catch here would not
		// cover every provider.
		return await this.client.chat.completions.create(params, requestOptions)
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		throwIfAborted(metadata?.abortSignal)
		const signal = metadata?.abortSignal

		// Per-request abort wiring (RequestConfigBuilder adoption): subclasses inherit
		// it by receiving the built config as createStream's requestOptions. The bridge, not the
		// caller's signal, is what the SDK receives: OpenAI 5.23.2 attaches an anonymous abort
		// listener to whichever signal it is handed and never removes it, so a task-level signal
		// would carry one more retained listener for every request that completed. The per-request
		// SDK timeout rides along beside the bridge so a caller-supplied deadline still overrides
		// the client default. Disposal runs on each completion path below.
		const abortBridge = bridgeExternalAbortSignal(metadata?.abortSignal)
		const requestConfig = this.buildRequestConfig(abortBridge.signal, getRequestTimeoutMs(metadata?.timeoutMs))
		// Request creation can reject before the stream exists. Some subclasses return the
		// SDK promise without awaiting it (e.g. FriendliHandler.createStream), so their own
		// catch cannot fire; normalize creation-time failures here so an abort during request
		// creation reaches Task.ts as an AbortError instead of a raw APIUserAbortError.
		let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
		try {
			// The SDK can sleep through a 429 backoff without observing the signal, so the creation
			// await is raced against it: a stop settles the request instead of waiting out the sleep.
			// Some subclasses return a thenable rather than a real promise, so normalise before racing it.
			const created = () => Promise.resolve(this.createStream(systemPrompt, messages, metadata, requestConfig))
			const createdSignal = requestConfig?.signal
			stream = createdSignal ? await rejectOnAbort(created(), createdSignal, this.providerName) : await created()
		} catch (error) {
			// The request ended before a stream existed, so nothing is left to forward to.
			abortBridge.dispose()
			throw handleOpenAIRequestError(error, this.providerName, signal)
		}

		const matcher = new TagMatcher(
			["think", "thought"],
			(chunk) =>
				({
					type: chunk.matched ? "reasoning" : "text",
					text: chunk.data,
				}) as const,
		)

		let lastUsage: OpenAI.CompletionUsage | undefined
		const activeToolCallIds = new Set<string>()

		// An iterator error is normalized only after the usage record below has been handed to the
		// caller, so a mid-stream failure cannot bypass the tokens already streamed. The failure is
		// tracked beside its value because a rejection can carry `undefined`, and that rejection must
		// still reach the handler instead of ending the stream normally after partial output.
		let streamError: unknown = undefined
		let streamFailed = false

		try {
			for await (const chunk of stream) {
				// Record the counters a frame already returned before the abort check below:
				// the tokens behind a buffered frame are spent whether or not the caller
				// stopped before the loop got to process that frame. Optional chain keeps a
				// null chunk failing at the choices access, not here.
				if (chunk?.usage) {
					lastUsage = chunk.usage
				}
				// Check for provider-specific error responses (e.g., MiniMax base_resp) before
				// the abort break below. A frame already in hand is the provider's own terminal
				// verdict: a caller that stopped at the same moment must still receive that error
				// instead of an AbortError for a request the provider rejected. ChatCompletionChunk
				// has no base_resp member, so read it through an unknown guard instead of casting
				// the whole chunk.
				const chunkUnknown: unknown = chunk
				const baseResp: unknown =
					typeof chunkUnknown === "object" && chunkUnknown !== null && "base_resp" in chunkUnknown
						? (chunkUnknown as { base_resp?: unknown }).base_resp
						: undefined
				const baseRespFields =
					baseResp !== null && typeof baseResp === "object"
						? (baseResp as Record<string, unknown>)
						: undefined
				const baseRespStatusCode = baseRespFields?.["status_code"]
				const baseRespStatusMsg = baseRespFields?.["status_msg"]
				if (baseRespStatusCode && baseRespStatusCode !== 0) {
					throw new ProviderEnvelopeError(
						`${this.providerName} API Error (${baseRespStatusCode}): ${String(baseRespStatusMsg || "Unknown error")}`,
					)
				}
				// Defensive guard, nothing demonstrates it today. The for-await above has
				// already pulled this chunk, and commenting this break out leaves every suite
				// green, including the mid-stream abort case, because the guards later in this
				// loop and after it already settle the leak. Keep it so a later reorder cannot
				// start yielding post-abort content unnoticed. The envelope check above runs
				// first, so a provider verdict survives a stop.
				if (signal?.aborted) {
					break
				}

				const delta = chunk.choices?.[0]?.delta
				const finishReason = chunk.choices?.[0]?.finish_reason

				const reasoningText = extractReasoningFromDelta(delta)
				if (reasoningText) {
					yield { type: "reasoning", text: reasoningText }
				}

				if (delta?.content) {
					for (const processedChunk of matcher.update(delta.content)) {
						if (signal?.aborted) {
							break
						}
						yield processedChunk
					}
				}

				// Emit raw tool call chunks - NativeToolCallParser handles state management
				if (delta?.tool_calls) {
					for (const toolCall of delta.tool_calls) {
						if (signal?.aborted) {
							break
						}
						if (toolCall.id) {
							activeToolCallIds.add(toolCall.id)
						}
						yield {
							type: "tool_call_partial",
							index: toolCall.index,
							id: toolCall.id,
							name: toolCall.function?.name,
							arguments: toolCall.function?.arguments,
						}
					}
				}

				// Emit tool_call_end events when finish_reason is "tool_calls"
				// This ensures tool calls are finalized even if the stream doesn't properly close
				if (finishReason === "tool_calls" && activeToolCallIds.size > 0) {
					for (const id of activeToolCallIds) {
						if (signal?.aborted) {
							break
						}
						yield { type: "tool_call_end", id }
					}
					activeToolCallIds.clear()
				}
			}
		} catch (error) {
			// Normalize here, not after the usage yield: a caller that stops before the next pull must
			// still see this failure instead of an AbortError from its own later stop. The envelope
			// error already carries the provider name, so it passes through unwrapped; re-prefixing
			// it would double the name in every message below.
			streamError =
				error instanceof ProviderEnvelopeError
					? error
					: handleOpenAIRequestError(error, this.providerName, metadata?.abortSignal)
			streamFailed = true
		} finally {
			// Every exit of the consumption block lands here: normal end, an iterator
			// error, the abort-driven break, and the early return() of a caller that stops
			// mid-stream - which resumes at this finally instead of running the rest of the
			// generator. The bridge is released the moment the stream is over, never before.
			abortBridge.dispose()
		}

		// Usage before the verdict: a captured usage record must reach the caller ahead of an
		// abort or an iterator error, or the cost of the tokens already streamed disappears
		// from the task's accounting exactly when the stream stops early.
		if (lastUsage) {
			yield this.processUsageMetrics(lastUsage, this.getModel().info)
		}

		if (streamFailed) {
			throw streamError
		}

		// Post-loop abort defense: a signal that aborted while the loop was running must
		// surface the Task.ts abort contract instead of letting the stream end normally
		// with the matcher.final() content below.
		throwIfCancelled(this.providerName, signal)

		// Process any remaining content. TagMatcher.pop() empties the chunk buffer on every
		// update, so final() yields at most one buffered chunk: the post-flush re-check below
		// is the flush defense - a cancellation landing at that yield must still surface the
		// abort contract instead of ending the stream normally on the next pull.
		for (const processedChunk of matcher.final()) {
			yield processedChunk
		}
		throwIfCancelled(this.providerName, signal)
	}

	protected processUsageMetrics(usage: any, modelInfo?: ModelInfo): ApiStreamUsageChunk {
		const inputTokens = usage?.prompt_tokens || 0
		const outputTokens = usage?.completion_tokens || 0
		const cacheWriteTokens = usage?.prompt_tokens_details?.cache_write_tokens || 0
		const cacheReadTokens = usage?.prompt_tokens_details?.cached_tokens || 0

		const { totalCost } = modelInfo
			? calculateApiCostOpenAI(modelInfo, inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens)
			: { totalCost: 0 }

		return {
			type: "usage",
			inputTokens,
			outputTokens,
			cacheWriteTokens: cacheWriteTokens || undefined,
			cacheReadTokens: cacheReadTokens || undefined,
			totalCost,
		}
	}

	/**
	 * The per-request SDK options for the abort wiring: the bridge's signal, plus the
	 * per-request SDK timeout when the caller supplied one. Both routes build the same
	 * object, and subclasses reuse it so a request never hands the SDK the caller's own
	 * signal. The builder omits every option given as undefined, so a request with
	 * neither stays option-less and build() yields undefined.
	 */
	protected buildRequestConfig(signal?: AbortSignal, timeout?: number): OpenAiRequestConfig | undefined {
		return new RequestConfigBuilder<OpenAiRequestConfig>()
			.setOption("signal", signal)
			.setOption("timeout", timeout)
			.build()
	}

	async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
		throwIfAborted(options?.abortSignal)

		const { id: modelId, info: modelInfo } = this.getModel()

		const params: OpenAI.Chat.Completions.ChatCompletionCreateParams = {
			model: modelId,
			messages: [{ role: "user", content: prompt }],
		}

		// Add thinking parameter if reasoning is enabled and model supports it
		if (this.options.enableReasoningEffort && modelInfo.supportsReasoningBinary) {
			;(params as any).thinking = { type: "enabled" }
		}

		// CompletePromptOptions is not ApiHandlerCreateMessageMetadata (required taskId),
		// so the abort/timeout merge goes through setOption; the helper treats
		// timeoutMs <= 0 as "no explicit timeout". The per-request timeout is
		// forwarded as well: without it the SDK falls back to the client-level
		// default, which can still expire before a larger per-request timeoutMs.
		// Bridged rather than handed over directly: see the note in createMessage. The timeout
		// still merges in beside the bridge, so a deadline stays classifiable as a timeout while
		// the caller stays free of the SDK's per-request listener.
		const abortBridge = bridgeExternalAbortSignal(options?.abortSignal)
		const requestSignal = mergeAbortSignalAndTimeout(abortBridge.signal, options?.timeoutMs)
		const requestConfig = this.buildRequestConfig(requestSignal, getRequestTimeoutMs(options?.timeoutMs))

		try {
			// The SDK waits out a 429 backoff before its next signal check: it sleeps on Retry-After,
			// so a completion that only awaits the SDK promise can sit past its own deadline for the
			// whole sleep, and a caller stop is ignored just the same. Race the await against the
			// merged request signal, as the stream path does, and keep handing that signal to the SDK
			// so a request that is really in flight is cancelled too. The pre-empt carries the SDK's
			// own abort error instead of the provider contract error on purpose: the handler below
			// classifies the failure from the error it is given, so an expired deadline stays a timeout
			// and a stop stays a cancellation, each with the same cause chain as an SDK-reported abort.
			const created = this.client.chat.completions.create(params, requestConfig)
			const response = requestSignal
				? await rejectOnAbort(created, requestSignal, this.providerName, () => new APIUserAbortError())
				: await created

			// Check for provider-specific error responses (e.g., MiniMax base_resp) before the
			// abort check below, as the stream loop does: a response already in hand is the
			// provider's own terminal verdict, and a caller that stopped in the same window must
			// still receive it. The error type is the stream loop's, so the catch below recognises
			// it and does not re-prefix or reclassify it.
			const responseAny = response as any
			if (responseAny.base_resp?.status_code && responseAny.base_resp.status_code !== 0) {
				throw new ProviderEnvelopeError(
					`${this.providerName} API Error (${responseAny.base_resp.status_code}): ${responseAny.base_resp.status_msg || "Unknown error"}`,
				)
			}

			// A cancellation that lands while the response is in flight must not be reported as a
			// completed prompt: the response is discarded and the abort contract is raised instead.
			throwIfCancelled(this.providerName, options?.abortSignal, requestSignal)

			return response.choices?.[0]?.message.content || ""
		} catch (error) {
			// The envelope error already carries the provider name, so it passes through unwrapped:
			// re-prefixing it would double the name, and the handler below would turn it into an
			// AbortError whenever the caller stopped while the response was arriving.
			throw error instanceof ProviderEnvelopeError
				? error
				: handleOpenAIRequestError(error, this.providerName, options?.abortSignal, requestSignal)
		} finally {
			// Completion, HTTP failure and the abort-driven throw all leave the request
			// through here, so the bridge is released on whichever path the request took.
			abortBridge.dispose()
		}
	}

	override getModel() {
		const requestedId = this.options.apiModelId

		// A known model: use its predefined metadata.
		if (requestedId && requestedId in this.providerModels) {
			const id = requestedId as ModelName
			return { id, info: this.providerModels[id] }
		}

		// A user-supplied custom model that isn't in our static list (e.g. a newly
		// released Fireworks model). Honor the exact id the user configured instead
		// of silently falling back to the provider default, which would send the
		// wrong model to the API and can surface as a confusing "model not found"
		// error. Provide sane default metadata so the rest of the pipeline works.
		if (requestedId) {
			return {
				id: requestedId as ModelName,
				info: { ...openAiModelInfoSaneDefaults },
			}
		}

		// No model configured: use the provider default.
		return { id: this.defaultProviderModelId, info: this.providerModels[this.defaultProviderModelId] }
	}
}
