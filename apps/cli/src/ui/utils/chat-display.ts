import type { TUIMessage } from "../types.js"

/**
 * Whether a stored TUI message renders as a chat bubble.
 *
 * In YOLO mode the extension auto-answers every completion ask and emits
 * the ask twin with an empty payload, and the mapper appends it as a
 * placeholder whose "Task Complete" display text is fabricated (the raw
 * completion payload stays empty). An empty completion say reaches the
 * same list and ChatHistoryItem falls back to a literal "..." under
 * "Roo said:". Both are ghost bubbles under the real answer, so the
 * display list drops them (issue 2819).
 */
export function isRenderableChatMessage(message: TUIMessage): boolean {
	// Streaming messages fill in later; always keep them.
	if (message.partial) {
		return true
	}

	// An assistant bubble without text renders as the literal "..." ghost.
	if (message.role === "assistant" && message.content.trim() === "") {
		return false
	}

	// An auto-answered completion twin carries no completion payload; its
	// display output is fabricated by the mapper, so only the raw toolData
	// payload decides.
	if (message.role === "tool" && message.originalType === "completion_result" && !hasCompletionPayload(message)) {
		return false
	}

	return true
}

function hasCompletionPayload(message: TUIMessage): boolean {
	const result = message.toolData?.result
	const content = message.toolData?.content

	return Boolean(
		(typeof result === "string" && result.trim() !== "") || (typeof content === "string" && content.trim() !== ""),
	)
}
