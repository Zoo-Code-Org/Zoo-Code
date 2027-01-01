import { BetaThinkingConfigParam } from "@anthropic-ai/sdk/resources/beta"
import OpenAI from "openai"
import type { GenerateContentConfig } from "@google/genai"

import type { ModelInfo, ProviderSettings, ReasoningEffortExtended } from "@roo-code/types"

import { shouldUseReasoningBudget, shouldUseReasoningEffort } from "../../shared/api"

export type OpenRouterReasoningParams = {
	effort?: ReasoningEffortExtended
	max_tokens?: number
	exclude?: boolean
}

export type RooReasoningParams = {
	enabled?: boolean
	effort?: ReasoningEffortExtended
}

export type AnthropicReasoningParams = BetaThinkingConfigParam
/**
 * Adaptive thinking models (the `supportsReasoningBinary` class) reject
 * `budget_tokens` payloads and use `thinking: { type: "adaptive" }`.
 *
 * `display` is carried explicitly because the API default for this model
 * class is `"omitted"` — thinking blocks then arrive as empty text (still
 * billed, but invisible to the user). `"summarized"` returns the
 * server-side summarized thinking text with no extra cost (billing is on
 * full thinking tokens, not the summary).
 */
export type AnthropicProviderReasoningParams =
	| AnthropicReasoningParams
	| {
			type: "adaptive"
			display?: "summarized" | "omitted"
			block_binding?: { prefix_mismatch_behavior?: "error" | "drop_block" }
	  }
	| { type: "between_tools" }

export type OpenAiReasoningParams = { reasoning_effort: OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"] }

/**
 * Effort levels accepted by the Claude 4.7+ adaptive-thinking
 * `output_config.effort` envelope. Efforts outside this set (e.g. "none",
 * "minimal", "disable") omit the envelope so the API applies its own default.
 * @internal Exported for focused implementation tests.
 */
export const ADAPTIVE_OUTPUT_CONFIG_EFFORTS: readonly ReasoningEffortExtended[] = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]

/**
 * Resolves the effective thinking effort for a single request, strongest override first.
 *
 * Resolution order (strongest first):
 * 1. `override` — the per-request task-local effort
 *    (`ApiHandlerCreateMessageMetadata.reasoningEffort`),
 * 2. `settingsReasoningEffort` — the settings-derived value,
 * 3. `modelDefaultEffort` — the model's default effort.
 *
 * This is the shared resolution point for the per-request override: a provider
 * that resolves its effective effort through this function applies the override
 * there instead of duplicating precedence logic. Nothing calls it in this unit
 * yet - the caller-side wiring arrives later in the series (the task supplies
 * `reasoningEffort` in request metadata, the Anthropic provider resolves here),
 * so this states what a caller gets rather than claiming providers already
 * apply an override. The override is transient (next request only) and is never
 * persisted to settings.
 *
 * The returned value is a pre-gating value. This function reads no capability
 * flag and no setting. A caller must still apply `shouldUseReasoningBudget` and
 * `shouldUseReasoningEffort` from `src/shared/api.ts`, and a provider may still
 * clamp an unsupported effort to the model default. `shouldUseReasoningEffort`
 * returns false when the selected effort is "disable", so an override that wins
 * over a "disable" setting changes a request only where the caller consults
 * this function.
 * @internal Exported for focused implementation tests.
 */
export const resolveEffectiveReasoningEffort = ({
	override,
	settingsReasoningEffort,
	modelDefaultEffort,
}: {
	override?: ReasoningEffortExtended
	settingsReasoningEffort?: ReasoningEffortExtended | "disable"
	modelDefaultEffort?: ReasoningEffortExtended
}): ReasoningEffortExtended | "disable" | undefined => {
	if (override !== undefined) {
		return override
	}
	if (settingsReasoningEffort !== undefined) {
		return settingsReasoningEffort
	}
	return modelDefaultEffort
}

// Valid Gemini thinking levels for effort-based reasoning
const GEMINI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const

export type GeminiThinkingLevel = (typeof GEMINI_THINKING_LEVELS)[number]

