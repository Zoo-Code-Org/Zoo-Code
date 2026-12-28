import type { ClineMessage, TodoItem } from "@roo-code/types"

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
