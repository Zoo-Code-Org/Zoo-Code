import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// Qwen OAuth ("Qwen Account with Subscription") serves the curated coding
// model under the stable alias `coder-model`, described by Qwen as
// "Qwen 3.7 Max — efficient hybrid model with leading coding performance".
// https://github.com/QwenLM/qwen-code/blob/main/packages/core/src/models/constants.ts
// The legacy qwen3-coder entries remain for configurations that still target
// the commercial DashScope endpoints.
export type QwenCodeModelId = "coder-model" | "qwen3-coder-plus" | "qwen3-coder-flash"

export const qwenCodeDefaultModelId: QwenCodeModelId = "coder-model"

export const qwenCodeModels = {
	"coder-model": {
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description:
			"Qwen 3.7 Max (coder-model) - Qwen's efficient hybrid coding model with vision input and a 1M context window, served through the Qwen OAuth subscription",
	},
	"qwen3-coder-plus": {
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description: "Qwen3 Coder Plus - High-performance coding model with 1M context window for large codebases",
	},
	"qwen3-coder-flash": {
		maxTokens: 65_536,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description: "Qwen3 Coder Flash - Fast coding model with 1M context window optimized for speed",
	},
} as const satisfies Record<QwenCodeModelId, ModelInfo>

export const qwenCodeProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.qwenCode,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => qwenCodeDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		qwenCodeOauthPath: z.string().optional(),
	},
})
