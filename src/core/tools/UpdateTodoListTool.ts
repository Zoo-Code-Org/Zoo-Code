import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolUse } from "../../shared/tools"
import { TodoItem } from "@roo-code/types"
import { parseTodoListPreview, parseTodoListInput } from "./todoChecklist"
import { getLatestTodo } from "../../shared/todo"

export { parseMarkdownChecklist } from "./todoChecklist"

interface UpdateTodoListParams {
	todos: unknown
}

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
				todos: normalizedTodos,
			})

			if (!(await askApproval("tool", approvalMsg))) {
				pushToolResult("User declined to update the todoList.")
				return
			}

			await setTodoListForTask(task, normalizedTodos)
			task.consecutiveMistakeCount = 0
			pushToolResult(formatResponse.toolResult("Todo list updated successfully."))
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
			todos: todos,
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

export const updateTodoListTool = new UpdateTodoListTool()
