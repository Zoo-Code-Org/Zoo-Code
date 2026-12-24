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
	| "zai-org/GLM-5.2"
	| "zai-org/GLM-5.1"
	| "deepseek-ai/DeepSeek-V3.2"
	| "MiniMaxAI/MiniMax-M2.5"
	| "google/gemma-4-31B-it"

export const friendliDefaultModelId: FriendliModelId = "zai-org/GLM-5.2"

// Pricing sourced from https://friendli.ai/api/public/model-apis (per 1M tokens).
export const friendliModels = {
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
	// Newly listed on the Friendli catalog on 2026-12-24 (the catalog review of
	// 2026-12-22 that added the GLM entries did not serve it yet).
	// https://friendli.ai/api/public/model-apis · https://deepmind.google/models/gemma/
	"google/gemma-4-31B-it": {
		// The catalog and the Gemma 4 model card document a 256K context window
		// but no explicit output-token cap, so maxTokens stays unset.
		contextWindow: 262_144,
		supportsImages: true,
		// The catalog lists no cached-input price, so prompt caching is not
		// advertised for this model. Gemma 4 supports a thinking-mode toggle,
		// but the catalog exposes no effort ladder, so no effort metadata is
		// declared here.
		supportsPromptCache: false,
		inputPrice: 0.14,
		outputPrice: 0.4,
		description:
			"Gemma 4 31B is Google's instruction-tuned open model with a 256K context window, text and image input, and a configurable thinking mode, served via Friendli Model APIs.",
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
