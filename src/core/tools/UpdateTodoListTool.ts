import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolUse } from "../../shared/tools"
import cloneDeep from "clone-deep"
import { TodoItem } from "@roo-code/types"
import { parseTodoListPreview, parseTodoListInput } from "./todoChecklist"
import { getLatestTodo } from "../../shared/todo"

export { parseMarkdownChecklist } from "./todoChecklist"

interface UpdateTodoListParams {
	todos: unknown
}

const pendingTodos = new WeakMap<Task, TodoItem[]>()

export class UpdateTodoListTool extends BaseTool<"update_todo_list"> {
	readonly name = "update_todo_list" as const

	async execute(params: UpdateTodoListParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, handleError, askApproval } = callbacks
		try {
			let normalizedTodos: TodoItem[]
			try {
				normalizedTodos = parseTodoListInput(params?.todos)
			} catch (error) {
				task.consecutiveMistakeCount++
				task.recordToolError("update_todo_list")
				task.didToolFailInCurrentTurn = true
				pushToolResult(formatResponse.toolError(error instanceof Error ? error.message : String(error)))
				return
			}

			const approvalMsg = JSON.stringify({
				tool: "updateTodoList",
				// Earlier readers treat every todos array as accepted, even on a declined ask.
				proposedTodos: normalizedTodos,
			})

			if (pendingTodos.has(task)) throw new Error("A checklist approval is already pending for this task.")
			const proposedHistory = task.clineMessages
			pendingTodos.set(task, cloneDeep(normalizedTodos))
			let approvedTodoList: TodoItem[] | undefined
			try {
				if (await askApproval("tool", approvalMsg)) approvedTodoList = pendingTodos.get(task)
			} finally {
				pendingTodos.delete(task)
			}
			if (!approvedTodoList) {
				pushToolResult("User declined to update the todoList.")
				return
			}

			// A rewind can remove the approval row before askApproval resolves.
			if (task.clineMessages !== proposedHistory || task.abort === true || task.abandoned === true) {
				pushToolResult("The task changed during approval. The proposed checklist was not applied.")
				return
			}
			const isTodoListChanged = JSON.stringify(normalizedTodos) !== JSON.stringify(approvedTodoList)
			if (isTodoListChanged) normalizedTodos = approvedTodoList
			// A final ask is still only a proposal. Keep a separate accepted record so a
			// declined or interrupted replacement cannot become active after reopening.
			await task.say(
				"user_edit_todos",
				JSON.stringify({
					tool: "updateTodoList",
					todos: normalizedTodos,
					...(!isTodoListChanged && { acceptedUnchanged: true }),
				}),
			)
			// say() persists the row and awaits webview publication. A rewind during
			// that second await has already restored the checklist for the new history.
			if (task.clineMessages !== proposedHistory) {
				pushToolResult("The conversation was rewound. Use the checklist from the restored history.")
				return
			}
			await setTodoListForTask(task, normalizedTodos)
			task.consecutiveMistakeCount = 0

			if (isTodoListChanged) {
				const md = todoListToMarkdown(normalizedTodos)
				pushToolResult(formatResponse.toolResult("User edits todo:\n\n" + md))
			} else {
				pushToolResult(formatResponse.toolResult("Todo list updated successfully."))
			}
		} catch (error) {
			await handleError("update todo list", error instanceof Error ? error : new Error(String(error)))
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"update_todo_list">): Promise<void> {
		const todosRaw = block.nativeArgs?.todos ?? block.params.todos

		// Parse the markdown checklist to maintain consistent format with execute()
		let todos: TodoItem[]
		try {
			todos = parseTodoListInput(todosRaw)
		} catch {
			// An incomplete streamed checklist may still contain completed lines.
			todos = parseTodoListPreview(todosRaw)
		}

		const approvalMsg = JSON.stringify({
			tool: "updateTodoList",
			// A stream can end in a parse error without ever replacing this row with an approval.
			proposedTodos: todos,
		})
		await task.ask("tool", approvalMsg, block.partial).catch(() => {})
	}
}

export async function setTodoListForTask(cline?: Task, todos?: TodoItem[]) {
	if (cline === undefined) return
	cline.todoList = Array.isArray(todos) ? todos : []
}

export function restoreTodoListForTask(cline: Task, todoList?: TodoItem[]) {
	if (todoList) {
		cline.todoList = Array.isArray(todoList) ? todoList : []
		return
	}
	cline.todoList = getLatestTodo(cline.clineMessages)
}

function todoListToMarkdown(todos: TodoItem[]): string {
	return todos
		.map((t) => {
			let box = "[ ]"
			if (t.status === "completed") box = "[x]"
			else if (t.status === "in_progress") box = "[-]"
			return `${box} ${t.content}`
		})
		.join("\n")
}

export function setPendingTodoList(task: Task, todos: TodoItem[]) {
	if (pendingTodos.has(task)) pendingTodos.set(task, cloneDeep(todos))
}

export const updateTodoListTool = new UpdateTodoListTool()
