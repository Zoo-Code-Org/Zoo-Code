import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	commandCodeDefaultModelId,
	commandCodeDefaultModelInfo,
	COMMAND_CODE_BASE_URL,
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
import { getCommandCodeModels } from "./fetchers/command-code"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import { unwrapWithRateLimitHeaders } from "./utils/rate-limit-tracker"

/**
 * API handler for Command Code's Provider API, an OpenAI-compatible gateway
 * over Command Code's model catalog.
 *
 * Routes requests through `https://api.commandcode.ai/provider/v1`, delegating
 * model resolution and streaming logic to the shared {@link RouterProvider}
 * base class. One Command Code key covers DeepSeek, GPT, Gemini, GLM and more,
 * exposed as a first-class provider with a dynamic model list fetched from
 * `/provider/v1/models`.
 *
 * Claude models are served on the Anthropic Messages route only, so they are
 * filtered out of the fetched catalog.
 */
export class CommandCodeHandler extends RouterProvider implements SingleCompletionHandler {
	constructor(options: ApiHandlerOptions) {
		super({
			options,
			name: providerIdentifiers.commandCode,
			baseURL: COMMAND_CODE_BASE_URL,
			apiKey: options.commandCodeApiKey,
			modelId: options.commandCodeModelId,
			defaultModelId: commandCodeDefaultModelId,
			defaultModelInfo: commandCodeDefaultModelInfo,
		})
	}

	override getModelCacheScope(): ModelCacheScope {
		// The catalog is public, but it stores inferred capability metadata
		// (image/reasoning support). Serving it from the persisted cache would
		// keep stale capabilities across extension upgrades, so skip the cache.
		return { urlScoped: false, keyScoped: false, authScoped: true }
	}

	async fetchModels(options: GetModelsOptions, signal?: AbortSignal): Promise<ModelRecord> {
		const fetchOpts: [] | [{ signal: AbortSignal }] = signal ? [{ signal }] : []
		return getCommandCodeModels(options.apiKey, ...fetchOpts)
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { id: modelId, info } = await this.fetchModel()

		const openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: systemPrompt },
			...convertToOpenAiMessages(messages),
		]

		const body: OpenAI.Chat.ChatCompletionCreateParams = {
			model: modelId,
			messages: openAiMessages,
			...(this.options.modelTemperature !== undefined ? { temperature: this.options.modelTemperature } : {}),
			max_tokens: info.maxTokens,
			stream: true,
			stream_options: { include_usage: true },
			tools: this.convertToolsForOpenAI(metadata?.tools),
			tool_choice: metadata?.tool_choice,
			parallel_tool_calls: metadata?.parallelToolCalls ?? true,
		}

		// Only forward an effort the user picked explicitly; an unset/disabled
		// value sends no reasoning parameter at all.
		const effort = this.options.reasoningEffort
		if (
			this.options.enableReasoningEffort &&
			info.supportsReasoningEffort &&
			effort &&
			effort !== "disable" &&
			effort !== "none"
		) {
			;(body as unknown as Record<string, unknown>).reasoning_effort = effort
		}

		const completion = await unwrapWithRateLimitHeaders(this.name, this.client.chat.completions.create(body))

		for await (const chunk of completion) {
			const delta = chunk.choices[0]?.delta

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

	async completePrompt(prompt: string, _options?: CompletePromptOptions): Promise<string> {
		const { id: modelId, info } = await this.fetchModel()

		try {
			const body: OpenAI.Chat.ChatCompletionCreateParams = {
				model: modelId,
				messages: [{ role: "user", content: prompt }],
				...(this.options.modelTemperature !== undefined ? { temperature: this.options.modelTemperature } : {}),
				max_tokens: info.maxTokens,
				stream: false,
			}

			const response = await this.client.chat.completions.create(body)
			return response.choices[0]?.message.content || ""
		} catch (error) {
			if (error instanceof Error) {
				throw new Error(`Command Code completion error: ${error.message}`)
			}
			throw error
		}
	}
}