export function isGeminiThinkingLevel(value: unknown): value is GeminiThinkingLevel {
	return typeof value === "string" && GEMINI_THINKING_LEVELS.includes(value as GeminiThinkingLevel)
}

export type GeminiReasoningParams = GenerateContentConfig["thinkingConfig"] & {
	thinkingLevel?: GeminiThinkingLevel
}

export type GetModelReasoningOptions = {
	model: ModelInfo
	reasoningBudget: number | undefined
	reasoningEffort?: ReasoningEffortExtended | "disable" | undefined
	settings: ProviderSettings
}

export const getOpenRouterReasoning = ({
	model,
	reasoningBudget,
	reasoningEffort,
	settings,
}: GetModelReasoningOptions): OpenRouterReasoningParams | undefined =>
	shouldUseReasoningBudget({ model, settings })
		? { max_tokens: reasoningBudget }
		: shouldUseReasoningEffort({ model, settings })
			? reasoningEffort && reasoningEffort !== "disable"
				? { effort: reasoningEffort }
				: undefined
			: undefined

/**
 * @internal
 */
export const getRooReasoning = ({
	model,
	reasoningEffort,
	settings,
}: GetModelReasoningOptions): RooReasoningParams | undefined => {
	// Check if model supports reasoning effort
	if (!model.supportsReasoningEffort) {
		return undefined
	}

	if (model.requiredReasoningEffort) {
		// Honor the provided effort if it's valid, otherwise let the model choose.
		if (reasoningEffort && reasoningEffort !== "disable" && reasoningEffort !== "minimal") {
			return { enabled: true, effort: reasoningEffort }
		} else {
			return { enabled: true }
		}
	}

	// Explicit off switch from settings: always send disabled for back-compat and to
	// prevent automatic reasoning when the toggle is turned off.
	if (settings.enableReasoningEffort === false) {
		return { enabled: false }
	}

	// For Roo models that support reasoning effort, absence of a selection should be
	// treated as an explicit "off" signal so that the backend does not auto-enable
	// reasoning. This aligns with the default behavior in tests.
	if (!reasoningEffort) {
		return { enabled: false }
	}

	// "disable" is a legacy sentinel that means "omit the reasoning field entirely"
	// and let the server decide any defaults.
	if (reasoningEffort === "disable") {
		return undefined
	}

	// For Roo, "minimal" is treated as "none" for effort-based reasoning – we omit
	// the reasoning field entirely instead of sending an explicit effort.
	if (reasoningEffort === "minimal") {
		return undefined
	}

	// When an effort is provided (e.g. "low" | "medium" | "high" | "none"), enable
	// with the selected effort.
	return { enabled: true, effort: reasoningEffort as ReasoningEffortExtended }
}

export const getAnthropicReasoning = ({
	model,
	reasoningBudget,
	settings,
}: GetModelReasoningOptions): AnthropicReasoningParams | undefined =>
	shouldUseReasoningBudget({ model, settings }) ? { type: "enabled", budget_tokens: reasoningBudget! } : undefined

export const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01"

export const usesThinkingBindingControls = (modelId?: string): boolean =>
	modelId === "claude-fable-5-2" || modelId === "claude-mythos-5-2"

