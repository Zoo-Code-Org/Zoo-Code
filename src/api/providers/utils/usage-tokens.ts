/**
 * Extracts cached prompt/input token counts uniformly across OpenAI, DeepSeek,
 * Anthropic, and router/gateway usage payloads.
 */
export function extractCacheReadTokens(usage: unknown): number | undefined {
	if (!usage || typeof usage !== "object") {
		return undefined
	}
	const data = usage as {
		cache_read_input_tokens?: number | null
		prompt_tokens_details?: { cached_tokens?: number | null } | null
		input_tokens_details?: { cached_tokens?: number | null } | null
		prompt_cache_hit_tokens?: number | null
		cached_tokens?: number | null
	}
	const candidates = [
		data.cache_read_input_tokens,
		data.prompt_tokens_details?.cached_tokens,
		data.input_tokens_details?.cached_tokens,
		data.prompt_cache_hit_tokens,
		data.cached_tokens,
	]
	let hasExplicitZero = false
	for (const value of candidates) {
		if (typeof value === "number" && Number.isFinite(value)) {
			if (value > 0) {
				return value
			}
			if (value === 0) {
				hasExplicitZero = true
			}
		}
	}
	return hasExplicitZero ? 0 : undefined
}
