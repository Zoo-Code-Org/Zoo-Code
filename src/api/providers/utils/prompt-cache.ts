import { type ModelInfo, OPEN_ROUTER_PROMPT_CACHING_MODELS } from "@roo-code/types"

export function usesBedrockPromptCache(info: ModelInfo, enabled = true): boolean {
	return enabled && info.supportsPromptCache === true && (info.cachableFields?.length ?? 0) > 0
}

export function usesLiteLlmPromptCache(info: ModelInfo, enabled = false): boolean {
	return enabled && info.supportsPromptCache === true && !info.requiresResponsesApi
}

// Normalized copy of the static prompt-caching allowlist for the fallback
// lookup (#2502). Aliases are stripped of their leading `~` and dots in
// version numbers are replaced with hyphens, so a request id and an allowlist
// entry match regardless of which spelling each side uses (e.g.
// `anthropic/claude-3.5-sonnet` vs `anthropic/claude-3-5-sonnet`). Built once
// at module load; the resolved ModelInfo remains the primary authority.
function normalizePromptCacheId(id: string): string {
	return id.replace(/^~/, "").replace(/\./g, "-")
}

const OPEN_ROUTER_PROMPT_CACHING_MODELS_NORMALIZED = new Set(
	Array.from(OPEN_ROUTER_PROMPT_CACHING_MODELS, normalizePromptCacheId),
)

export function usesOpenRouterPromptCache(info: ModelInfo, id: string): boolean {
	return (
		info.supportsPromptCache === true ||
		OPEN_ROUTER_PROMPT_CACHING_MODELS_NORMALIZED.has(normalizePromptCacheId(id))
	)
}
