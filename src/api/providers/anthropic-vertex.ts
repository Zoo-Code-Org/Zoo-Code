import { Anthropic } from "@anthropic-ai/sdk"
import { AnthropicVertex } from "@anthropic-ai/vertex-sdk"
import { GoogleAuth } from "google-auth-library"

import {
	type ModelInfo,
	type VertexModelId,
	vertexDefaultModelId,
	vertexModels,
	ANTHROPIC_DEFAULT_MAX_TOKENS,
	VERTEX_1M_CONTEXT_MODEL_IDS,
} from "@roo-code/types"

import { ApiHandlerOptions } from "../../shared/api"

import { ApiStream } from "../transform/stream"
import { addCacheBreakpoints } from "../transform/caching/vertex"
import { cacheControl, resolveCacheTtl } from "../transform/caching/ttl"
import { getModelParams } from "../transform/model-params"
import { filterNonAnthropicBlocks } from "../transform/anthropic-filter"
import {
	getAnthropicProviderReasoning,
	THINKING_BINDING_CONTROLS_BETA,
	usesThinkingBindingControls,
} from "../transform/reasoning"
import {
	convertOpenAIToolsToAnthropic,
	convertOpenAIToolChoiceToAnthropic,
} from "../../core/prompts/tools/native-tools/converters"

