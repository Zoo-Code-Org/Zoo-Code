import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { type ModelInfo, openAiModelInfoSaneDefaults } from "@roo-code/types"

import { type ApiHandlerOptions, getModelMaxOutputTokens } from "../../shared/api"
import { TagMatcher } from "../../utils/tag-matcher"
import { ApiStream, ApiStreamUsageChunk } from "../transform/stream"
import { handleOpenAIRequestError } from "./utils/error-handler"
import { convertToOpenAiMessages } from "../transform/openai-format"

import type { SingleCompletionHandler, ApiHandlerCreateMessageMetadata, CompletePromptOptions } from "../index"
import { DEFAULT_HEADERS } from "./constants"
import { BaseProvider } from "./base-provider"
import { calculateApiCostOpenAI } from "../../shared/cost"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import { RequestConfigBuilder } from "./config-builder/request-config-builder"
import {
	bridgeExternalAbortSignal,
	createAbortError,
	hasUsableTimeout,
	mergeAbortSignalAndTimeout,
	rejectOnAbort,
	throwIfAborted,
	toSdkTimeoutMs,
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
 * name, so the stream-loop catch passes it through instead of re-prefixing it.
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
		// createMessage bridges the reusable caller signal into requestOptions, so the SDK
		// attaches its abort listener to a request-owned signal. Forward the raw caller
		// signal only when no request-owned signal arrived, so the bridge is never replaced.
		const forwardRawCallerSignal = metadata?.abortSignal !== undefined && requestOptions?.signal === undefined
		const effectiveOptions =
			hasUsableTimeout(metadata?.timeoutMs) || forwardRawCallerSignal
				? {
						...requestOptions,
						...(hasUsableTimeout(metadata?.timeoutMs)
							? { timeout: toSdkTimeoutMs(metadata.timeoutMs) }
							: {}),
						...(forwardRawCallerSignal ? { signal: metadata?.abortSignal } : {}),
					}
				: requestOptions
		return await this.client.chat.completions.create(params, effectiveOptions)
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		throwIfAborted(metadata?.abortSignal)
		const signal = metadata?.abortSignal

		// The SDK keeps abort listeners on the signal it is handed and does not detach them
		// after a response, so the reusable caller signal must not be forwarded directly:
		// hand the SDK a request-owned signal bridged to it and detach the bridge when the
		// request ends. Abort classification stays on the caller signal.
		const bridge = bridgeExternalAbortSignal(signal)
		// A subclass that overrides createStream receives this config verbatim, so the caller
		// deadline rides along here; the base createStream re-derives it either way.
		const requestConfig = new RequestConfigBuilder<OpenAiRequestConfig>()
			.setOption("signal", bridge.signal)
			.setOption("timeout", getRequestTimeoutMs(metadata?.timeoutMs))
			.build()
		// Request creation can reject before the stream exists. Some subclasses return the
		// SDK promise without awaiting it (e.g. FriendliHandler.createStream), so their own
		// catch cannot fire; normalize creation-time failures here so an abort during request
		// creation reaches Task.ts as an AbortError instead of a raw APIUserAbortError.
		try {
			let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
			try {
				// The SDK can sleep through a 429 backoff without observing the signal, so the creation
				// await is raced against it: a stop settles the request instead of waiting out the sleep.
				// Some subclasses return a thenable rather than a real promise, so normalise before racing it.
				const created = () =>
					Promise.resolve(this.createStream(systemPrompt, messages, metadata, requestConfig))
				const createdSignal = requestConfig?.signal
				stream = createdSignal
					? await rejectOnAbort(created(), createdSignal, this.providerName)
					: await created()
			} catch (error) {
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
					// Streaming-loop abort defense: the for-await above already pulled this
					// chunk; the top-of-loop break stops *processing* (and yielding) buffered
					// content that arrived after the caller's signal aborted.
					if (signal?.aborted) {
						break
					}
					// Check for provider-specific error responses (e.g., MiniMax base_resp).
					// ChatCompletionChunk has no base_resp member, so read it through an
					// unknown guard instead of casting the whole chunk.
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
			if (signal?.aborted) {
				throw handleOpenAIRequestError(createAbortError(this.providerName), this.providerName, signal)
			}

			// Process any remaining content. TagMatcher.pop() empties the chunk buffer on every
			// update, so final() yields at most one buffered chunk: the post-flush re-check below
			// is the flush defense - a cancellation landing at that yield must still surface the
			// abort contract instead of ending the stream normally on the next pull.
			for (const processedChunk of matcher.final()) {
				yield processedChunk
			}
			if (signal?.aborted) {
				throw handleOpenAIRequestError(createAbortError(this.providerName), this.providerName, signal)
			}
		} finally {
			bridge.dispose()
		}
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
		const requestTimeout = getRequestTimeoutMs(options?.timeoutMs)
		const requestSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs)
		// The SDK keeps abort listeners on the signal it is handed and does not detach them
		// after a successful response, so the reusable caller signal must not be forwarded
		// directly: hand the SDK a request-owned signal bridged to the merged signal and
		// detach the bridge when the request ends. Abort classification stays on the merged
		// signal.
		const bridge = bridgeExternalAbortSignal(requestSignal)
		const requestConfig = new RequestConfigBuilder<OpenAiRequestConfig>()
			.setOption("signal", bridge.signal)
			.setOption("timeout", requestTimeout)
			.build()

		try {
			// The SDK can sleep through a 429 backoff without observing the signal, so the response
			// await is raced against it: a stop settles the request instead of waiting out the sleep.
			// The signal still rides into the SDK call, so the active fetch is cancelled either way.
			const created = () => Promise.resolve(this.client.chat.completions.create(params, requestConfig))
			const createdSignal = requestConfig?.signal
			const response = createdSignal
				? await rejectOnAbort(created(), createdSignal, this.providerName)
				: await created()

			// A cancellation that lands while the response is in flight must not be reported as a
			// completed prompt: the response is discarded and the abort contract is raised instead.
			if (options?.abortSignal?.aborted) {
				throw handleOpenAIRequestError(
					createAbortError(this.providerName),
					this.providerName,
					options.abortSignal,
					requestSignal,
				)
			}

			// Check for provider-specific error responses (e.g., MiniMax base_resp)
			const responseAny = response as any
			if (responseAny.base_resp?.status_code && responseAny.base_resp.status_code !== 0) {
				throw new Error(
					`${this.providerName} API Error (${responseAny.base_resp.status_code}): ${responseAny.base_resp.status_msg || "Unknown error"}`,
				)
			}

			return response.choices?.[0]?.message.content || ""
		} catch (error) {
			throw handleOpenAIRequestError(error, this.providerName, options?.abortSignal, requestSignal)
		} finally {
			bridge.dispose()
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
