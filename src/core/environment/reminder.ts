import { TodoItem, TodoStatus } from "@roo-code/types"

/**
 * Format the reminders section as a markdown block in English, with basic instructions.
 */
export function formatReminderSection(todoList?: TodoItem[], canUpdate = true): string {
	if (!todoList || todoList.length === 0) {
		return canUpdate
			? "You have not created a todo list yet. Create one with `update_todo_list` if your task is complicated or involves multiple steps."
			: ""
	}
	const statusMap: Record<TodoStatus, string> = {
		pending: "Pending",
		in_progress: "In Progress",
		completed: "Completed",
	}
	const lines: string[] = [
		"====",
		"",
		"REMINDERS",
		"",
		canUpdate
			? "Below is your current list of reminders for this task. Keep them updated as you progress."
			: "Below is your current list of reminders for this task.",
		"",
	]

	lines.push("| # | Content | Status |")
	lines.push("|---|---------|--------|")
	todoList.forEach((item, idx) => {
		const escapedContent = item.content.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
		lines.push(`| ${idx + 1} | ${escapedContent} | ${statusMap[item.status] || item.status} |`)
	})
	lines.push("")

	if (canUpdate) {
		lines.push(
			"",
			"IMPORTANT: When task status changes, remember to call the `update_todo_list` tool to update your progress.",
			"",
		)
	}
	return lines.join("\n")
}
