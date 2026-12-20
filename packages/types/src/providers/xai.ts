import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://docs.x.ai/docs/api-reference
export type XAIModelId = keyof typeof xaiModels

export const xaiDefaultModelId: XAIModelId = "grok-4.5"

export const xaiModels = {
	"grok-4.7": {
		maxTokens: 65_536,
		contextWindow: 500_000,
		supportsImages: true,
		supportsPromptCache: true,
		// Base rates apply below 200k prompt tokens. Requests at or above 200k
		// prompt tokens bill at double these input and cache rates and 2x output.
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheWritesPrice: 0.5,
		cacheReadsPrice: 0.5,
		longContextPricing: {
			thresholdTokens: 199_999,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
		},
		description:
			"xAI's flagship Grok 4.7 model with 500K ctx, configurable reasoning (low/medium/high/xhigh), and agentic tool calling. Long-context requests at or above 200k prompt tokens bill at 2x input and cache rates and 2x output.",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4.6": {
		maxTokens: 65_536,
		contextWindow: 500_000,
		supportsImages: true,
		supportsPromptCache: true,
		// Base rates apply below 200k prompt tokens. Requests at or above 200k
		// prompt tokens bill at double these input and cache rates and 2x output.
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheWritesPrice: 0.5,
		cacheReadsPrice: 0.5,
		longContextPricing: {
			thresholdTokens: 199_999,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
		},
		description:
			"xAI's Grok 4.6 model with 500K ctx, configurable reasoning (low/medium/high/xhigh), and agentic tool calling. Long-context requests at or above 200k prompt tokens bill at 2x input and cache rates and 2x output.",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4.5": {
		// Rates updated 2026-12-20 per https://docs.x.ai/developers/models/grok-4.5
		maxTokens: 65_536,
		contextWindow: 500_000,
		supportsImages: true,
		supportsPromptCache: true,
		// Base rates apply below 200k prompt tokens. Requests at or above 200k
		// prompt tokens bill at double these input and cache rates and 2x output.
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheWritesPrice: 0.3,
		cacheReadsPrice: 0.3,
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description:
			"xAI's Grok 4.5 model with 500K context, configurable reasoning (low/medium/high/xhigh), and agentic tool calling. Long-context requests at or above 200k prompt tokens bill at 2x input and cache rates and 2x output.",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "high",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4.20": {
		// Rates and context updated 2026-12-20 per https://docs.x.ai/developers/models/grok-4.20
		// and https://docs.x.ai/developers/models. `grok-4.20` aliases the
		// `grok-4.20-0309-reasoning` model.
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		// Base rates apply below 200k prompt tokens. Requests at or above 200k
		// prompt tokens bill at double these input and cache rates and 2x output.
		inputPrice: 1.25,
		outputPrice: 2.5,
		cacheWritesPrice: 0.2,
		cacheReadsPrice: 0.2,
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description:
			"xAI's Grok 4.20 model with 1M context and reasoning support via Responses API. Long-context requests at or above 200k prompt tokens bill at 2x input and cache rates and 2x output.",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4.3": {
		// https://docs.x.ai/developers/models/grok-4.3
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		// Base rates apply below 200k prompt tokens. Requests at or above 200k
		// prompt tokens bill at double these input and cache rates and 2x output.
		inputPrice: 1.25,
		outputPrice: 2.5,
		cacheWritesPrice: 0.2,
		cacheReadsPrice: 0.2,
		longContextPricing: {
			thresholdTokens: 200_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 2,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
		},
		description:
			"xAI's Grok 4.3 model with 1M context, strong tool calling and instruction following, and configurable reasoning (none/low/medium/high/xhigh, default low). Long-context requests at or above 200k prompt tokens bill at 2x input and cache rates and 2x output.",
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
		reasoningEffort: "low",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-code-fast-1": {
		maxTokens: 16_384,
		contextWindow: 256_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.2,
		outputPrice: 1.5,
		cacheWritesPrice: 0.02,
		cacheReadsPrice: 0.02,
		description: "xAI's Grok Code Fast model with 256K context window",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-build-0.1": {
		maxTokens: 65_536,
		contextWindow: 256_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.0,
		outputPrice: 2.0,
		cacheWritesPrice: 0.2,
		cacheReadsPrice: 0.2,
		description: "xAI's Grok Build 0.1 agentic coding model with 256K context window",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4-1-fast-reasoning": {
		maxTokens: 65_536,
		contextWindow: 2_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.2,
		outputPrice: 0.5,
		cacheWritesPrice: 0.05,
		cacheReadsPrice: 0.05,
		description:
			"xAI's Grok 4.1 Fast model with 2M context window, optimized for high-performance agentic tool calling with reasoning",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4-1-fast-non-reasoning": {
		maxTokens: 65_536,
		contextWindow: 2_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.2,
		outputPrice: 0.5,
		cacheWritesPrice: 0.05,
		cacheReadsPrice: 0.05,
		description:
			"xAI's Grok 4.1 Fast model with 2M context window, optimized for high-performance agentic tool calling",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4-fast-reasoning": {
		maxTokens: 65_536,
		contextWindow: 2_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.2,
		outputPrice: 0.5,
		cacheWritesPrice: 0.05,
		cacheReadsPrice: 0.05,
		description:
			"xAI's Grok 4 Fast model with 2M context window, optimized for high-performance agentic tool calling with reasoning",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4-fast-non-reasoning": {
		maxTokens: 65_536,
		contextWindow: 2_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.2,
		outputPrice: 0.5,
		cacheWritesPrice: 0.05,
		cacheReadsPrice: 0.05,
		description:
			"xAI's Grok 4 Fast model with 2M context window, optimized for high-performance agentic tool calling",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-4-0709": {
		maxTokens: 8192,
		contextWindow: 256_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 0.75,
		cacheReadsPrice: 0.75,
		description: "xAI's Grok-4 model with 256K context window",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-3-mini": {
		maxTokens: 8192,
		contextWindow: 131072,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.3,
		outputPrice: 0.5,
		cacheWritesPrice: 0.07,
		cacheReadsPrice: 0.07,
		description: "xAI's Grok-3 mini model with 128K context window",
		supportsReasoningEffort: ["low", "high"],
		reasoningEffort: "low",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
	"grok-3": {
		maxTokens: 8192,
		contextWindow: 131072,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 0.75,
		cacheReadsPrice: 0.75,
		description: "xAI's Grok-3 model with 128K context window",
		includedTools: ["search_replace"],
		excludedTools: ["apply_diff"],
	},
} as const satisfies Record<string, ModelInfo>

export const xaiProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.xai,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => xaiDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		xaiApiKey: z.string().optional(),
	},
})
