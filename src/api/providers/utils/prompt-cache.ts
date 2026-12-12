import type { ModelInfo } from "@roo-code/types"

export function usesBedrockPromptCache(info: ModelInfo, enabled = true): boolean {
	return enabled && info.supportsPromptCache === true && (info.cachableFields?.length ?? 0) > 0
}

export function usesLiteLlmPromptCache(info: ModelInfo, enabled = false): boolean {
	return enabled && info.supportsPromptCache === true && !info.requiresResponsesApi
}
