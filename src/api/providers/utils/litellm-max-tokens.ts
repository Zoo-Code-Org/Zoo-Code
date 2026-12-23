import type { ModelInfo } from "@roo-code/types"

type MaxTokensOptions = {
	modelMaxTokens?: number | null
}

/**
 * Returns the output-token cap for a LiteLLM request.
 *
 * A positive `modelMaxTokens` profile setting wins over the fetched metadata,
 * so users can override a proxy that reports a wrong output limit.
 *
 * LiteLLM proxies often report max output equal to the context window. A cap
 * that fills the whole window always fails, because prompt plus output exceed
 * the window. Such a cap is omitted, and the backend applies its own default.
 */
export function resolveLiteLLMRequestMaxTokens(
	options: Readonly<MaxTokensOptions>,
	modelInfo: Readonly<Pick<ModelInfo, "maxTokens" | "contextWindow">>,
): number | undefined {
	const override = options.modelMaxTokens != null && options.modelMaxTokens > 0 ? options.modelMaxTokens : undefined
	const candidate = override ?? modelInfo.maxTokens
	if (candidate == null || candidate <= 0) return undefined
	if (modelInfo.contextWindow != null && modelInfo.contextWindow > 0 && candidate >= modelInfo.contextWindow) {
		return undefined
	}
	return candidate
}
