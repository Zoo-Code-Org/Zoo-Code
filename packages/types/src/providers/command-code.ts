import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import { baseProviderSettingsShape, createModelIdAccessor, createProviderDefinition } from "./common.js"

// Command Code Provider API: OpenAI-compatible gateway over Command Code's
// model catalog. https://commandcode.ai/docs/provider
//
// The live model list (ids, display names, context windows) comes from
// `https://api.commandcode.ai/provider/v1/models`, so models can be switched
// on the fly. Values below are only a fallback before the live list resolves.

export const COMMAND_CODE_BASE_URL = "https://api.commandcode.ai/provider/v1"

export const commandCodeDefaultModelId = "deepseek/deepseek-v4.1-flash"

export const commandCodeDefaultModelInfo: ModelInfo = {
	maxTokens: 384_000,
	contextWindow: 1_000_000,
	supportsImages: true,
	supportsPromptCache: true,
	supportsReasoningEffort: ["disable", "low", "high", "max"],
	inputPrice: 0.15,
	outputPrice: 0.6,
	cacheReadsPrice: 0.003,
	description:
		"Command Code model. Available models and metadata are resolved dynamically from /provider/v1/models and models.dev.",
}

const COMMAND_CODE_MODEL_ID_FIELD = "commandCodeModelId"

export const commandCodeProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.commandCode,
	modelIdKey: COMMAND_CODE_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(COMMAND_CODE_MODEL_ID_FIELD),
	getDefaultModelId: () => commandCodeDefaultModelId,
	schema: {
		...baseProviderSettingsShape,
		commandCodeApiKey: z.string().optional(),
		[COMMAND_CODE_MODEL_ID_FIELD]: z.string().optional(),
	},
})