export const getAnthropicProviderReasoning = ({
	modelId,
	model,
	reasoningBudget,
	settings,
}: GetModelReasoningOptions & { modelId?: string }): AnthropicProviderReasoningParams | undefined => {
	// Fable 5.2 and Mythos 5.2 (the same model under a gated ID) enforce the
	// thinking prefix check with a 400 error: a request whose system prompt,
	// tools, or earlier messages changed since a thinking block was produced
	// fails. Zoo Code truncates and condenses history, so the documented
	// drop_block stopgap lets the API drop the affected blocks (reported in
	// input_transformations) instead of failing the request. Adaptive thinking
	// is always on for these models, so the reasoning toggle only controls
	// whether thinking text is displayed (display: "summarized").
	if (usesThinkingBindingControls(modelId)) {
		return {
			type: "adaptive",
			...(settings.enableReasoningEffort ? { display: "summarized" as const } : {}),
			block_binding: { prefix_mismatch_behavior: "drop_block" },
		}
	}

	// Claude Sonnet 5.6 always thinks and rejects both manual budget_tokens and
	// the between_tools / disabled toggles, so the reasoning toggle only controls
	// whether thinking text is displayed (display: "summarized").
	// https://platform.claude.com/docs/en/build-with-claude/thinking/turn-off
	if (modelId === "claude-sonnet-5-6" || modelId === "anthropic/claude-sonnet-5-6") {
		return {
			type: "adaptive",
			...(settings.enableReasoningEffort ? { display: "summarized" as const } : {}),
		}
	}

	if (model.supportsReasoningBinary && settings.enableReasoningEffort) {
		return { type: "adaptive", display: "summarized" }
	}

	// Sonnet 5.5 enables adaptive thinking when this field is absent.
	if (modelId === "claude-sonnet-5-5" || modelId === "anthropic/claude-sonnet-5-5") {
		return { type: "between_tools" }
	}

	return getAnthropicReasoning({ model, reasoningBudget, settings })
}

export const getOpenAiReasoning = ({
	model,
	reasoningEffort,
	settings,
}: GetModelReasoningOptions): OpenAiReasoningParams | undefined => {
	// A persisted effort from another provider may fall outside this model's
	// capability array; fall back to the model's default effort (mirrors the
	// Gemini path) so the request still carries a valid value.
	const capability = model.supportsReasoningEffort
	if (
		settings?.enableReasoningEffort !== false &&
		Array.isArray(capability) &&
		model.reasoningEffort &&
		(capability as ReadonlyArray<string>).includes(model.reasoningEffort) &&
		settings?.reasoningEffort &&
		settings.reasoningEffort !== "disable" &&
		settings.reasoningEffort !== "none" &&
		!(capability as ReadonlyArray<string>).includes(settings.reasoningEffort)
	) {
		return {
			reasoning_effort: model.reasoningEffort as OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"],
		}
	}

	if (!shouldUseReasoningEffort({ model, settings })) return undefined
	if (reasoningEffort === "disable" || !reasoningEffort) return undefined

	// Include "none" | "minimal" | "low" | "medium" | "high" literally
	return {
		reasoning_effort: reasoningEffort as OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"],
	}
}

export const getGeminiReasoning = ({
	model,
	reasoningBudget,
	settings,
}: GetModelReasoningOptions): GeminiReasoningParams | undefined => {
	// Budget-based (2.5) models: use thinkingBudget, not thinkingLevel.
	if (shouldUseReasoningBudget({ model, settings })) {
		return { thinkingBudget: reasoningBudget!, includeThoughts: true }
	}

	// Stored effort selections must not reach models without effort support.
	if (!model.supportsReasoningEffort) {
		return undefined
	}

	// For effort-based Gemini models, rely directly on the selected effort value.
	// We intentionally ignore enableReasoningEffort here so that explicitly chosen
	// efforts in the UI (e.g. "High" for gemini-3-pro-preview) always translate
	// into a thinkingConfig, regardless of legacy boolean flags.
	const selectedEffort = settings.reasoningEffort ?? model.reasoningEffort

	// Omit unset, disabled, and unknown selections.
	if (!isGeminiThinkingLevel(selectedEffort)) {
		return undefined
	}

	// Validate that the selected effort is supported by this specific model.
	// e.g. gemini-3-pro-preview only supports ["low", "high"] — sending
	// "medium" (carried over from a different model's settings) causes errors.
	const effortToUse =
		Array.isArray(model.supportsReasoningEffort) && !model.supportsReasoningEffort.includes(selectedEffort)
			? model.reasoningEffort
			: selectedEffort

	// Accept only known Google GenAI thinking levels.
	if (!isGeminiThinkingLevel(effortToUse)) {
		return undefined
	}

	return { thinkingLevel: effortToUse as unknown as GeminiReasoningParams["thinkingLevel"], includeThoughts: true }
}
