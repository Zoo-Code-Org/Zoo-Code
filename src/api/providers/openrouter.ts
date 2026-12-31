import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { z } from "zod"

import {
	type ModelRecord,
	ApiProviderError,
	openRouterDefaultModelId,
	openRouterDefaultModelInfo,
	OPENROUTER_DEFAULT_PROVIDER_NAME,
	OPEN_ROUTER_PROMPT_CACHING_MODELS,
	DEEP_SEEK_DEFAULT_TEMPERATURE,
	providerIdentifiers,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import type { ApiHandlerOptions, GetModelsOptions } from "../../shared/api"

import {
	convertToOpenAiMessages,
	sanitizeGeminiMessages,
	consolidateReasoningDetails,
} from "../transform/openai-format"
import { normalizeMistralToolCallId } from "../transform/mistral-format"
import { ApiStreamChunk, type ApiStreamUsageChunk } from "../transform/stream"
import { convertToR1Format } from "../transform/r1-format"
import { addCacheBreakpoints as addAnthropicCacheBreakpoints } from "../transform/caching/anthropic"
import { addCacheBreakpoints as addGeminiCacheBreakpoints } from "../transform/caching/gemini"
import { resolveCacheTtl } from "../transform/caching/ttl"
import type { OpenRouterReasoningParams } from "../transform/reasoning"
import { getModelParams } from "../transform/model-params"

import { getModels } from "./fetchers/modelCache"
import { getModelEndpoints } from "./fetchers/modelEndpointCache"
import { applyOpenRouterMoonshotK3Profile, getOpenRouterModels } from "./fetchers/openrouter"

import { DEFAULT_HEADERS, NOT_PROVIDED } from "./constants"
import { BaseProvider } from "./base-provider"
import type {
	ApiHandlerCreateMessageMetadata,
	CompletePromptOptions,
	ModelCacheScope,
	SingleCompletionHandler,
} from "../index"
import { handleOpenAIError } from "./utils/error-handler"
import { matchChatCompletionsStreamStop, type StreamStopError } from "./utils/stream-stop-error"
import {
	bridgeExternalAbortSignal,
	createAbortError,
	isRequestAborted,
	mergeAbortSignals,
	rejectOnAbort,
	settleOnAbort,
} from "./utils/abort-signal"
import { generateImageWithProvider, ImageGenerationResult } from "./utils/image-generation"
import { applyRouterToolPreferences } from "./utils/router-tool-preferences"

// Add custom interface for OpenRouter params.
type OpenRouterChatCompletionParams = OpenAI.Chat.ChatCompletionCreateParams & {
	transforms?: string[]
	include_reasoning?: boolean
	// https://openrouter.ai/docs/use-cases/reasoning-tokens
	reasoning?: OpenRouterReasoningParams
	// https://openrouter.ai/docs/features/sticky-ratings
	// Stable session identifier that OpenRouter uses for sticky routing and
	// prompt-cache affinity across consecutive requests of one task.
	session_id?: string
}

// Normalized copy of the static prompt-caching allowlist for the fallback
// lookup (#2502). Aliases are stripped of their leading `~` and dots in
// version numbers are replaced with hyphens, so a request id and an allowlist
// entry match regardless of which spelling each side uses (e.g.
// `anthropic/claude-3.5-sonnet` vs `anthropic/claude-3-5-sonnet`). Built once
// at module load; the resolved ModelInfo remains the primary authority.
function normalizePromptCacheId(id: string): string {
	return id.replace(/^~/, "").replace(/\./g, "-")
}

const OPEN_ROUTER_PROMPT_CACHING_MODELS_NORMALIZED = new Set(
	Array.from(OPEN_ROUTER_PROMPT_CACHING_MODELS, normalizePromptCacheId),
)

// Zod schema for OpenRouter error response structure (for caught exceptions)
const OpenRouterErrorResponseSchema = z.object({
	error: z
		.object({
			message: z.string().optional(),
			code: z.number().optional(),
			metadata: z
				.object({
					raw: z.string().optional(),
				})
				.optional(),
		})
		.optional(),
})

// Direct error object structure (for streaming errors passed directly)
interface OpenRouterError {
	message?: string
	code?: number
	metadata?: { raw?: string }
}

/**
 * Helper function to parse and extract error message from metadata.raw
 * metadata.raw is often a JSON encoded string that may contain .message or .error fields
 * Example structures:
 * - {"message": "Error text"}
 * - {"error": "Error text"}
 * - {"error": {"message": "Error text"}}
 * - {"type":"error","error":{"type":"invalid_request_error","message":"tools: Tool names must be unique."}}
 */
function extractErrorFromMetadataRaw(raw: string | undefined): string | undefined {
	if (!raw) {
		return undefined
	}

	try {
		const parsed = JSON.parse(raw)
		// Check for common error message fields
		if (typeof parsed === "object" && parsed !== null) {
			// Check for direct message field
			if (typeof parsed.message === "string") {
				return parsed.message
			}
			// Check for nested error.message field (e.g., Anthropic error format)
			if (typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.message === "string") {
				return parsed.error.message
			}
			// Check for error as a string
			if (typeof parsed.error === "string") {
				return parsed.error
			}
		}
		// If we can't extract a specific field, return the raw string
		return raw
	} catch {
		// If it's not valid JSON, return as-is
		return raw
	}
}

// See `OpenAI.Chat.Completions.ChatCompletionChunk["usage"]`
// `CompletionsAPI.CompletionUsage`
// See also: https://openrouter.ai/docs/use-cases/usage-accounting
interface CompletionUsage {
	completion_tokens?: number
	completion_tokens_details?: {
		reasoning_tokens?: number
	}
	prompt_tokens?: number
	prompt_tokens_details?: {
		cached_tokens?: number
		// OpenRouter reports cache creation separately from cache reads
		// (https://openrouter.ai/docs/use-cases/usage-accounting).
		cache_write_tokens?: number
	}
	total_tokens?: number
	cost?: number | null
	is_byok?: boolean
	cost_details?: {
		upstream_inference_cost?: number | null
	} | null
}

export class OpenRouterHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: OpenAI
	protected models: ModelRecord = {}
	protected endpoints: ModelRecord = {}
	private currentReasoningDetails: any[] = []

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options

		const baseURL = this.options.openRouterBaseUrl || "https://openrouter.ai/api/v1"
		const apiKey = this.options.openRouterApiKey ?? NOT_PROVIDED

		this.client = new OpenAI({ baseURL, apiKey, defaultHeaders: DEFAULT_HEADERS, timeout: this.timeoutMs })
	}

	override getModelCacheScope(): ModelCacheScope {
		return { urlScoped: false, keyScoped: false, authScoped: false }
	}

	async fetchModels(_options: GetModelsOptions, signal?: AbortSignal): Promise<ModelRecord> {
		const fetchOpts: [] | [{ signal: AbortSignal }] = signal ? [{ signal }] : []
		return getOpenRouterModels(undefined, ...fetchOpts)
	}

	/**
	 * Whether the user pinned a concrete OpenRouter upstream provider. The
	 * "[default]" sentinel means "let OpenRouter choose", so it behaves like no
	 * selection at all.
	 */
	private get hasSpecificProvider(): boolean {
		return (
			Boolean(this.options.openRouterSpecificProvider) &&
			this.options.openRouterSpecificProvider !== OPENROUTER_DEFAULT_PROVIDER_NAME
		)
	}

	async ensureModelFetched(signal?: AbortSignal): Promise<void> {
		await this.ensureCatalogLoaded(async () => {
			await this.fetchModel()
			// fetchModel() returns model info, not the catalog, so report emptiness
			// from the catalogs it assigned: an empty response must stay retryable.
			// With a specific provider selected, the endpoint catalog is what
			// getModel() uses, so an empty endpoint response is a failed load even
			// when the model-level catalog arrived.
			const hasModels = Object.keys(this.models).length > 0
			const hasEndpoints = Object.keys(this.endpoints).length > 0
			return hasModels && (!this.hasSpecificProvider || hasEndpoints)
		}, signal)
	}

	getReasoningDetails(): any[] | undefined {
		return this.currentReasoningDetails.length > 0 ? this.currentReasoningDetails : undefined
	}

	/**
	 * Handle OpenRouter streaming error response and report to telemetry.
	 * OpenRouter may include metadata.raw with the actual upstream provider error.
	 * This method is the single capture point for mid-stream OpenRouter errors:
	 * it throws the same ApiProviderError instance it captured, and
	 * TelemetryService#captureException marks that instance, so an enclosing
	 * catch that captures the re-thrown error is a no-op instead of a second
	 * $exception event (issue #513, Bug 4).
	 * The error now exposes status and the ApiProviderError name.
	 * Retry messages can use status to show the localized error body.
	 * @param error The error object (not wrapped - receives the error directly)
	 */
	private handleStreamingError(error: OpenRouterError, modelId: string, operation: string): never {
		const rawErrorMessage = extractErrorFromMetadataRaw(error?.metadata?.raw) || error?.message || "Unknown error"

		const apiError = Object.assign(
			new ApiProviderError(
				error?.code === undefined
					? rawErrorMessage
					: `${providerIdentifiers.openrouter} API Error ${error.code}: ${rawErrorMessage}`,
				providerIdentifiers.openrouter,
				modelId,
				operation,
				error?.code,
			),
			{ status: error?.code, error },
		)

		TelemetryService.instance.captureException(apiError)

		throw apiError
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): AsyncGenerator<ApiStreamChunk> {
		// Bridge the external abort signal with the shared helper: the helper owns the
		// pre-abort guard, the once-only listener, and the handle that the finally block
		// below uses to detach it. The helper does not expose its controller, so this
		// generator keeps one of its own for the teardown abort - abandoning the generator
		// (early break or a downstream error) must still cancel the in-flight request. The
		// two signals are merged so either cancellation reaches the SDK; with no external
		// signal the request still gets a signal, as before, and the client-level timeout
		// remains the default safety net.
		const { signal: bridgedSignal, dispose: removeExternalAbortListener } = bridgeExternalAbortSignal(
			metadata?.abortSignal,
		)
		const teardownController = new AbortController()
		const requestSignal = bridgedSignal
			? mergeAbortSignals(bridgedSignal, teardownController.signal)
			: teardownController.signal

		try {
			// The request was already aborted before we started: fail fast without calling the API.
			if (requestSignal.aborted) {
				throw createAbortError(providerIdentifiers.openrouter)
			}

			// Model discovery is not signal-aware: race it against the per-request signal so an
			// abort during the lookup rejects with AbortError instead of calling the API with an
			// already-aborted signal.
			const model = await rejectOnAbort(this.fetchModel(), requestSignal, providerIdentifiers.openrouter)

			let { id: modelId, maxTokens, temperature, topP, reasoning } = model

			// Reset reasoning_details accumulator for this request
			this.currentReasoningDetails = []

			// OpenRouter sends reasoning tokens by default for Gemini 2.5 Pro models
			// even if you don't request them. This is not the default for
			// other providers (including Gemini), so we need to explicitly disable
			// them unless the user has explicitly configured reasoning.
			// Note: Gemini 3 models use reasoning_details format with thought signatures,
			// but we handle this via skip_thought_signature_validator injection below.
			if (
				(modelId === "google/gemini-2.5-pro-preview" || modelId === "google/gemini-2.5-pro") &&
				typeof reasoning === "undefined"
			) {
				reasoning = { exclude: true }
			}

			// Convert Anthropic messages to OpenAI format.
			// Pass normalization function for Mistral compatibility (requires 9-char alphanumeric IDs)
			const isMistral = modelId.toLowerCase().includes("mistral")
			let openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
				{ role: "system", content: systemPrompt },
				...convertToOpenAiMessages(
					messages,
					isMistral ? { normalizeToolCallId: normalizeMistralToolCallId } : undefined,
				),
			]

			// DeepSeek highly recommends using user instead of system role.
			const isR1 = modelId.startsWith("deepseek/deepseek-r1") || modelId === "perplexity/sonar-reasoning"
			if (isR1) {
				// R1 format folds the system prompt into the first user message.
				openAiMessages = convertToR1Format([{ role: "user", content: systemPrompt }, ...messages])
			}

			// Process reasoning_details when switching models to Gemini.
			const isGemini = modelId.startsWith("google/gemini")

			// For Gemini models with native protocol:
			// 1. Sanitize messages to handle thought signature validation issues.
			//    This must happen BEFORE fake encrypted block injection to avoid injecting for
			//    tool calls that will be dropped due to missing/mismatched reasoning_details.
			// 2. Inject fake reasoning.encrypted block for tool calls without existing encrypted reasoning.
			//    This is required when switching from other models to Gemini to satisfy API validation.
			//    Per OpenRouter documentation (conversation with Toven, Nov 2025):
			//    - Create ONE reasoning_details entry per assistant message with tool calls
			//    - Set `id` to the FIRST tool call's ID from the tool_calls array
			//    - Set `data` to "skip_thought_signature_validator" to bypass signature validation
			//    - Set `index` to 0
			// See: https://github.com/cline/cline/issues/8214
			if (isGemini) {
				// Step 1: Sanitize messages - filter out tool calls with missing/mismatched reasoning_details
				openAiMessages = sanitizeGeminiMessages(openAiMessages, modelId)

				// Step 2: Inject fake reasoning.encrypted block for tool calls that survived sanitization
				openAiMessages = openAiMessages.map((msg) => {
					if (msg.role === "assistant") {
						const toolCalls = (msg as any).tool_calls as any[] | undefined
						const existingDetails = (msg as any).reasoning_details as any[] | undefined

						// Only inject if there are tool calls and no existing encrypted reasoning
						if (toolCalls && toolCalls.length > 0) {
							const hasEncrypted = existingDetails?.some((d) => d.type === "reasoning.encrypted") ?? false

							if (!hasEncrypted) {
								// Create ONE fake encrypted block with the FIRST tool call's ID
								// This is the documented format from OpenRouter for skipping thought signature validation
								const fakeEncrypted = {
									type: "reasoning.encrypted",
									data: "skip_thought_signature_validator",
									id: toolCalls[0].id,
									format: "google-gemini-v1",
									index: 0,
								}

								return {
									...msg,
									reasoning_details: [...(existingDetails ?? []), fakeEncrypted],
								}
							}
						}
					}
					return msg
				})
			}

			// https://openrouter.ai/docs/features/prompt-caching
			// The static allowlist is a compatibility fallback for records cached
			// before the fetcher started deriving `supportsPromptCache` from the
			// model's `input_cache_read` pricing. The resolved ModelInfo is the
			// authority, so new and renamed model ids (e.g.
			// `anthropic/claude-opus-4.8`) are cacheable without a code change
			// (#2502). The fallback compares the normalized id (dots and `~`
			// aliases folded) against the normalized allowlist, so both dot and
			// hyphen spellings of a version number match in either direction.
			if (
				model.info.supportsPromptCache === true ||
				OPEN_ROUTER_PROMPT_CACHING_MODELS_NORMALIZED.has(normalizePromptCacheId(modelId))
			) {
				// OpenRouter aliases can be prefixed with `~` (e.g.
				// `~google/gemini-*-latest`), so the provider prefix must be read
				// after stripping it, or these ids would fall through to the
				// Anthropic breaker.
				const bareModelId = modelId.replace(/^~/, "")
				if (bareModelId.startsWith("google")) {
					// Gemini markers keep their default TTL: ADR-0006 scopes the knob to
					// Anthropic-shaped markers only, and Gemini has no 1h class.
					addGeminiCacheBreakpoints(systemPrompt, openAiMessages)
				} else if (!isR1) {
					// Capability comes from the resolved ModelInfo, never from the id.
					// R1 is excluded: the Anthropic breaker overwrites messages[0],
					// which holds the folded system prompt plus the first user turn,
					// and restoring it re-inserts the system prompt twice (or drops
					// both when the first user content is a multimodal array).
					// DeepSeek-recommended user-role folding stays untouched.
					addAnthropicCacheBreakpoints(
						systemPrompt,
						openAiMessages,
						resolveCacheTtl(this.options, model.info),
					)
				}
			}

			// https://openrouter.ai/docs/transforms
			const completionParams: OpenRouterChatCompletionParams = {
				model: modelId,
				// OpenRouter recommends a stable `session_id` for agent workflows so
				// sticky routing pins consecutive turns of one task to the same
				// endpoint, letting cache affinity form after the first request
				// instead of only after a detected cache hit (#1277).
				...(metadata?.taskId && { session_id: metadata.taskId }),
				...(maxTokens && maxTokens > 0 && { max_tokens: maxTokens }),
				temperature,
				top_p: topP,
				messages: openAiMessages,
				stream: true,
				// Only include provider if openRouterSpecificProvider is not "[default]".
				...(this.options.openRouterSpecificProvider &&
					this.options.openRouterSpecificProvider !== OPENROUTER_DEFAULT_PROVIDER_NAME && {
						provider: {
							order: [this.options.openRouterSpecificProvider],
							only: [this.options.openRouterSpecificProvider],
							allow_fallbacks: false,
						},
					}),
				...(reasoning && { reasoning }),
				tools: this.convertToolsForOpenAI(metadata?.tools),
				tool_choice: metadata?.tool_choice,
			}

			// Add Anthropic beta header for fine-grained tool streaming when using Anthropic models
			// and pass the per-request signal so external aborts cancel the in-flight stream.
			const requestOptions: OpenAI.RequestOptions = {
				...(modelId.startsWith("anthropic/")
					? { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } }
					: undefined),
				signal: requestSignal,
			}

			let stream
			try {
				// openai@5.23.2 inspects the request signal before the first attempt and after a retry
				// sleep has already ended, so a cancellation that lands during the backoff would leave this
				// await pending until the sleep finishes. settleOnAbort cuts the wait and rejects with the
				// contract AbortError; the SDK promise keeps running on, exactly as before.
				stream = await settleOnAbort(
					this.client.chat.completions.create(completionParams, requestOptions),
					requestSignal,
					providerIdentifiers.openrouter,
				)
			} catch (error) {
				// Aborted requests are user-initiated: surface them as AbortError instead of
				// a completion error (and keep them out of exception telemetry). The SDK reports its own
				// cancellations (APIUserAbortError / "Request was aborted.") that the merged signal never
				// saw, so recognize those too (precedent: requesty.ts, zoo-gateway.ts).
				if (isRequestAborted(error, requestSignal)) {
					throw createAbortError(providerIdentifiers.openrouter)
				}
				// Try to parse as OpenRouter error structure using Zod
				const parseResult = OpenRouterErrorResponseSchema.safeParse(error)

				if (parseResult.success && parseResult.data.error) {
					const openRouterError = parseResult.data
					const rawString = openRouterError.error?.metadata?.raw
					const parsedError = extractErrorFromMetadataRaw(rawString)
					const rawErrorMessage = parsedError || openRouterError.error?.message || "Unknown error"

					const apiError = Object.assign(
						new ApiProviderError(
							rawErrorMessage,
							providerIdentifiers.openrouter,
							modelId,
							"createMessage",
							openRouterError.error?.code,
						),
						{
							status: openRouterError.error?.code,
							error: openRouterError.error,
						},
					)

					TelemetryService.instance.captureException(apiError)
					throw handleOpenAIError(error, providerIdentifiers.openrouter)
				} else {
					// Fallback for non-OpenRouter errors
					const errorMessage = error instanceof Error ? error.message : String(error)
					const apiError = new ApiProviderError(
						errorMessage,
						providerIdentifiers.openrouter,
						modelId,
						"createMessage",
					)
					TelemetryService.instance.captureException(apiError)
					throw handleOpenAIError(error, providerIdentifiers.openrouter)
				}
			}

			let lastUsage: CompletionUsage | undefined = undefined
			// Accumulator for reasoning_details FROM the API.
			// We preserve the original shape of reasoning_details to prevent malformed responses.
			const reasoningDetailsAccumulator = new Map<
				string,
				{
					type: string
					text?: string
					summary?: string
					data?: string
					id?: string | null
					format?: string
					signature?: string
					index: number
				}
			>()

			const toUsageChunk = (usage: CompletionUsage): ApiStreamUsageChunk => ({
				type: "usage",
				inputTokens: usage.prompt_tokens || 0,
				outputTokens: usage.completion_tokens || 0,
				cacheReadTokens: usage.prompt_tokens_details?.cached_tokens,
				cacheWriteTokens: usage.prompt_tokens_details?.cache_write_tokens,
				reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
				// BYOK inference is billed separately. Other routes include it in cost.
				totalCost:
					(usage.cost ?? 0) +
					(usage.is_byok === true ? (usage.cost_details?.upstream_inference_cost ?? 0) : 0),
			})

			// Track whether we've yielded displayable text from reasoning_details.
			// When reasoning_details has displayable content (reasoning.text or reasoning.summary),
			// we skip yielding the top-level reasoning field to avoid duplicate display.
			let hasYieldedReasoningFromDetails = false
			const activeToolCallIds = new Set<string>()
			// Set when a content filter or refusal stop is seen. The loop keeps
			// draining so the final usage chunk is still captured, and the stop error
			// carries that usage to the task loop (#2769).
			let streamStop: StreamStopError | undefined

			try {
				for await (const chunk of stream) {
					// The iterator can keep delivering buffered chunks after the abort has already
					// fired (openai@5.23.2 swallows the mid-stream AbortError), so re-check the
					// signal before processing each chunk. The yields below are synchronous (there
					// is no await between this check and them), so nothing is emitted once the
					// signal aborts.
					// A yield suspends this generator: the consumer can abort while it is paused
					// and we would resume without re-checking. One SDK chunk can yield several
					// events, so every yield below is guarded, not just the loop entry.
					const abortIfSignalled = () => {
						if (requestSignal.aborted) {
							throw createAbortError(providerIdentifiers.openrouter)
						}
					}
					abortIfSignalled()

					// OpenRouter returns an error object instead of the OpenAI SDK throwing an error.
					if ("error" in chunk) {
						this.handleStreamingError(chunk.error as OpenRouterError, modelId, "createMessage")
					}

					const delta = chunk.choices[0]?.delta
					const finishReason = chunk.choices[0]?.finish_reason

					streamStop ??= matchChatCompletionsStreamStop(finishReason)

					if (delta) {
						// Handle reasoning_details array format (used by Gemini 3, Claude, OpenAI o-series, etc.)
						// See: https://openrouter.ai/docs/use-cases/reasoning-tokens#preserving-reasoning-blocks
						// Priority: Check for reasoning_details first, as it's the newer format
						const deltaWithReasoning = delta as typeof delta & {
							reasoning_details?: Array<{
								type: string
								text?: string
								summary?: string
								data?: string
								id?: string | null
								format?: string
								signature?: string
								index?: number
							}>
						}

						if (
							deltaWithReasoning.reasoning_details &&
							Array.isArray(deltaWithReasoning.reasoning_details)
						) {
							for (const detail of deltaWithReasoning.reasoning_details) {
								const index = detail.index ?? 0
								const key = `${detail.type}-${index}`
								const existing = reasoningDetailsAccumulator.get(key)

								if (existing) {
									// Accumulate text/summary/data for existing reasoning detail. Only
									// strings accumulate: a non-string fragment would coerce the stored
									// value (e.g. "x[object Object]") and be replayed in later requests.
									if (typeof detail.text === "string") {
										existing.text = (existing.text || "") + detail.text
									}
									if (typeof detail.summary === "string") {
										existing.summary = (existing.summary || "") + detail.summary
									}
									if (typeof detail.data === "string") {
										existing.data = (existing.data || "") + detail.data
									}
									// Update other fields if provided
									if (detail.id !== undefined) existing.id = detail.id
									if (detail.format !== undefined) existing.format = detail.format
									if (detail.signature !== undefined) existing.signature = detail.signature
								} else {
									// Start new reasoning detail accumulation
									reasoningDetailsAccumulator.set(key, {
										type: detail.type,
										text: typeof detail.text === "string" ? detail.text : undefined,
										summary: typeof detail.summary === "string" ? detail.summary : undefined,
										data: typeof detail.data === "string" ? detail.data : undefined,
										id: detail.id,
										format: detail.format,
										signature: detail.signature,
										index,
									})
								}

								// Yield text for display (still fragmented for live streaming)
								// Only reasoning.text and reasoning.summary have displayable content
								// reasoning.encrypted is intentionally skipped as it contains redacted content
								let reasoningText: string | undefined
								if (detail.type === "reasoning.text" && typeof detail.text === "string") {
									reasoningText = detail.text
								} else if (detail.type === "reasoning.summary" && typeof detail.summary === "string") {
									reasoningText = detail.summary
								}

								if (reasoningText) {
									hasYieldedReasoningFromDetails = true
									abortIfSignalled()
									yield { type: "reasoning", text: reasoningText }
								}
							}
						}

						// Handle top-level reasoning field for UI display.
						// Skip if we've already yielded from reasoning_details to avoid duplicate display.
						if ("reasoning" in delta && delta.reasoning && typeof delta.reasoning === "string") {
							if (!hasYieldedReasoningFromDetails) {
								abortIfSignalled()
								yield { type: "reasoning", text: delta.reasoning }
							}
						}

						// Emit raw tool call chunks - NativeToolCallParser handles state management
						if ("tool_calls" in delta && Array.isArray(delta.tool_calls)) {
							for (const toolCall of delta.tool_calls) {
								if (toolCall.id) {
									activeToolCallIds.add(toolCall.id)
								}
								abortIfSignalled()
								yield {
									type: "tool_call_partial",
									index: toolCall.index,
									id: toolCall.id,
									name: toolCall.function?.name,
									arguments: toolCall.function?.arguments,
								}
							}
						}

						if (delta.content) {
							abortIfSignalled()
							yield { type: "text", text: delta.content }
						}
					}

					// Process finish_reason to emit tool_call_end events
					// This ensures tool calls are finalized even if the stream doesn't properly close
					if (finishReason === "tool_calls") {
						for (const id of activeToolCallIds) {
							abortIfSignalled()
							yield { type: "tool_call_end", id }
						}
						activeToolCallIds.clear()
					}

					if (chunk.usage) {
						lastUsage = chunk.usage
					}
				}
			} catch (error) {
				// Normalize abort-driven stream failures (SDK abort or timeout errors) to a
				// DOM-standard AbortError so callers can detect the aborted request, including the abort
				// shapes the SDK reports on its own without our signal firing.
				if (isRequestAborted(error, requestSignal)) {
					throw createAbortError(providerIdentifiers.openrouter)
				}
				if (!streamStop) {
					throw error
				}
				// A failed usage read cannot replace a stop the provider already reported.
				streamStop.cause = error
			}

			// openai@5.23.2's stream iterator swallows a mid-stream AbortError and returns
			// normally instead of throwing, so the catch below would never run: without this
			// check, createMessage completes silently after yielding partial output.
			// Caller abort also wins over a buffered StreamStopError.
			if (requestSignal.aborted) {
				throw createAbortError(providerIdentifiers.openrouter)
			}

			// After streaming completes, consolidate and store reasoning_details from the API.
			// This filters out corrupted encrypted blocks (missing `data`) and consolidates by index.
			if (reasoningDetailsAccumulator.size > 0) {
				const rawDetails = Array.from(reasoningDetailsAccumulator.values())
				this.currentReasoningDetails = consolidateReasoningDetails(rawDetails)
			}

			// A stopped response is never a complete one: report the stop instead of
			// the usage chunk. The usage rides on the error so the task loop can
			// still record it (#2769).
			if (streamStop) {
				if (lastUsage) {
					streamStop.usage = toUsageChunk(lastUsage)
				}
				throw streamStop
			}

			if (lastUsage) {
				yield toUsageChunk(lastUsage)
			}
		} finally {
			// Detach on every exit path - completion, failure, abort, or the consumer
			// closing the generator - so the listener never outlives this request.
			removeExternalAbortListener()
			// Cancel the in-flight request when the consumer abandons the generator
			// (early break / downstream error). No-op once the stream has completed
			// or the signal is already aborted.
			teardownController.abort()
		}
	}

	public async fetchModel() {
		const [models, endpoints] = await Promise.all([
			getModels({ provider: providerIdentifiers.openrouter }, this),
			getModelEndpoints(
				{
					router: providerIdentifiers.openrouter,
					modelId: this.options.openRouterModelId,
					endpoint: this.options.openRouterSpecificProvider,
				},
				this,
			),
		])

		this.models = models
		this.endpoints = endpoints

		return this.getModel()
	}

	override getModel() {
		const id = this.options.openRouterModelId ?? openRouterDefaultModelId
		let info = this.models[id] ?? openRouterDefaultModelInfo

		// If a specific provider is requested, use the endpoint for that provider.
		if (this.options.openRouterSpecificProvider && this.endpoints[this.options.openRouterSpecificProvider]) {
			info = this.endpoints[this.options.openRouterSpecificProvider]
		}

		// Re-apply the Moonshot K3 profile at consumption time: model records are
		// persisted in the model cache, so records cached before the profile existed
		// still carry the fabricated max_tokens value and a boolean
		// supportsReasoningEffort with no default effort.
		info = applyOpenRouterMoonshotK3Profile(id, info)

		// Apply tool preferences for models accessed through routers (OpenAI, Gemini)
		info = applyRouterToolPreferences(id, info)

		const isDeepSeekR1 = id.startsWith("deepseek/deepseek-r1") || id === "perplexity/sonar-reasoning"

		const params = getModelParams({
			format: "openrouter",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: isDeepSeekR1 ? DEEP_SEEK_DEFAULT_TEMPERATURE : 0,
		})

		return { id, info, topP: isDeepSeekR1 ? 0.95 : undefined, ...params }
	}

	async completePrompt(prompt: string, _options?: CompletePromptOptions) {
		const { id: modelId, maxTokens, temperature, reasoning } = await this.fetchModel()

		const completionParams: OpenRouterChatCompletionParams = {
			model: modelId,
			max_tokens: maxTokens,
			temperature,
			messages: [{ role: "user", content: prompt }],
			stream: false,
			// Only include provider if openRouterSpecificProvider is not "[default]".
			...(this.options.openRouterSpecificProvider &&
				this.options.openRouterSpecificProvider !== OPENROUTER_DEFAULT_PROVIDER_NAME && {
					provider: {
						order: [this.options.openRouterSpecificProvider],
						only: [this.options.openRouterSpecificProvider],
						allow_fallbacks: false,
					},
				}),
			...(reasoning && { reasoning }),
		}

		// Add Anthropic beta header for fine-grained tool streaming when using Anthropic models
		const requestOptions = modelId.startsWith("anthropic/")
			? { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } }
			: undefined

		let response

		try {
			response = await this.client.chat.completions.create(completionParams, requestOptions)
		} catch (error) {
			// Try to parse as OpenRouter error structure using Zod
			const parseResult = OpenRouterErrorResponseSchema.safeParse(error)

			if (parseResult.success && parseResult.data.error) {
				const openRouterError = parseResult.data
				const rawString = openRouterError.error?.metadata?.raw
				const parsedError = extractErrorFromMetadataRaw(rawString)
				const rawErrorMessage = parsedError || openRouterError.error?.message || "Unknown error"

				const apiError = Object.assign(
					new ApiProviderError(
						rawErrorMessage,
						providerIdentifiers.openrouter,
						modelId,
						"completePrompt",
						openRouterError.error?.code,
					),
					{
						status: openRouterError.error?.code,
						error: openRouterError.error,
					},
				)

				TelemetryService.instance.captureException(apiError)
				throw handleOpenAIError(error, providerIdentifiers.openrouter)
			} else {
				// Fallback for non-OpenRouter errors
				const errorMessage = error instanceof Error ? error.message : String(error)
				const apiError = new ApiProviderError(
					errorMessage,
					providerIdentifiers.openrouter,
					modelId,
					"completePrompt",
				)
				TelemetryService.instance.captureException(apiError)
				throw handleOpenAIError(error, providerIdentifiers.openrouter)
			}
		}

		if ("error" in response) {
			this.handleStreamingError(response.error as OpenRouterError, modelId, "completePrompt")
		}

		const completion = response as OpenAI.Chat.ChatCompletion
		const choice = completion.choices[0]
		const stop = matchChatCompletionsStreamStop(choice?.finish_reason)
		if (stop) throw stop
		return choice?.message?.content || ""
	}

	/**
	 * Generate an image using OpenRouter's image generation API (chat completions with modalities)
	 * Note: OpenRouter only supports the chat completions approach, not the /images/generations endpoint
	 * @param prompt The text prompt for image generation
	 * @param model The model to use for generation
	 * @param apiKey The OpenRouter API key (must be explicitly provided)
	 * @param inputImage Optional base64 encoded input image data URL
	 * @returns The generated image data and format, or an error
	 */
	async generateImage(
		prompt: string,
		model: string,
		apiKey: string,
		inputImage?: string,
	): Promise<ImageGenerationResult> {
		if (!apiKey) {
			return {
				success: false,
				error: "OpenRouter API key is required for image generation",
			}
		}

		const baseURL = this.options.openRouterBaseUrl || "https://openrouter.ai/api/v1"

		// OpenRouter only supports chat completions approach for image generation
		return generateImageWithProvider({
			baseURL,
			authToken: apiKey,
			model,
			prompt,
			inputImage,
		})
	}
}
