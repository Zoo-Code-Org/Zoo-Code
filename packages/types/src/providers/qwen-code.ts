import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

export type QwenCodeModelId = "qwen3-coder-plus" | "qwen3-coder-flash" | "qwen3-coder-next"

export const qwenCodeDefaultModelId: QwenCodeModelId = "qwen3-coder-plus"

export const qwenCodeModels = {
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
	// Qwen3-Coder-Next is the newer experimental coding model on Qwen's coding
	// endpoints, listed beside qwen3-coder-plus with a 256k context window in
	// the Qwen Code Coding Plan catalog:
	// https://github.com/QwenLM/qwen-code/blob/main/docs/users/configuration/model-providers.md
	"qwen3-coder-next": {
		maxTokens: 65_536,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0,
		outputPrice: 0,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0,
		description: "Qwen3 Coder Next - Experimental coding model with 256k context window for coding tasks",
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
