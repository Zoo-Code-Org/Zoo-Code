import {
	type ModelInfo,
	type ProviderSettings,
	type DynamicProvider,
	type LocalProvider,
	ANTHROPIC_DEFAULT_MAX_TOKENS,
	isDynamicProvider,
	isLocalProvider,
	providerIdentifiers,
} from "@roo-code/types"

// ApiHandlerOptions
// Extend ProviderSettings (minus apiProvider) with handler-specific toggles.
export type ApiHandlerOptions = Omit<ProviderSettings, "apiProvider"> & {
	/**
	 * When true and using OpenAI Responses API models that support reasoning summaries,
	 * include reasoning.summary: "auto" so the API returns summaries (we already parse
	 * and surface them). Defaults to true; set to false to disable summaries.
	 */
	enableResponsesReasoningSummary?: boolean
	/**
	 * Optional override for Ollama's num_ctx parameter.
	 * When set, this value will be used in Ollama chat requests.
	 * When undefined, Ollama will use the model's default num_ctx from the Modelfile.
	 */
	ollamaNumCtx?: number
}

// RouterName

export type RouterName = DynamicProvider | LocalProvider

export const isRouterName = (value: string): value is RouterName => isDynamicProvider(value) || isLocalProvider(value)

export function toRouterName(value?: string): RouterName {
	if (value && isRouterName(value)) {
		return value
	}

	throw new Error(`Invalid router name: ${value}`)
}

// Reasoning

export const shouldUseReasoningBudget = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings?: ProviderSettings
}): boolean => !!model.requiredReasoningBudget || (!!model.supportsReasoningBudget && !!settings?.enableReasoningEffort)

export const shouldUseReasoningEffort = ({
	model,
	settings,
}: {
	model: ModelInfo
	settings?: ProviderSettings
}): boolean => {
	// Explicit off switch
	if (settings?.enableReasoningEffort === false) return false

	// Selected effort from settings or model default
	const selectedEffort = settings?.reasoningEffort ?? model.reasoningEffort

	// "disable" explicitly omits reasoning
	if (selectedEffort === "disable") return false

	const cap = model.supportsReasoningEffort as unknown

	// Capability array: use only if selected is included (treat "none"/"minimal" as valid)
	if (Array.isArray(cap)) {
		return !!selectedEffort && (cap as ReadonlyArray<string>).includes(selectedEffort as string)
	}

	// Boolean capability: true → require a selected effort
	if (model.supportsReasoningEffort === true) {
		return !!selectedEffort
	}

	// Not explicitly supported: only allow when the model itself defines a default effort
	// Ignore settings-only selections when capability is absent/false
	const modelDefaultEffort = model.reasoningEffort
	return !!modelDefaultEffort
}

/**
 * Folds the chat quick-switch override (`reasoningEffortOverride`) into the
 * effective reasoning settings for API requests.
 *
 * Precedence: chat override > provider profile setting (`reasoningEffort`) >
 * model default (`model.reasoningEffort`). The profile's saved `reasoningEffort`
 * and `enableReasoningEffort` values are never rewritten; the override only
 * changes what the API layer sees for the handlers built from these settings.
 *
 * - A concrete effort (including "none") implies reasoning is enabled, so
 *   `enableReasoningEffort` is folded to `true`.
 * - "disable" turns reasoning off (`enableReasoningEffort` folded to `false`).
 * - Without an override the settings pass through untouched, so providers and
 *   models without reasoning support keep their exact existing request shapes.
 */
export const withReasoningEffortOverride = <T extends ProviderSettings>(settings: T, model: ModelInfo): T => {
	const override = settings.reasoningEffortOverride

	if (override === undefined) {
		return settings
	}

	const supportedEfforts = model.supportsReasoningEffort
	const supportsOverride = Array.isArray(supportedEfforts)
		? supportedEfforts.includes(override)
		: supportedEfforts === true && (override !== "disable" || model.requiredReasoningEffort !== true)

	if (!supportsOverride || (model.requiredReasoningEffort === true && override === "disable")) {
		return settings
	}

	return {
		...settings,
		reasoningEffort: override,
		enableReasoningEffort: override !== "disable",
	}
}

export const DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS = 16_384
export const DEFAULT_HYBRID_REASONING_MODEL_THINKING_TOKENS = 8_192
export const GEMINI_25_PRO_MIN_THINKING_TOKENS = 128

// Max Tokens

