import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	type ModelInfo,
	type ModelRecord,
	openAiModelInfoSaneDefaults,
	LMSTUDIO_DEFAULT_TEMPERATURE,
	providerIdentifiers,
} from "@roo-code/types"

import type { ApiHandlerOptions, GetModelsOptions } from "../../shared/api"

import { TagMatcher } from "../../utils/tag-matcher"

import { convertToOpenAiMessages } from "../transform/openai-format"
import { ApiStream } from "../transform/stream"

import { BaseProvider } from "./base-provider"
import { RequestConfigBuilder } from "./config-builder/request-config-builder"
import type {
	SingleCompletionHandler,
	ApiHandlerCreateMessageMetadata,
	CompletePromptOptions,
	ModelCacheScope,
} from "../index"
import { getModels, getModelsFromCache } from "./fetchers/modelCache"
import {
	getLMStudioModels,
	getLMStudioModelAlias,
	LmStudioModelSelectionError,
	LM_STUDIO_RESELECT_MODEL,
} from "./fetchers/lmstudio"
import { normalizeLMStudioBaseUrl } from "./utils/lmstudio"
import {
	mergeAbortSignalAndTimeout,
	throwIfAborted,
	createAbortError,
	isRequestAborted,
	isTimeoutAbort,
	settleOnAbort,
	type OpenAiRequestOptions,
} from "./utils/abort-signal"
import { createTimeoutError } from "./utils/request-timeout"
import { handleOpenAIError } from "./utils/error-handler"
import { createRequestDeadlineFetchOptions } from "./utils/request-deadlines"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"

