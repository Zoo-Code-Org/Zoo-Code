import type { ClineMessage, TodoItem } from "@roo-code/types"

/** Accepted proposals are part of persisted history but have their own visible ask. */
export function isTodoAcknowledgment(message: ClineMessage): boolean {
	if (message.type !== "say" || message.say !== "user_edit_todos" || !message.text) return false
	try {
		return JSON.parse(message.text)?.acceptedUnchanged === true
	} catch {
		return false
	}
}

export function getLatestTodo(
	clineMessages: readonly ClineMessage[],
	before = Infinity,
	initial: TodoItem[] = [],
): TodoItem[] {
	for (let i = clineMessages.length - 1; i >= 0; i--) {
		const msg = clineMessages[i]
		if (msg.ts >= before || !msg.text) continue
		const accepted = msg.type === "say" && msg.say === "user_edit_todos"
		const legacy = msg.type === "ask" && msg.ask === "tool" && !msg.partial && msg.autoApprovalDecision !== "deny"
		if (!accepted && !legacy) continue
		try {
			const item = JSON.parse(msg.text)
			if (item?.tool === "updateTodoList" && item.preview !== true && Array.isArray(item.todos)) return item.todos
		} catch {
			// Ignore malformed historical tool rows.
		}
	}
	return initial
}
