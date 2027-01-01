import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	deepSeekModels,
	deepSeekDefaultModelId,
	DEEP_SEEK_DEFAULT_TEMPERATURE,
	OPENAI_AZURE_AI_INFERENCE_PATH,
	type ModelRecord,
	DeepSeekModelId,
} from "@roo-code/types"

import type { ApiHandlerOptions, GetModelsOptions } from "../../shared/api"

import { ApiStream, ApiStreamUsageChunk } from "../transform/stream"
import { getModelParams } from "../transform/model-params"
import { convertToR1Format } from "../transform/r1-format"
import { compileToolParametersForDeepSeek } from "../transform/deepseek-tool-dialect"
import { normalizeChatUsage } from "../transform/chat-usage-normalization"

import { OpenAiHandler } from "./openai"
import { NOT_PROVIDED } from "./constants"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import type { ApiHandlerCreateMessageMetadata, ModelCacheScope } from "../index"
import { describeOpenAIStreamErrors, handleOpenAIError } from "./utils/error-handler"
import { getDeepSeekModels } from "./fetchers/deepseek"

// Custom interface for DeepSeek params to support thinking mode
type DeepSeekChatCompletionParams = Omit<OpenAI.Chat.ChatCompletionCreateParamsStreaming, "reasoning_effort"> & {
	thinking?: { type: "enabled" | "disabled" }
	reasoning_effort?: "low" | "high" | "max"
}

const deepSeekV4ThinkingModels = new Set([
	"deepseek-flash",
	"deepseek-v4-flash",
	"deepseek-v4-pro",
	"deepseek-v4-flash-vision-exp",
])
const supportsDeepSeekThinkingToggle = (modelId: string) => deepSeekV4ThinkingModels.has(modelId)

// Only known V4 models and the legacy reasoner alias support DeepSeek's
// thinking fields. Custom model IDs still fall back to default metadata, but
// should not receive V4-only request parameters.
const isDeepSeekThinkingEnabled = (modelId: string, options: ApiHandlerOptions) => {
	if (options.enableReasoningEffort === false || options.reasoningEffort === "disable") {
		return false
	}

	return supportsDeepSeekThinkingToggle(modelId)
}

// https://api-docs.deepseek.com/guides/thinking_mode/
export const normalizeDeepSeekReasoningEffort = (
	modelId: DeepSeekModelId,
	reasoningEffort?: string,
): "low" | "high" | "max" | undefined => {
	// still check the modelId so non-supported models won't produce reasoning efforts
	switch (modelId) {
		case "deepseek-flash":
		case "deepseek-v4-flash":
		case "deepseek-v4-pro":
		case "deepseek-v4-flash-vision-exp":
			switch (reasoningEffort) {
				case "low":
					return "low"

				case "medium":
				case "high":
				case "xhigh":
					return "high"

				case "max":
					return "max"
			}
	}

	return undefined
}

// Use the computed maxTokens from getModelParams rather than raw model metadata.
// V4 advertises a 384K maximum output, but the project convention caps most
// models to 20% of context unless the user explicitly overrides modelMaxTokens.
const addDeepSeekMaxTokensIfNeeded = (
	requestOptions: DeepSeekChatCompletionParams,
	options: ApiHandlerOptions,
	computedMaxTokens?: number,
) => {
	if (options.includeMaxTokens === true) {
		requestOptions.max_completion_tokens = options.modelMaxTokens || computedMaxTokens
	}
}

export class DeepSeekHandler extends OpenAiHandler {
	constructor(options: ApiHandlerOptions) {
		super({
			...options,
			openAiUseResponsesApi: false,
			openAiApiKey: options.deepSeekApiKey ?? NOT_PROVIDED,
			openAiModelId: options.apiModelId ?? deepSeekDefaultModelId,
			openAiBaseUrl: options.deepSeekBaseUrl || "https://api.deepseek.com",
			openAiStreamingEnabled: true,
			includeMaxTokens: true,
		})
	}

	override getModelCacheScope(): ModelCacheScope {
		return { urlScoped: true, keyScoped: false, authScoped: false }
	}

	async fetchModels(options: GetModelsOptions, signal?: AbortSignal): Promise<ModelRecord> {
		const fetchOpts: [] | [{ signal: AbortSignal }] = signal ? [{ signal }] : []
		return getDeepSeekModels(options.baseUrl, options.apiKey, ...fetchOpts)
	}