import { BaseProvider } from "./base-provider"
import { bridgeExternalAbortSignal, hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal"
import { assertModelResolved } from "./utils/model-resolution"
import { NOT_PROVIDED } from "./constants"
import { logVertexCredentialFallback, parseVertexJsonCredentials } from "./utils/vertex-credentials"
import type { SingleCompletionHandler, ApiHandlerCreateMessageMetadata, CompletePromptOptions } from "../index"

// https://docs.anthropic.com/en/api/claude-on-vertex-ai
export class AnthropicVertexHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	private client: AnthropicVertex

	constructor(options: ApiHandlerOptions) {
		super()

		this.options = options

		// https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-claude#regions
		const projectId = this.options.vertexProjectId ?? NOT_PROVIDED
		const region = this.options.vertexRegion ?? "us-east5"

		const parsedVertexCredentials = parseVertexJsonCredentials(this.options.vertexJsonCredentials)
		if (this.options.vertexJsonCredentials?.trim() && !parsedVertexCredentials) {
			logVertexCredentialFallback(Boolean(this.options.vertexKeyFile), true)
		}

		if (parsedVertexCredentials) {
			this.client = new AnthropicVertex({
				projectId,
				region,
				googleAuth: new GoogleAuth({
					scopes: ["https://www.googleapis.com/auth/cloud-platform"],
					credentials: parsedVertexCredentials,
				}),
				timeout: this.timeoutMs,
			})
		} else if (this.options.vertexKeyFile) {
			this.client = new AnthropicVertex({
				projectId,
				region,
				googleAuth: new GoogleAuth({
					scopes: ["https://www.googleapis.com/auth/cloud-platform"],
					keyFile: this.options.vertexKeyFile,
				}),
				timeout: this.timeoutMs,
			})
		} else {
			this.client = new AnthropicVertex({ projectId, region, timeout: this.timeoutMs })
		}
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { id, info, temperature, maxTokens, reasoning: thinking, betas } = this.getModel()
		this.validateModelResolution()

		const { supportsPromptCache } = info

		// One TTL for the whole request (ADR-0006 I4).
		const cacheTtl = resolveCacheTtl(this.options, info)

		// Filter out non-Anthropic blocks (reasoning, thoughtSignature, etc.) before sending to the API
		const sanitizedMessages = filterNonAnthropicBlocks(messages)

		const nativeToolParams = {
			tools: convertOpenAIToolsToAnthropic(metadata?.tools ?? []),
			tool_choice: convertOpenAIToolChoiceToAnthropic(metadata?.tool_choice, metadata?.parallelToolCalls),
		}

		// Bridge the external abort signal from request metadata into a per-request
		// controller so the SDK call is cancelled when the owning request is aborted
		// (or when the signal is already aborted). Without an external signal the
		// client-level timeout configured in the constructor remains the only
		// cancellation mechanism, preserving the existing behavior.
		const externalAbortSignal = metadata?.abortSignal
		const { signal: abortSignal, dispose: removeExternalAbortListener } =
			bridgeExternalAbortSignal(externalAbortSignal)

		/**
		 * Vertex API has specific limitations for prompt caching:
		 * 1. Maximum of 4 blocks can have cache_control
		 * 2. Only text blocks can be cached (images and other content types cannot)
		 * 3. Cache control can only be applied to user messages, not assistant messages
		 *
		 * Our caching strategy:
		 * - Cache the system prompt (1 block)
		 * - Cache the last text block of the second-to-last user message (1 block)
		 * - Cache the last text block of the last user message (1 block)
		 * This ensures we stay under the 4-block limit while maintaining effective caching
		 * for the most relevant context.
		 */
		const params = {
			model: id,
			max_tokens: maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
			temperature,
			thinking,
			// Cache the system prompt if caching is enabled.
			system: supportsPromptCache
				? [{ text: systemPrompt, type: "text" as const, cache_control: cacheControl(cacheTtl) }]
				: systemPrompt,
			messages: supportsPromptCache ? addCacheBreakpoints(sanitizedMessages, cacheTtl) : sanitizedMessages,
			stream: true,
			...nativeToolParams,
		} as Anthropic.Messages.MessageCreateParamsStreaming

		// and prompt caching
		const requestOptions: Anthropic.RequestOptions = {}
		if (betas?.length) {
			// Join rather than take the first entry: the header accepts a comma list, so a
			// second beta added to the builder later is not silently dropped.
			requestOptions.headers = { "anthropic-beta": betas.join(",") }
		}
		if (abortSignal) {
			requestOptions.signal = abortSignal
		}

		try {
			const stream = await this.client.messages.create(
				params,
				Object.keys(requestOptions).length > 0 ? requestOptions : undefined,
			)

			for await (const chunk of stream) {
				switch (chunk.type) {
					case "message_start": {
						const usage = chunk.message.usage

						// Per-TTL breakdown of the write total; absent when the provider
						// does not report it, leaving the split at 0.
						const cacheWrite1hTokens = usage.cache_creation?.ephemeral_1h_input_tokens

						// `output_tokens_details.thinking_tokens` decomposes the billed
						// output into internal reasoning tokens; surfaced for per-turn
						// thinking telemetry (billing already includes it in output_tokens).
						yield {
							type: "usage",
							inputTokens: usage.input_tokens || 0,
							outputTokens: usage.output_tokens || 0,
							cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
							cacheWrite1hTokens: cacheWrite1hTokens || undefined,
							cacheReadTokens: usage.cache_read_input_tokens || undefined,
							...(typeof usage.output_tokens_details?.thinking_tokens === "number"
								? { reasoningTokens: usage.output_tokens_details.thinking_tokens }
								: {}),
						}

						break
					}
					case "message_delta": {
						const deltaThinkingTokens = chunk.usage.output_tokens_details?.thinking_tokens

						yield {
							type: "usage",
							inputTokens: 0,
							outputTokens: chunk.usage.output_tokens || 0,
							...(typeof deltaThinkingTokens === "number"
								? { reasoningTokens: deltaThinkingTokens }
								: {}),
						}

						break
					}
					case "content_block_start": {
						switch (chunk.content_block.type) {
							case "text": {
								if (chunk.index > 0) {
									yield { type: "text", text: "\n" }
								}

								yield { type: "text", text: chunk.content_block.text }
								break
							}
							case "thinking": {
								if (chunk.index > 0) {
									yield { type: "reasoning", text: "\n" }
								}

								yield { type: "reasoning", text: (chunk.content_block as any).thinking }
								break
							}
							case "tool_use": {
								// Emit initial tool call partial with id and name
								yield {
									type: "tool_call_partial",
									index: chunk.index,
									id: chunk.content_block.id,
									name: chunk.content_block.name,
									arguments: undefined,
								}
								break
							}
						}

						break
					}
					case "content_block_delta": {
						switch (chunk.delta.type) {
							case "text_delta": {
								yield { type: "text", text: chunk.delta.text }
								break
							}
							case "thinking_delta": {
								yield { type: "reasoning", text: (chunk.delta as any).thinking }
								break
							}
							case "input_json_delta": {
								// Emit tool call partial chunks as arguments stream in
								yield {
									type: "tool_call_partial",
									index: chunk.index,
									id: undefined,
									name: undefined,
									arguments: (chunk.delta as any).partial_json,
								}
								break
							}
						}

						break
					}
					case "content_block_stop": {
						// Block complete - no action needed for now.
						// NativeToolCallParser handles tool call completion
						// Note: Signature for multi-turn thinking would require using stream.finalMessage()
						// after iteration completes, which requires restructuring the streaming approach.
						break
					}
				}
			}
		} finally {
			// Release the listener once the stream is consumed, whether the
			// request completed, failed, or the generator was closed early.
			removeExternalAbortListener?.()
		}
	}

	/**
	 * Stops the request when an explicitly selected model ID is not in the
	 * Vertex model list. A missing selection still resolves the default model.
	 */
	private validateModelResolution(): void {
		assertModelResolved("Anthropic Vertex", this.options.apiModelId, vertexModels)
	}

	getModel() {
		const modelId = this.options.apiModelId
		const id = modelId && Object.hasOwn(vertexModels, modelId) ? (modelId as VertexModelId) : vertexDefaultModelId
		let info: ModelInfo = vertexModels[id]

		// Check if 1M context beta should be enabled for supported models
		const supports1MContext = VERTEX_1M_CONTEXT_MODEL_IDS.includes(
			id as (typeof VERTEX_1M_CONTEXT_MODEL_IDS)[number],
		)
		const enable1MContext = supports1MContext && this.options.vertex1MContext

		// If 1M context beta is enabled, update the model info with tier pricing
		if (enable1MContext) {
			const tier = info.tiers?.[0]
			if (tier) {
				info = {
					...info,
					contextWindow: tier.contextWindow,
					inputPrice: tier.inputPrice,
					outputPrice: tier.outputPrice,
					cacheWritesPrice: tier.cacheWritesPrice,
					// Carry the tier's own TTL rate; the entry-level one was derived from
					// the 200K input price and would halve a 1M-context 1h write.
					cacheWritesPrice1h: tier.cacheWritesPrice1h ?? info.cacheWritesPrice1h,
					cacheWritesPrice12h: tier.cacheWritesPrice12h ?? info.cacheWritesPrice12h,
					cacheReadsPrice: tier.cacheReadsPrice,
				}
			}
		}

		const params = getModelParams({
			format: "anthropic",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: 0,
		})
		const thinking = getAnthropicProviderReasoning({
			modelId: id,
			model: info,
			reasoningBudget: params.reasoningBudget,
			settings: this.options,
		})

		// Build betas array for request headers
		const betas: string[] = []

		// Add 1M context beta flag if enabled for supported models
		if (enable1MContext) {
			betas.push("context-1m-2025-08-07")
		}

		if (usesThinkingBindingControls(id)) {
			betas.push(THINKING_BINDING_CONTROLS_BETA)
		}

		// The `:thinking` suffix indicates that the model is a "Hybrid"
		// reasoning model and that reasoning is required to be enabled.
		// The actual model ID honored by Anthropic's API does not have this
		// suffix.
		return {
			id: id.endsWith(":thinking") ? id.replace(":thinking", "") : id,
			info,
			betas: betas.length > 0 ? betas : undefined,
			...params,
			reasoning: thinking,
		}
	}

	async completePrompt(prompt: string, options?: CompletePromptOptions) {
		this.validateModelResolution()
		try {
			const {
				id,
				info,
				temperature,
				maxTokens = ANTHROPIC_DEFAULT_MAX_TOKENS,
				reasoning: thinking,
				betas,
			} = this.getModel()
			const { supportsPromptCache } = info

			const params = {
				model: id,
				max_tokens: maxTokens,
				temperature,
				thinking,
				messages: [
					{
						role: "user",
						content: supportsPromptCache
							? [
									{
										type: "text" as const,
										text: prompt,
										cache_control: cacheControl(resolveCacheTtl(this.options, info)),
									},
								]
							: prompt,
					},
				],
				stream: false,
			} as Anthropic.Messages.MessageCreateParamsNonStreaming

			// Build request options with abortSignal and/or timeout handling
			const requestOptions: Anthropic.RequestOptions = {}
			if (betas?.length) {
				requestOptions.headers = { "anthropic-beta": betas.join(",") }
			}
			if (options?.abortSignal) {
				requestOptions.signal = options.abortSignal
			}
			const timeoutMs = options?.timeoutMs
			// Only a usable finite positive timeout may be forwarded: the SDKs treat
			// timeout: 0 as an immediate abort and throw on negative/non-finite values.
			// Fractional delays are rounded up, matching mergeAbortSignalAndTimeout.
			if (hasUsableTimeout(timeoutMs)) {
				requestOptions.timeout = toSdkTimeoutMs(timeoutMs)
			}

			const response = await this.client.messages.create(
				params,
				Object.keys(requestOptions).length > 0 ? requestOptions : undefined,
			)
			const content = response.content.find(({ type }) => type === "text")

			return content?.type === "text" ? content.text : ""
		} catch (error) {
			if (error instanceof Error) {
				throw new Error(`Vertex completion error: ${error.message}`)
			}

			throw error
		}
	}
}