export const getModelMaxOutputTokens = ({
	modelId,
	model,
	settings,
	format,
}: {
	modelId: string
	model: ModelInfo
	settings?: ProviderSettings
	format?: "anthropic" | "openai" | "gemini" | "openrouter"
}): number | undefined => {
	if (shouldUseReasoningBudget({ model, settings })) {
		return settings?.modelMaxTokens || DEFAULT_HYBRID_REASONING_MODEL_MAX_TOKENS
	}

	const isAnthropicContext =
		modelId.includes("claude") ||
		format === "anthropic" ||
		(format === "openrouter" && modelId.startsWith("anthropic/"))

	// For "Hybrid" reasoning models, discard the model's actual maxTokens for Anthropic contexts
	if (model.supportsReasoningBudget && isAnthropicContext) {
		if (model.supportsMaxTokens && settings?.modelMaxTokens != null && settings.modelMaxTokens > 0) {
			return model.maxTokens ? Math.min(settings.modelMaxTokens, model.maxTokens) : settings.modelMaxTokens
		}
		return ANTHROPIC_DEFAULT_MAX_TOKENS
	}

	// For Anthropic contexts, always ensure a maxTokens value is set
	if (isAnthropicContext && (!model.maxTokens || model.maxTokens === 0)) {
		return ANTHROPIC_DEFAULT_MAX_TOKENS
	}

	// Models that expose a configurable max-output slider (e.g. Z.ai GLM) honor the user's
	// explicit override instead of the default 20% context-window clamp, capped at the model's
	// own ceiling. This keeps the runtime budget consistent with the value sent to the provider.
	if (model.supportsMaxTokens && settings?.modelMaxTokens != null && settings.modelMaxTokens > 0) {
		return model.maxTokens ? Math.min(settings.modelMaxTokens, model.maxTokens) : settings.modelMaxTokens
	}

	// If model has explicit maxTokens, clamp it to 20% of the context window
	// Exception: GPT-5 models should use their exact configured max output tokens
	if (model.maxTokens) {
		// Check if this is a GPT-5 model (case-insensitive)
		const isGpt5Model = modelId.toLowerCase().includes("gpt-5")

		// GPT-5 models bypass the 20% cap and use their full configured max tokens
		if (isGpt5Model) {
			return model.maxTokens
		}

		// All other models are clamped to 20% of context window
		return Math.min(model.maxTokens, Math.ceil(model.contextWindow * 0.2))
	}

	// For non-Anthropic formats without explicit maxTokens, return undefined
	if (format) {
		return undefined
	}

	// Default fallback
	return ANTHROPIC_DEFAULT_MAX_TOKENS
}

// GetModelsOptions

// Allow callers to always pass apiKey/baseUrl/signal without excess property errors,
// while still enforcing required fields per provider where applicable.
type CommonFetchParams = {
	apiKey?: string
	baseUrl?: string
	// Optional cancellation for model-catalog fetches (getModels/refreshModels): the signal is
	// threaded through the model-cache single-flight so an aborted caller stops waiting at the
	// moment of abort. Every provider arm inherits it via the intersection below.
	signal?: AbortSignal
}

// Exhaustive, value-level map for all dynamic providers.
// If a new dynamic provider is added in packages/types, this will fail to compile
// until a corresponding entry is added here.
const _dynamicProviderExtras = {
	[providerIdentifiers.openrouter]: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	[providerIdentifiers.vercelAiGateway]: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	[providerIdentifiers.zooGateway]: {} as { apiKey?: string; baseUrl?: string },
	[providerIdentifiers.litellm]: {} as { apiKey?: string; baseUrl: string },
	[providerIdentifiers.requesty]: {} as { apiKey?: string; baseUrl?: string },
	[providerIdentifiers.unbound]: {} as { apiKey?: string },
	[providerIdentifiers.ollama]: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	[providerIdentifiers.lmstudio]: {} as {}, // eslint-disable-line @typescript-eslint/no-empty-object-type
	[providerIdentifiers.poe]: {} as { apiKey?: string; baseUrl?: string },
	[providerIdentifiers.deepseek]: {} as { apiKey?: string; baseUrl?: string },
	[providerIdentifiers.moonshot]: {} as { apiKey?: string; baseUrl?: string },
	[providerIdentifiers.opencodeGo]: {} as { apiKey?: string },
	[providerIdentifiers.kenari]: {} as { apiKey?: string },
	[providerIdentifiers.nanogpt]: {} as { apiKey?: string },
	[providerIdentifiers.kimiCode]: {} as { apiKey?: string },
	[providerIdentifiers.friendli]: {} as object,
} as const satisfies Record<RouterName, object>

// Build the dynamic options union from the map, intersected with CommonFetchParams
// so extra fields are always allowed while required ones are enforced.
export type GetModelsOptions = {
	[P in keyof typeof _dynamicProviderExtras]: ({ provider: P } & (typeof _dynamicProviderExtras)[P]) &
		CommonFetchParams
}[RouterName]
