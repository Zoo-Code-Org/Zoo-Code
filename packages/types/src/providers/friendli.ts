import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

export type FriendliModelId =
	| "zai-org/GLM-5.4"
	| "zai-org/GLM-5.3"
	| "zai-org/GLM-5.3-Flash"
	| "zai-org/GLM-5.2"
	| "zai-org/GLM-5.1"
	| "deepseek-ai/DeepSeek-V3.2"
	| "MiniMaxAI/MiniMax-M2.5"

export const friendliDefaultModelId: FriendliModelId = "zai-org/GLM-5.2"

// Pricing sourced from https://friendli.ai/api/public/model-apis (per 1M tokens).
export const friendliModels = {
	"zai-org/GLM-5.4": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		description:
			"GLM-5.4 is Zhipu's flagship Loop Transformer coding and agent model with a 1M context window, 128k max output, multimodal input (image, video, text), and always-on reasoning with configurable effort, served via Friendli Model APIs. It delivers top-tier long-context reasoning, coding, and agentic performance for extended engineering sessions.",
	},
	"zai-org/GLM-5.3": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		// The Friendli catalog lists a 10% discount on the rates below; store the
		// listed rates like the other entries until the discount semantics are clear.
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		description:
			"GLM-5.3 is Zhipu's flagship coding and agent model with a 1M context window, 128k max output, and always-on reasoning with configurable effort (Low/High/Max), served via Friendli Model APIs.",
	},
	"zai-org/GLM-5.3-Flash": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 0.15,
		outputPrice: 0.5,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.03,
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		description:
			"GLM-5.3-Flash is Zhipu's efficient multimodal coding and agent model with a 1M context window, 128k max output, and always-on reasoning with configurable effort (Low/High/Max), served via Friendli Model APIs.",
	},
	// The Friendli catalog deprecates this model on 2026-12-28.
	// https://friendli.ai/api/public/model-apis
	"zai-org/GLM-5.2": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		description:
			"GLM-5.2 is Zhipu's flagship model with a 1M context window and 128k max output, served via Friendli Model APIs. It delivers top-tier long-context reasoning, coding, and agentic performance for extended engineering sessions.",
	},
	"zai-org/GLM-5.1": {
		maxTokens: 131_072,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		supportsMaxTokens: true,
		inputPrice: 1.4,
		outputPrice: 4.4,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.26,
		supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "high",
		description:
			"GLM-5.1 is Zhipu's most capable model with a 200k context window and 128k max output, served via Friendli Model APIs. It delivers top-tier reasoning, coding, and agentic performance.",
	},
	"deepseek-ai/DeepSeek-V3.2": {
		maxTokens: 16384,
		contextWindow: 163_840,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.5,
		outputPrice: 1.5,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.25,
		description:
			"DeepSeek V3.2 is the latest iteration of the V3 model family with enhanced reasoning capabilities, improved code generation, and better instruction following, served via Friendli Model APIs.",
	},
	"MiniMaxAI/MiniMax-M2.5": {
		maxTokens: 4096,
		contextWindow: 204_800,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.06,
		description:
			"MiniMax M2.5 is a high-performance language model with a 204.8K context window, optimized for long-context understanding and generation tasks, served via Friendli Model APIs.",
	},
} as const satisfies Record<string, ModelInfo>

export const friendliProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.friendli,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => friendliDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		friendliApiKey: z.string().optional(),
	},
})
