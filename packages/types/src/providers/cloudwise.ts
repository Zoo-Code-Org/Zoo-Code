import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import { baseProviderSettingsShape, createModelIdAccessor, createProviderDefinition } from "./common.js"

// CloudWise MaaS: OpenAI-compatible gateway serving GLM, DeepSeek, Kimi, Qwen,
// Claude, Gemini and GPT models behind one endpoint and one API key.
// https://maas-us.cloudwise.ai · base URL: https://api-us.cloudwise.ai/api/v1
//
// The catalog is fetched dynamically from `/models` and uses the same field
// names as OpenRouter, so pricing, context window and cache-read pricing all
// come from the live list. The values below are only a fallback used before
// that list resolves.

export const CLOUDWISE_BASE_URL = "https://api-us.cloudwise.ai/api/v1"

export const cloudWiseDefaultModelId = "glm-5.3"

export const cloudWiseDefaultModelInfo: ModelInfo = {
	maxTokens: 65_536,
	contextWindow: 1_048_576,
	supportsImages: false,
	supportsPromptCache: true,
	inputPrice: 1.4,
	outputPrice: 4.4,
	cacheReadsPrice: 0.26,
	description: "Z.ai GLM-5.3 via CloudWise MaaS.",
}

export const CLOUDWISE_DEFAULT_TEMPERATURE = 0.7

const CLOUDWISE_MODEL_ID_FIELD = "cloudWiseModelId"

export const cloudWiseProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.cloudwise,
	modelIdKey: CLOUDWISE_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(CLOUDWISE_MODEL_ID_FIELD),
	getDefaultModelId: () => cloudWiseDefaultModelId,
	schema: {
		...baseProviderSettingsShape,
		cloudWiseApiKey: z.string().optional(),
		cloudWiseBaseUrl: z.string().optional(),
		[CLOUDWISE_MODEL_ID_FIELD]: z.string().optional(),
	},
})
