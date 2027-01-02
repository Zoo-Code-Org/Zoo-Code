import type { ModelInfo } from "@roo-code/types"

// These models reject a request if an earlier assistant message has no `reasoning_content`.
const REASONING_HISTORY_MODELS = new Set(["reflection/beam", "reflection/beam-contributor"])

/**
 * Sets `preserveReasoning` from the model ID. The catalog is not a safe source: after a failed
 * fetch the handler uses fallback info, and a saved catalog can be older than the flag.
 * Returns a copy, because other handlers share the catalog record.
 */
export function withReasoningHistory(model: { id: string; info: ModelInfo }) {
	return REASONING_HISTORY_MODELS.has(model.id)
		? { ...model, info: { ...model.info, preserveReasoning: true } }
		: model
}