	override getModel() {
		const id = this.options.apiModelId ?? deepSeekDefaultModelId
		const info = deepSeekModels[id as keyof typeof deepSeekModels] || deepSeekModels[deepSeekDefaultModelId]
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			settings: this.options,
			defaultTemperature: DEEP_SEEK_DEFAULT_TEMPERATURE,
		})
		return {
			id,
			info,
			...params,
			// Unknown IDs use fallback metadata, but must not inherit its V4 request fields.
			reasoning: supportsDeepSeekThinkingToggle(id) ? params.reasoning : undefined,
		}
	}

	// Issue #547: DeepSeek rejects strict-mode tool compilation (the
	// DeepSeek strict-mode guide does not support minLength, and the forced
	// all-required rule makes the model emit values for optional
	// parameters; pattern is listed as supported in that guide, and the
	// schema-compilation rejections in the field (HTTP 422) come from the
	// gateways in front of the API - the issue names OpenRouter and
	// Cerebras proxies - not from the JSON Schema standard, which defines
	// both keywords). Send strict: false for every
	// function tool and compile parameters through the DeepSeek dialect, which
	// re-encodes gateway-rejected keywords as description hints while
	// preserving the declared required arrays. Applies to MCP tools too: their
	// server-provided schemas are the main source of pattern/minLength.
	protected override convertToolsForOpenAI(tools: unknown[] | undefined): unknown[] | undefined {
		const converted = super.convertToolsForOpenAI(tools, false)

		if (!converted) {
			return converted
		}

		return converted.map((tool) =>
			tool.type === "function"
				? {
						...tool,
						function: {
							...tool.function,
							strict: false,
							parameters: compileToolParametersForDeepSeek(tool.function.parameters),
						},
					}
				: tool,
		)
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const modelId = (this.options.apiModelId as DeepSeekModelId) ?? deepSeekDefaultModelId
		const { info: modelInfo, temperature, reasoningEffort, maxTokens } = this.getModel()

		const isThinkingModel = isDeepSeekThinkingEnabled(modelId, this.options)
		const thinking = supportsDeepSeekThinkingToggle(modelId)
			? ({ type: isThinkingModel ? "enabled" : "disabled" } as const)
			: isThinkingModel
				? ({ type: "enabled" } as const)
				: undefined
		const deepSeekReasoningEffort = normalizeDeepSeekReasoningEffort(modelId, reasoningEffort)

		// Convert messages to R1 format (merges consecutive same-role messages)
		// This is required for DeepSeek which does not support successive messages with the same role
		// For thinking models, enable mergeToolResultText to preserve reasoning_content
		// during tool call sequences. Without this, environment_details text after tool_results would
		// create user messages that cause DeepSeek to drop all previous reasoning_content.
		// See: https://api-docs.deepseek.com/guides/thinking_mode
		const convertedMessages = convertToR1Format([{ role: "user", content: systemPrompt }, ...messages], {
			mergeToolResultText: isThinkingModel,
		})

		const requestOptions: DeepSeekChatCompletionParams = {
			model: modelId,
			...(!isThinkingModel && { temperature: temperature ?? DEEP_SEEK_DEFAULT_TEMPERATURE }),
			messages: convertedMessages,
			stream: true as const,
			stream_options: { include_usage: true },
			...(thinking && { thinking }),
			...(deepSeekReasoningEffort && { reasoning_effort: deepSeekReasoningEffort }),
			// The dialect compiler widens schemas to unknown; the request shape is
			// restored here (the tools leave through the OpenAI chat params).
			tools: this.convertToolsForOpenAI(metadata?.tools) as DeepSeekChatCompletionParams["tools"],
			tool_choice: metadata?.tool_choice,
			parallel_tool_calls: metadata?.parallelToolCalls ?? true,
		}

		addDeepSeekMaxTokensIfNeeded(requestOptions, this.options, maxTokens)

		// Check if base URL is Azure AI Inference (for DeepSeek via Azure)
		const isAzureAiInference = this._isAzureAiInference(this.options.deepSeekBaseUrl)

		let stream
		try {
			stream = await this.client.chat.completions.create(
				requestOptions as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
				isAzureAiInference ? { path: OPENAI_AZURE_AI_INFERENCE_PATH } : {},
			)
		} catch (error) {
			throw handleOpenAIError(error, "DeepSeek")
		}

		let lastUsage

		for await (const chunk of describeOpenAIStreamErrors(stream, "DeepSeek")) {
			const delta = chunk.choices?.[0]?.delta ?? {}

			// Handle reasoning_content from DeepSeek's interleaved thinking
			// This is the proper way DeepSeek sends thinking content in streaming
			const reasoningText = extractReasoningFromDelta(delta)
			if (reasoningText) {
				yield { type: "reasoning", text: reasoningText }
			}

			// Handle regular text content
			if (delta.content) {
				yield {
					type: "text",
					text: delta.content,
				}
			}

			// Handle tool calls
			if (delta.tool_calls) {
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
				lastUsage = chunk.usage
			}
		}

		if (lastUsage) {
			yield this.processUsageMetrics(lastUsage, modelInfo)
		}
	}

	// Override to handle DeepSeek's usage metrics, including caching.
	// DeepSeek reports cache counters in two shapes that describe the same
	// quantities: top-level `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
	// and nested `prompt_tokens_details.cached_tokens`. The normalizer resolves
	// one value per field and never sums the shapes.
	// https://api-docs.deepseek.com/api/create-chat-completion
	protected override processUsageMetrics(usage: any, _modelInfo?: any): ApiStreamUsageChunk {
		const normalized = normalizeChatUsage(usage)

		return {
			type: "usage",
			inputTokens: normalized?.inputTokens ?? 0,
			outputTokens: normalized?.outputTokens ?? 0,
			cacheWriteTokens: normalized?.cacheWriteTokens,
			cacheReadTokens: normalized?.cacheReadTokens,
		}
	}
}
