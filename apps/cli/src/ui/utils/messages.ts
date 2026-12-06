import type { ToastType } from "../hooks/useToast.js"
import type { TUIMessage } from "../types.js"

/**
 * The last assistant message's non-empty text, or null when the transcript
 * holds no copyable assistant response.
 *
 * Tool, user, thinking and empty-content assistant messages never qualify, so
 * the copied text is always a real response.
 */
export function getLastAssistantText(messages: TUIMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (!message) {
			continue
		}
		if (message.role === "assistant" && message.content.trim().length > 0) {
			return message.content
		}
	}
	return null
}

/**
 * Copy the last assistant response to the clipboard.
 *
 * Every activation reports exactly one toast: success after the clipboard
 * write, error when the write fails, info when there is nothing to copy.
 * A silent activation is the failure this contract prevents.
 */
export async function copyLastAssistantResponse(
	messages: TUIMessage[],
	copy: (text: string) => Promise<boolean>,
	notify: (message: string, type?: ToastType) => void,
): Promise<void> {
	const text = getLastAssistantText(messages)
	if (text === null) {
		notify("No assistant response to copy", "info")
		return
	}

	const copied = await copy(text)
	if (copied) {
		notify("Copied last response to clipboard", "success")
	} else {
		notify("Failed to copy response to clipboard", "error")
	}
}
