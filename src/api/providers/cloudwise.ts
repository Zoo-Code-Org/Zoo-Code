import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	cloudWiseDefaultModelId,
	cloudWiseDefaultModelInfo,
	CLOUDWISE_DEFAULT_TEMPERATURE,
	CLOUDWISE_BASE_URL,
	providerIdentifiers,
	type ModelRecord,
} from "@roo-code/types"

import { ApiHandlerOptions, GetModelsOptions } from "../../shared/api"

import { ApiStream } from "../transform/stream"
import { convertToOpenAiMessages } from "../transform/openai-format"

import type {
	SingleCompletionHandler,
	ApiHandlerCreateMessageMetadata,
	CompletePromptOptions,
	ModelCacheScope,
} from "../index"
import { RouterProvider } from "./router-provider"
import { RequestConfigBuilder } from "./config-builder/request-config-builder"
import { getCloudWiseModels } from "./fetchers/cloudwise"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import {
	createAbortError,
	isRequestAborted,
	resolveModelWithAbort,
	throwIfAborted,
	type OpenAiRequestOptions,
} from "./utils/abort-signal"

/** Human-readable provider name used in cancellation errors. */
const CLOUDWISE_PROVIDER_LABEL = "CloudWise"

/**
 * API handler for CloudWise MaaS, an OpenAI-compatible gateway that serves
 * GLM, DeepSeek, Kimi, Qwen, Claude, Gemini and GPT models behind one endpoint.
 *
 * Routes requests through `https://api-us.cloudwise.ai/api/v1`, delegating
 * model resolution and streaming logic to the shared {@link RouterProvider}
 * base class.
 *
 * One key covers the whole catalog, exposed as a first-class provider with a
 * dynamic model list fetched from `/models` so users can switch models on the
 * fly.
 *
 * Supports text generation, reasoning content, tool calls, and non-streaming
 * prompt completion.
 */
export class CloudWiseHandler extends RouterProvider implements SingleCompletionHandler {
	/** Creates a new handler bound to the user's key and selected model. */
	constructor(options: ApiHandlerOptions) {
		super({
			options,
			name: providerIdentifiers.cloudwise,
			baseURL: options.cloudWiseBaseUrl || CLOUDWISE_BASE_URL,
			apiKey: options.cloudWiseApiKey,
			modelId: options.cloudWiseModelId,
			defaultModelId: cloudWiseDefaultModelId,
			defaultModelInfo: cloudWiseDefaultModelInfo,
		})
	}

	override getModelCacheScope(): ModelCacheScope {
		// The endpoint is overridable through cloudWiseBaseUrl, and each region
		// serves its own catalog. Without the URL in the cache key a second
		// endpoint would read the first one's models, and RouterProvider.fetchModel
		// would not refresh because the model id already exists.
		return { urlScoped: true, keyScoped: false, authScoped: false }
	}

	async fetchModels(options: GetModelsOptions, signal?: AbortSignal): Promise<ModelRecord> {
		return getCloudWiseModels({ signal, baseUrl: this.options.cloudWiseBaseUrl })
	}

	/**
	 * Streams a chat completion response, yielding typed chunks for text,
	 * reasoning, partial tool calls, and token usage.
	 */
	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const abortSignal = metadata?.abortSignal
		const { id: modelId, info } = await resolveModelWithAbort(
			() => this.fetchModel(),
			abortSignal,
			CLOUDWISE_PROVIDER_LABEL,
		)

		const openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: systemPrompt },
			...convertToOpenAiMessages(messages),
		]

		// The catalog declares `max_tokens` on every entry rather than
		// `max_completion_tokens`, so stay on that parameter.
		const body: OpenAI.Chat.ChatCompletionCreateParams = {
			model: modelId,
			messages: openAiMessages,
			temperature: this.supportsTemperature(modelId)
				? (this.options.modelTemperature ?? CLOUDWISE_DEFAULT_TEMPERATURE)
				: undefined,
			max_tokens: info.maxTokens,
			stream: true,
			stream_options: { include_usage: true },
			tools: this.convertToolsForOpenAI(metadata?.tools),
			tool_choice: metadata?.tool_choice,
			parallel_tool_calls: metadata?.parallelToolCalls ?? true,
		}

		// Bridge the caller's signal into the SDK request options so an in-flight
		// request is actually cancelled, not just detached from.
		const createOptions = new RequestConfigBuilder<OpenAiRequestOptions>().setOption("signal", abortSignal).build()
		throwIfAborted(abortSignal)

		let completion
		try {
			completion = await this.client.chat.completions.create(body, createOptions)
		} catch (error) {
			if (isRequestAborted(error, abortSignal)) {
				throw createAbortError(CLOUDWISE_PROVIDER_LABEL)
			}
			throw error
		}

		for await (const chunk of completion) {
			const delta = chunk.choices[0]?.delta

			// Reasoning models stream thinking on reasoning_content; the shared
			// helper also covers the OpenRouter-style `reasoning` fallback.
			const reasoningText = extractReasoningFromDelta(delta)
			if (reasoningText) {
				yield { type: "reasoning", text: reasoningText }
			}

			if (delta?.content) {
				yield { type: "text", text: delta.content }
			}

			// Emit raw tool call chunks - NativeToolCallParser handles state management.
			if (delta?.tool_calls) {
				for (const toolCall of delta.tool_calls) {
					yield {
						type: "tool_call_partial",
						index: toolCall.index,
						id: toolCall.id,
						name: toolCall.function?.name,
						arguments: toolCall.function?.arguments,
					}
				}
			}

			if (chunk.usage) {
				yield {
					type: "usage",
					inputTokens: chunk.usage.prompt_tokens || 0,
					outputTokens: chunk.usage.completion_tokens || 0,
					cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens || undefined,
				}
			}
		}
	}

	/**
	 * Performs a non-streaming chat completion and returns the full response text.
	 *
	 * @param prompt - The user prompt to send as a single user message.
	 * @returns The model's reply text, or an empty string if no content is returned.
	 * @throws Error with a CloudWise-specific prefix if the request fails.
	 */
	async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
		const abortSignal = options?.abortSignal
		const { id: modelId, info } = await resolveModelWithAbort(
			() => this.fetchModel(),
			abortSignal,
			CLOUDWISE_PROVIDER_LABEL,
		)

		const createOptions = new RequestConfigBuilder<OpenAiRequestOptions>().setOption("signal", abortSignal).build()
		throwIfAborted(abortSignal)

		try {
			const requestOptions: OpenAI.Chat.ChatCompletionCreateParams = {
				model: modelId,
				messages: [{ role: "user", content: prompt }],
				stream: false,
			}

			if (this.supportsTemperature(modelId)) {
				requestOptions.temperature = this.options.modelTemperature ?? CLOUDWISE_DEFAULT_TEMPERATURE
			}

			requestOptions.max_tokens = info.maxTokens

			const response = await this.client.chat.completions.create(requestOptions, createOptions)
			return response.choices[0]?.message.content || ""
		} catch (error) {
			if (isRequestAborted(error, abortSignal)) {
				throw createAbortError(CLOUDWISE_PROVIDER_LABEL)
			}
			if (error instanceof Error) {
				throw new Error(`CloudWise completion error: ${error.message}`)
			}
			throw error
		}
	}
}
