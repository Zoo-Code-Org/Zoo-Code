import { shouldUseReasoningBudget, shouldUseReasoningEffort } from "../../shared/api";
// Valid Gemini thinking levels for effort-based reasoning
const GEMINI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
export function isGeminiThinkingLevel(value) {
    return typeof value === "string" && GEMINI_THINKING_LEVELS.includes(value);
}
export const getOpenRouterReasoning = ({ model, reasoningBudget, reasoningEffort, settings, }) => shouldUseReasoningBudget({ model, settings })
    ? { max_tokens: reasoningBudget }
    : shouldUseReasoningEffort({ model, settings })
        ? reasoningEffort && reasoningEffort !== "disable"
            ? { effort: reasoningEffort }
            : undefined
        : undefined;
/**
 * @internal
 */
export const getRooReasoning = ({ model, reasoningEffort, settings, }) => {
    // Check if model supports reasoning effort
    if (!model.supportsReasoningEffort) {
        return undefined;
    }
    if (model.requiredReasoningEffort) {
        // Honor the provided effort if it's valid, otherwise let the model choose.
        if (reasoningEffort && reasoningEffort !== "disable" && reasoningEffort !== "minimal") {
            return { enabled: true, effort: reasoningEffort };
        }
        else {
            return { enabled: true };
        }
    }
    // Explicit off switch from settings: always send disabled for back-compat and to
    // prevent automatic reasoning when the toggle is turned off.
    if (settings.enableReasoningEffort === false) {
        return { enabled: false };
    }
    // For Roo models that support reasoning effort, absence of a selection should be
    // treated as an explicit "off" signal so that the backend does not auto-enable
    // reasoning. This aligns with the default behavior in tests.
    if (!reasoningEffort) {
        return { enabled: false };
    }
    // "disable" is a legacy sentinel that means "omit the reasoning field entirely"
    // and let the server decide any defaults.
    if (reasoningEffort === "disable") {
        return undefined;
    }
    // For Roo, "minimal" is treated as "none" for effort-based reasoning – we omit
    // the reasoning field entirely instead of sending an explicit effort.
    if (reasoningEffort === "minimal") {
        return undefined;
    }
    // When an effort is provided (e.g. "low" | "medium" | "high" | "none"), enable
    // with the selected effort.
    return { enabled: true, effort: reasoningEffort };
};
export const getAnthropicReasoning = ({ model, reasoningBudget, settings, }) => shouldUseReasoningBudget({ model, settings }) ? { type: "enabled", budget_tokens: reasoningBudget } : undefined;
export const getAnthropicProviderReasoning = ({ modelId, model, reasoningBudget, settings, }) => {
    // Fable 5.2 enforces the thinking prefix check with a 400 error: a request
    // whose system prompt, tools, or earlier messages changed since a thinking
    // block was produced fails. Zoo Code truncates and condenses history, so the
    // documented drop_block stopgap lets the API drop the affected blocks
    // (reported in input_transformations) instead of failing the request.
    // Adaptive thinking is always on for this model, so the reasoning toggle
    // only controls whether thinking text is displayed (display: "summarized").
    if (modelId === "claude-fable-5-2") {
        return {
            type: "adaptive",
            ...(settings.enableReasoningEffort ? { display: "summarized" } : {}),
            block_binding: { prefix_mismatch_behavior: "drop_block" },
        };
    }
    if (model.supportsReasoningBinary && settings.enableReasoningEffort) {
        return { type: "adaptive", display: "summarized" };
    }
    // Sonnet 5.5 enables adaptive thinking when this field is absent.
    if (modelId === "claude-sonnet-5-5" || modelId === "anthropic/claude-sonnet-5-5") {
        return { type: "between_tools" };
    }
    return getAnthropicReasoning({ model, reasoningBudget, settings });
};
export const getOpenAiReasoning = ({ model, reasoningEffort, settings, }) => {
    // A persisted effort from another provider may fall outside this model's
    // capability array; fall back to the model's default effort (mirrors the
    // Gemini path) so the request still carries a valid value.
    const capability = model.supportsReasoningEffort;
    if (settings?.enableReasoningEffort !== false &&
        Array.isArray(capability) &&
        model.reasoningEffort &&
        capability.includes(model.reasoningEffort) &&
        settings?.reasoningEffort &&
        settings.reasoningEffort !== "disable" &&
        settings.reasoningEffort !== "none" &&
        !capability.includes(settings.reasoningEffort)) {
        return {
            reasoning_effort: model.reasoningEffort,
        };
    }
    if (!shouldUseReasoningEffort({ model, settings }))
        return undefined;
    if (reasoningEffort === "disable" || !reasoningEffort)
        return undefined;
    // Include "none" | "minimal" | "low" | "medium" | "high" literally
    return {
        reasoning_effort: reasoningEffort,
    };
};
export const getGeminiReasoning = ({ model, reasoningBudget, settings, }) => {
    // Budget-based (2.5) models: use thinkingBudget, not thinkingLevel.
    if (shouldUseReasoningBudget({ model, settings })) {
        return { thinkingBudget: reasoningBudget, includeThoughts: true };
    }
    // Stored effort selections must not reach models without effort support.
    if (!model.supportsReasoningEffort) {
        return undefined;
    }
    // For effort-based Gemini models, rely directly on the selected effort value.
    // We intentionally ignore enableReasoningEffort here so that explicitly chosen
    // efforts in the UI (e.g. "High" for gemini-3-pro-preview) always translate
    // into a thinkingConfig, regardless of legacy boolean flags.
    const selectedEffort = settings.reasoningEffort ?? model.reasoningEffort;
    // Omit unset, disabled, and unknown selections.
    if (!isGeminiThinkingLevel(selectedEffort)) {
        return undefined;
    }
    // Validate that the selected effort is supported by this specific model.
    // e.g. gemini-3-pro-preview only supports ["low", "high"] — sending
    // "medium" (carried over from a different model's settings) causes errors.
    const effortToUse = Array.isArray(model.supportsReasoningEffort) && !model.supportsReasoningEffort.includes(selectedEffort)
        ? model.reasoningEffort
        : selectedEffort;
    // Accept only known Google GenAI thinking levels.
    if (!isGeminiThinkingLevel(effortToUse)) {
        return undefined;
    }
    return { thinkingLevel: effortToUse, includeThoughts: true };
};
//# sourceMappingURL=reasoning.js.map