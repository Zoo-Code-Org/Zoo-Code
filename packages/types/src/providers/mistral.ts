import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://docs.mistral.ai/getting-started/models/models_overview/
export type MistralModelId = keyof typeof mistralModels

// https://docs.mistral.ai/getting-started/models/models_overview/
// Mistral bills cached prompt tokens at a discount off the standard input price
// (https://docs.mistral.ai/studio-api/conversations/advanced/prompt-caching),
// so every entry below carries `cacheReadsPrice`. Legacy entries bill cache
// reads at one tenth of their own `inputPrice`; the Mistral 5 public-preview
// entries publish a higher cached-input rate that does not follow that 10%
// rule, so they carry their published prices verbatim. Reporting cache reads
// without this price would bill them at $0.
export const mistralDefaultModelId: MistralModelId = "codestral-latest"

export const mistralModels = {
	// https://docs.mistral.ai/models/mistral-5-flash/ (public preview, released 2026-12-17)
	"mistral-5-flash": {
		displayName: "Mistral 5 Flash",
		maxTokens: 262_144,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.21,
		outputPrice: 0.6,
		cacheReadsPrice: 0.025,
		description:
			"Mistral 5 Flash is an open-weight 422B (24B active) Mixture-of-Experts model built for agentic and coding workloads, with frontier reasoning, image understanding, and a 1M-token context window. Public preview.",
	},
	// https://docs.mistral.ai/models/mistral-5-nano/ (public preview, released 2026-12-17)
	"mistral-5-nano": {
		displayName: "Mistral 5 Nano",
		maxTokens: 262_144,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.105,
		outputPrice: 0.3,
		cacheReadsPrice: 0.0125,
		description:
			"Mistral 5 Nano is an open-weight 95B (6.7B active) Mixture-of-Experts model for high-volume, latency- and cost-sensitive workloads, with image understanding and a 1M-token context window. Public preview.",
	},
	"magistral-medium-latest": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 5.0,
		cacheReadsPrice: 0.2,
	},
	"devstral-medium-latest": {
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.4,
		outputPrice: 2.0,
		cacheReadsPrice: 0.04,
	},
	"mistral-medium-latest": {
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.4,
		outputPrice: 2.0,
		cacheReadsPrice: 0.04,
	},
	"codestral-latest": {
		maxTokens: 8192,
		contextWindow: 256_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.3,
		outputPrice: 0.9,
		cacheReadsPrice: 0.03,
	},
	"mistral-large-latest": {
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheReadsPrice: 0.2,
	},
	"ministral-8b-latest": {
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.1,
		outputPrice: 0.1,
		cacheReadsPrice: 0.01,
	},
	"ministral-3b-latest": {
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.04,
		outputPrice: 0.04,
		cacheReadsPrice: 0.004,
	},
	"mistral-small-latest": {
		maxTokens: 8192,
		contextWindow: 32_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.2,
		outputPrice: 0.6,
		cacheReadsPrice: 0.02,
	},
	"pixtral-large-latest": {
		maxTokens: 8192,
		contextWindow: 131_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 6.0,
		cacheReadsPrice: 0.2,
	},
} as const satisfies Record<string, ModelInfo>

export const MISTRAL_DEFAULT_TEMPERATURE = 1

export const mistralProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.mistral,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => mistralDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		mistralApiKey: z.string().optional(),
		mistralCodestralUrl: z.string().optional(),
	},
})