export class LmStudioHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: OpenAI
	private readonly providerName = "LM Studio"

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options

		// LM Studio uses "noop" as a placeholder API key
		const apiKey = "noop"

		this.client = new OpenAI({
			baseURL: normalizeLMStudioBaseUrl(this.options.lmStudioBaseUrl) + "/v1",
			apiKey: apiKey,
			timeout: this.timeoutMs,
			...createRequestDeadlineFetchOptions(
				this.timeoutMs,
				this.options.lmStudioBaseUrl || "http://localhost:1234",
			),
		})
	}

	override getModelCacheScope(): ModelCacheScope {
		return { urlScoped: true, keyScoped: false, authScoped: false }
	}

	async fetchModels(options: GetModelsOptions, signal?: AbortSignal): Promise<ModelRecord> {
		const fetchOpts: [] | [{ signal: AbortSignal }] = signal ? [{ signal }] : []
		return getLMStudioModels(options.baseUrl, ...fetchOpts)
	}

	async ensureModelFetched(signal?: AbortSignal): Promise<void> {
		await this.ensureCatalogLoaded(async () => {
			const models = await getModels(
				{
					provider: providerIdentifiers.lmstudio,
					baseUrl: normalizeLMStudioBaseUrl(this.options.lmStudioBaseUrl),
				},
				this,
			)
			// getModels() does not cache an empty response, so an empty catalog must
			// stay retryable instead of being memoized as a successful load.
			return Object.keys(models).length > 0
		}, signal)
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		// Fast-fail if the caller’s stop signal already fired before we started.
		throwIfAborted(metadata?.abortSignal)

		const openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: systemPrompt },
			...convertToOpenAiMessages(messages),
		]

		// -------------------------
		// Track token usage
		// -------------------------
		const toContentBlocks = (
			blocks: Anthropic.Messages.MessageParam[] | string,
		): Anthropic.Messages.ContentBlockParam[] => {
			if (typeof blocks === "string") {
				return [{ type: "text", text: blocks }]
			}

			const result: Anthropic.Messages.ContentBlockParam[] = []
			for (const msg of blocks) {
				if (typeof msg.content === "string") {
					result.push({ type: "text", text: msg.content })
				} else if (Array.isArray(msg.content)) {
					for (const part of msg.content) {
						if (part.type === "text") {
							result.push({ type: "text", text: part.text })
						}
					}
				}
			}
			return result
		}

		// Request-local abort controller — a class field would outlive this
		// request and let concurrent requests abort each other. It is created
		// before the token counts so an abort landing while either count is
		// pending settles this generator promptly instead of waiting for the
		// count to finish.
		const requestController = new AbortController()
		const onExternalAbort = () => {
			requestController.abort()
		}
		const externalSignal = metadata?.abortSignal
		if (externalSignal) {
			// Nothing is awaited between throwIfAborted above and this registration,
			// so the signal cannot have aborted in between; the listener alone covers
			// an abort landing while either token count is pending.
			externalSignal.addEventListener("abort", onExternalAbort)
		}

		try {
			let inputTokens = 0
			try {
				inputTokens = await settleOnAbort(
					this.countTokens([{ type: "text", text: systemPrompt }, ...toContentBlocks(messages)]),
					requestController.signal,
					this.providerName,
				)
			} catch (err) {
				if (isRequestAborted(err, requestController.signal)) {
					// An abort is not a count failure: let it propagate to the
					// outer catch for normalization instead of falling back to
					// zero tokens.
					throw err
				}
				console.error("[LmStudio] Failed to count input tokens:", err)
				inputTokens = 0
			}

			let assistantText = ""
			let reasoningOutput = ""

			const params: OpenAI.Chat.ChatCompletionCreateParamsStreaming & { draft_model?: string } = {
				model: this.getModel().id,
				messages: openAiMessages,
				temperature: this.options.modelTemperature ?? LMSTUDIO_DEFAULT_TEMPERATURE,
				stream: true,
				tools: this.convertToolsForOpenAI(metadata?.tools),
				tool_choice: metadata?.tool_choice,
				parallel_tool_calls: metadata?.parallelToolCalls ?? true,
			}

			if (this.options.lmStudioSpeculativeDecodingEnabled && this.options.lmStudioDraftModelId) {
				params.draft_model = this.options.lmStudioDraftModelId
			}

			// Bridge the request-local signal into the SDK request options so the
			// in-flight request can be cancelled.
			const createOptions = new RequestConfigBuilder<OpenAiRequestOptions>()
				.setOption("signal", requestController.signal)
				.build()

			// Fast-fail if the caller aborted while countTokens() above was
			// pending — the request must not be issued once the request-local
			// signal has aborted.
			throwIfAborted(requestController.signal)

			let results
			try {
				results = await this.client.chat.completions.create(params, createOptions)
			} catch (error) {
				if (isRequestAborted(error, externalSignal)) {
					throw createAbortError("LM Studio")
				}
				this.rethrowModelSelectionError(error)
				throw handleOpenAIError(error, this.providerName)
			}

			const matcher = new TagMatcher(
				["think", "thought"],
				(chunk) =>
					({
						type: chunk.matched ? "reasoning" : "text",
						text: chunk.data,
					}) as const,
			)
			const activeToolCallIds = new Set<string>()

			for await (const chunk of results) {
				const delta = chunk.choices[0]?.delta
				const finishReason = chunk.choices[0]?.finish_reason

				// Reasoning models served by LM Studio (Qwen3, DeepSeek-R1, QwQ, ...) stream
				// their thinking in a dedicated `reasoning_content`/`reasoning` delta field
				// rather than as <think> tags inside `content`, so TagMatcher never sees it.
				const reasoningText = extractReasoningFromDelta(delta)
				if (reasoningText) {
					reasoningOutput += reasoningText
					yield { type: "reasoning", text: reasoningText }
				}

				if (delta?.content) {
					assistantText += delta.content
					for (const processedChunk of matcher.update(delta.content)) {
						yield processedChunk
					}
				}

				// Handle tool calls in stream - emit partial chunks for NativeToolCallParser
				if (delta?.tool_calls) {
					for (const toolCall of delta.tool_calls) {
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

				// Process finish_reason to emit tool_call_end events
				if (finishReason === "tool_calls") {
					for (const id of activeToolCallIds) {
						yield { type: "tool_call_end", id }
					}
					activeToolCallIds.clear()
				}
			}

			for (const processedChunk of matcher.final()) {
				yield processedChunk
			}

			let outputTokens = 0
			try {
				// Reasoning tokens are billed as output, so count them alongside the
				// visible text — otherwise thinking models under-report usage entirely.
				outputTokens = await settleOnAbort(
					this.countTokens([{ type: "text", text: reasoningOutput + assistantText }]),
					requestController.signal,
					this.providerName,
				)
			} catch (err) {
				if (isRequestAborted(err, requestController.signal)) {
					// Same as the input count above: an abort is not a count
					// failure — propagate it instead of reporting zero output
					// tokens.
					throw err
				}
				console.error("[LmStudio] Failed to count output tokens:", err)
				outputTokens = 0
			}

			// A stop can land in the microtask gap between the output count
			// settling and this generator resuming; do not report usage for an
			// aborted response.
			if (requestController.signal.aborted) {
				throw createAbortError(this.providerName)
			}

			yield {
				type: "usage",
				inputTokens,
				outputTokens,
			} as const
		} catch (error) {
			if (isRequestAborted(error, externalSignal)) {
				throw createAbortError("LM Studio")
			}
			this.rethrowModelSelectionError(error)
			throw new Error(
				"Please check the LM Studio developer logs to debug what went wrong. You may need to load the model with a larger context length to work with Zoo Code's prompts.",
			)
		} finally {
			// Cancel the in-flight SDK request if the consumer stopped iterating
			// early (break or return): the external signal may never fire in that
			// case, and only the request-local signal reaches the SDK.
			requestController.abort()
			if (externalSignal) {
				externalSignal.removeEventListener("abort", onExternalAbort)
			}
		}
	}

	private rethrowModelSelectionError(error: unknown): void {
		if (error instanceof LmStudioModelSelectionError) throw error
		if (!error || typeof error !== "object" || !("status" in error)) return
		if (error.status !== 400 && error.status !== 404) return
		const detail = "error" in error ? error.error : undefined
		const code = detail && typeof detail === "object" && "code" in detail ? detail.code : undefined
		const type = detail && typeof detail === "object" && "type" in detail ? detail.type : undefined
		const message = "message" in error && typeof error.message === "string" ? error.message : ""
		// An empty server needs a model loaded, not a new selection.
		if (/no models? loaded/i.test(message)) {
			throw new LmStudioModelSelectionError(
				"LM Studio has no model loaded. Load a model in LM Studio, or turn on just-in-time loading.",
				{ cause: error },
			)
		}
		if (
			code === "model_not_found" ||
			type === "model_not_found" ||
			/\bmodel(?: (?:["'`][^"'`]+["'`]|[\w./:@-]+))? (?:was |is )?(?:not found|does not exist|not available)\b|\bno models? found\b/i.test(
				message,
			)
		) {
			throw new LmStudioModelSelectionError(LM_STUDIO_RESELECT_MODEL, { cause: error })
		}
	}

	override getModel(): { id: string; info: ModelInfo } {
		const models = getModelsFromCache(
			{
				provider: providerIdentifiers.lmstudio,
				baseUrl: normalizeLMStudioBaseUrl(this.options.lmStudioBaseUrl),
			},
			this,
		)
		const id = this.options.lmStudioModelId || ""
		return {
			id,
			info:
				models?.[id] ?? getLMStudioModelAlias(id, this.options.lmStudioBaseUrl) ?? openAiModelInfoSaneDefaults,
		}
	}

	/**
	 * A timeout elapsing on the merged request signal is reported as the distinct TimeoutError; a
	 * caller stop as the contract AbortError. The same selection runs from the inner create catch
	 * and the outer completion catch, so it lives in one helper.
	 */
	private toCompletionAbortError(requestSignal: AbortSignal | undefined): Error {
		return isTimeoutAbort(requestSignal)
			? createTimeoutError("LM Studio", "completion request")
			: createAbortError("LM Studio")
	}

	async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
		// Fast-fail if the caller’s stop signal already fired before we started.
		throwIfAborted(options?.abortSignal)

		// Merge the external stop signal with an optional per-call timeout. A
		// timeoutMs <= 0 means "no explicit timeout" inside the util, so zero
		// never reaches the SDK as an explicit timeout.
		const requestSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs)

		try {
			// Create params object with optional draft model
			const params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming & { draft_model?: string } = {
				model: this.getModel().id,
				messages: [{ role: "user", content: prompt }],
				temperature: this.options.modelTemperature ?? LMSTUDIO_DEFAULT_TEMPERATURE,
				stream: false,
			}

			// Add draft model if speculative decoding is enabled and a draft model is specified
			if (this.options.lmStudioSpeculativeDecodingEnabled && this.options.lmStudioDraftModelId) {
				params.draft_model = this.options.lmStudioDraftModelId
			}

			// CompletePromptOptions is not createMessage metadata (no taskId), so
			// the generic builder takes the merged signal via setOption instead of
			// setAbortSignal(metadata).
			const createOptions = new RequestConfigBuilder<OpenAiRequestOptions>()
				.setOption("signal", requestSignal)
				.build()

			let response
			try {
				response = await this.client.chat.completions.create(params, createOptions)
			} catch (error) {
				if (isRequestAborted(error, requestSignal)) {
					throw this.toCompletionAbortError(requestSignal)
				}
				this.rethrowModelSelectionError(error)
				throw handleOpenAIError(error, this.providerName)
			}
			return response.choices[0]?.message.content || ""
		} catch (error) {
			if (isRequestAborted(error, requestSignal)) {
				throw this.toCompletionAbortError(requestSignal)
			}
			this.rethrowModelSelectionError(error)
			throw new Error(
				"Please check the LM Studio developer logs to debug what went wrong. You may need to load the model with a larger context length to work with Zoo Code's prompts.",
			)
		}
	}
}
