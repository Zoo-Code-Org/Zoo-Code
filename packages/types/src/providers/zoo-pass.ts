import { z } from "zod"

import { providerIdentifiers } from "../provider-identifiers.js"
import { baseProviderSettingsShape, createModelIdAccessor, createProviderDefinition } from "./common.js"
import type { ModelInfo } from "../model.js"

export const zooPassDefaultModelId = "zai/glm-5.3-flash"

export function resolveZooPassModelId(modelIds: readonly string[], configuredModelId?: string): string {
	if (configuredModelId && (modelIds.length === 0 || modelIds.includes(configuredModelId))) {
		return configuredModelId
	}
	return modelIds.includes(zooPassDefaultModelId) ? zooPassDefaultModelId : (modelIds[0] ?? zooPassDefaultModelId)
}

// Placeholder until the signed-in catalog loads; the Zoo Pass models endpoint is the source of truth.
export const zooPassDefaultModelInfo: ModelInfo = {
	maxTokens: 131000,
	contextWindow: 1000000,
	supportsImages: true,
	supportsPromptCache: true,
	inputPrice: 0,
	outputPrice: 0,
	description: "GLM 5.3 Flash, included with Zoo Pass.",
}

export const ZOO_PASS_MODEL_ID_FIELD = "zooPassModelId"

export const zooPassProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.zooPass,
	modelIdKey: ZOO_PASS_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(ZOO_PASS_MODEL_ID_FIELD),
	getDefaultModelId: () => zooPassDefaultModelId,
	schema: {
		...baseProviderSettingsShape,
		zooSessionToken: z.string().optional(),
		[ZOO_PASS_MODEL_ID_FIELD]: z.string().optional(),
	},
})
