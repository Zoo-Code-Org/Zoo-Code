import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://platform.deepseek.com/docs/api
// preserveReasoning enables interleaved thinking mode for tool calls:
// DeepSeek requires reasoning_content to be passed back during tool call
// continuation within the same turn. See: https://api-docs.deepseek.com/guides/thinking_mode
export type DeepSeekModelId = keyof typeof deepSeekModels

export const deepSeekDefaultModelId: DeepSeekModelId = "deepseek-flash"

export const deepSeekModels = {
	"deepseek-flash": {
		displayName: "DeepSeek V4.1 Flash 1214",
		maxTokens: 384_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["disable", "low", "high", "max"], // Updated 2026-09-10
		preserveReasoning: true,
		reasoningEffort: "high",
		inputPrice: 0, // the inputs are priced as cache read/write, so `inputPrice` should be 0
		// Static estimates use peak rates; off-peak rates are 50% lower. Effective 2026-09-10.
		outputPrice: 1.2,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.006,
		description: `DeepSeek-V4.1-Flash-1214 is DeepSeek's fast multimodal model with image understanding and stronger agentic capabilities, including parallel tool calls and long-horizon tasks. It supports thinking and non-thinking modes, JSON output, tool calls, chat prefix completion (beta), and FIM completion (beta) in non-thinking mode.`,
	},
	"deepseek-v4-flash": {
		maxTokens: 384_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["disable", "low", "high", "max"], // Updated 2026-08-13
		preserveReasoning: true,
		reasoningEffort: "high",
		inputPrice: 0, // the inputs are priced as cache read/write, so `inputPrice` should be 0
		// This retired ID is billed as the current Flash model.
		outputPrice: 1.2,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.006,
		description: `Legacy model name retired in the DeepSeek-V4.1-Flash-1214 release. Requests are served by DeepSeek-V4.1-Flash-1214 and billed at the Flash price. Use deepseek-flash for new configurations.`,
	},
	"deepseek-v4-pro": {
		displayName: "DeepSeek V4 Pro 0813",
		maxTokens: 384_000,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsReasoningEffort: ["disable", "low", "high", "max"], // Updated 2026-08-13
		preserveReasoning: true,
		reasoningEffort: "high",
		inputPrice: 0, // the inputs are priced as cache read/write, so `inputPrice` should be 0
		// Static estimates use peak rates; off-peak rates are 50% lower. Effective 2026-08-16.
		outputPrice: 3.96,
		cacheWritesPrice: 1.32,
		cacheReadsPrice: 0.044,
		description: `DeepSeek-V4-Pro-0813 is DeepSeek's strongest V4 model for reasoning, coding, long-context, and agentic workloads. It supports thinking and non-thinking modes, JSON output, tool calls, chat prefix completion (beta), and FIM completion (beta) in non-thinking mode.`,
	},
	"deepseek-v4-flash-vision-exp": {
		displayName: "DeepSeek V4 Flash Vision Exp",
		maxTokens: 384_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["disable", "low", "high", "max"], // Updated 2026-08-13
		preserveReasoning: true,
		reasoningEffort: "high",
		inputPrice: 0, // the inputs are priced as cache read/write, so `inputPrice` should be 0
		// This retired ID is billed as the current Flash model.
		outputPrice: 1.2,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.006,
		description: `Legacy model name retired in the DeepSeek-V4.1-Flash-1214 release. Requests are served by DeepSeek-V4.1-Flash-1214 and billed at the Flash price. Use deepseek-flash for new configurations.`,
	},
} as const satisfies Record<string, ModelInfo>

// https://api-docs.deepseek.com/quick_start/parameter_settings
export const DEEP_SEEK_DEFAULT_TEMPERATURE = 0.0

export const deepSeekProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.deepseek,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => deepSeekDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		deepSeekBaseUrl: z.string().optional(),
		deepSeekApiKey: z.string().optional(),
	},
})
