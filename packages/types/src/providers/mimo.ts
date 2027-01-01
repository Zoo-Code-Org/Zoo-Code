import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import { API_MODEL_ID_FIELD, apiModelIdProviderModelShape, createProviderDefinition } from "./common.js"

// https://mimo.mi.com/docs/en-US/quick-start/summary/model
// https://mimo.mi.com/docs/en-US/price/pay-as-you-go
//
// NOTE: The V2.5 generation (mimo-v2.5-pro, mimo-v2.5) was retired by Xiaomi
// on Oct 21, 2026, and its model IDs no longer work on the MiMo API, so those
// entries were replaced by the V2.6 series below.
export type MimoModelId = keyof typeof mimoModels

export const mimoDefaultModelId: MimoModelId = "mimo-v2.6-pro"

export const mimoModels = {
	"mimo-v2.6-pro": {
		maxTokens: 131_072,
		contextWindow: 1_048_576,
		supportsImages: true, // Full-modal: text, image, audio, video input
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.435, // $0.435/1M tokens (cache miss)
		outputPrice: 0.87, // $0.87/1M tokens
		cacheReadsPrice: 0.0036, // $0.0036/1M tokens (cache hit)
		cacheWritesPrice: 0, // Free for limited time
		description:
			"MiMo V2.6 Pro - Xiaomi's flagship omni-modal reasoning model with 1M context, deep thinking, tool calling, and structured output, built for complex projects, long-horizon tasks, and research workloads.",
	},
	"mimo-v2.6-flash": {
		maxTokens: 131_072,
		contextWindow: 1_048_576,
		supportsImages: true, // Full-modal: text, image, audio, video input
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.14, // $0.14/1M tokens (cache miss)
		outputPrice: 0.28, // $0.28/1M tokens
		cacheReadsPrice: 0.0028, // $0.0028/1M tokens (cache hit)
		cacheWritesPrice: 0, // Free for limited time
		description:
			"MiMo V2.6 Flash - Xiaomi's low-cost full-modal reasoning model with 1M context, deep thinking, and tool calling, balanced for high-frequency calls and large-scale professional workflows.",
	},
	"mimo-v2.6-pro-ultraspeed": {
		maxTokens: 131_072,
		contextWindow: 1_048_576,
		supportsImages: true, // Full-modal: text, image, audio, video input
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 4.35, // $4.35/1M tokens (cache miss)
		outputPrice: 8.7, // $8.70/1M tokens
		cacheReadsPrice: 0.036, // $0.036/1M tokens (cache hit)
		cacheWritesPrice: 0, // Free for limited time
		description:
			"MiMo V2.6 Pro Ultraspeed - MiMo V2.6 Pro performance with up to 20x faster output, built for real-time and latency-sensitive workloads. On Token Plan, this model requires a Pro or Max plan.",
	},
} as const satisfies Record<string, ModelInfo>

export const mimoDefaultModelInfo: ModelInfo = mimoModels[mimoDefaultModelId]

function resolveMimoModelId(id: string): string {
	switch (id) {
		case "mimo-v2.5-pro":
			return "mimo-v2.6-pro"
		case "mimo-v2.5":
			return "mimo-v2.6-flash"
		default:
			return id
	}
}

export function getMimoModel(configuredId?: string): { id: string; info: ModelInfo } {
	const id = resolveMimoModelId(configuredId ?? mimoDefaultModelId)
	const info = Object.hasOwn(mimoModels, id) ? mimoModels[id as MimoModelId] : mimoDefaultModelInfo
	return { id, info }
}

export const MIMO_DEFAULT_TEMPERATURE = 1.0

export const mimoProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.mimo,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: ({ apiModelId }) => (apiModelId === undefined ? undefined : resolveMimoModelId(apiModelId)),
	getDefaultModelId: () => mimoDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		mimoBaseUrl: z
			.union([
				z.literal("https://api.xiaomimimo.com/v1"),
				z.literal("https://token-plan-cn.xiaomimimo.com/v1"),
				z.literal("https://token-plan-sgp.xiaomimimo.com/v1"),
				z.literal("https://token-plan-ams.xiaomimimo.com/v1"),
			])
			.optional(),
		mimoApiKey: z.string().optional(),
	},
})
