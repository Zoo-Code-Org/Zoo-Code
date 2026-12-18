import type { ClineMessage, TodoItem } from "@roo-code/types"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { NativeToolCallParser } from "../../assistant-message/NativeToolCallParser"
import { restoreTodoListForTask, updateTodoListTool } from "../UpdateTodoListTool"
import { newTaskTool } from "../NewTaskTool"

function fixture(taskId = "task") {
	const state = {
		taskId,
		consecutiveMistakeCount: 0,
		didToolFailInCurrentTurn: false,
		recordToolError: vi.fn<Task["recordToolError"]>(),
		todoList: [{ id: "existing", content: "Keep working", status: "in_progress" }] as TodoItem[],
		clineMessages: [] as ClineMessage[],
		say: vi.fn<Task["say"]>().mockResolvedValue(undefined),
		ask: vi.fn<Task["ask"]>().mockResolvedValue({ response: "yesButtonClicked" }),
		applyApprovedTodoList: vi.fn<Task["applyApprovedTodoList"]>(),
	}
	// The tools under test use only these in-memory fields, notifications and error counters.
	state.applyApprovedTodoList.mockImplementation(async (todos) => {
		state.todoList = todos
	})
	const task = state as unknown as Task
	const callbacks = {
		toolCallId: "call",
		pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
		handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
		askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
	}
	return { state, task, callbacks }
}

describe("native TODO calls", () => {
	it.each([
		"[-] #17: add https://example.com/link\n[ ] Tests",
		[{ content: "#17: add https://example.com/link", status: "in_progress" }, { content: "Tests" }],
		JSON.stringify([{ content: "#17: add https://example.com/link", status: "in_progress" }, { content: "Tests" }]),
	])("passes supported JSON arguments through the real parser and tool (%j)", async (todos) => {
		const { state, task, callbacks } = fixture()
		state.consecutiveMistakeCount = 2
		const block = NativeToolCallParser.parseToolCall({
			name: "update_todo_list",
			id: "call",
			arguments: JSON.stringify({ todos }),
		})
		if (!block || block.type !== "tool_use") throw new Error("native JSON arguments did not parse")
		await updateTodoListTool.handle(task, block, callbacks)
		expect(state.todoList.map(({ content, status }) => ({ content, status }))).toEqual([
			{ content: "#17: add https://example.com/link", status: "in_progress" },
			{ content: "Tests", status: "pending" },
		])
		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(state.consecutiveMistakeCount).toBe(0)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("updated successfully"))
	})

	it.each([
		null,
		undefined,
		{},
		"[ ] Valid\ninvalid item",
		[{ content: "Valid" }, { content: "Bad status", status: "done" }],
	])("preserves the existing list and gives actionable feedback for invalid input (%j)", async (todos) => {
		const { state, task, callbacks } = fixture()
		const previous = state.todoList
		await updateTodoListTool.execute({ todos }, task, callbacks)
		expect(state.todoList).toBe(previous)
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("Call the tool with JSON arguments"),
		)
		expect(state.didToolFailInCurrentTurn).toBe(true)
	})

	it("reports a persistence failure without claiming a successful update", async () => {
		const { state, task, callbacks } = fixture()
		const failure = new Error("approval could not be saved")
		state.applyApprovedTodoList.mockRejectedValueOnce(failure)
		await updateTodoListTool.execute({ todos: "[ ] Replacement" }, task, callbacks)
		expect(state.todoList[0]?.id).toBe("existing")
		expect(callbacks.handleError).toHaveBeenCalledExactlyOnceWith("update todo list", failure)
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
	})

	it("keeps the list when approval is declined or throws", async () => {
		const { state, task, callbacks } = fixture()
		callbacks.askApproval.mockResolvedValueOnce(false)
		await updateTodoListTool.execute({ todos: "[ ] Replacement" }, task, callbacks)
		expect(state.todoList[0]?.id).toBe("existing")
		callbacks.askApproval.mockRejectedValueOnce(new Error("approval failed"))
		await updateTodoListTool.execute({ todos: "[ ] Replacement" }, task, callbacks)
		expect(state.todoList[0]?.id).toBe("existing")
	})

	it.each([
		Array.from({ length: 101 }, () => ({ content: "Task" })),
		"[ ] " + "x".repeat(12_001),
		[{ content: "x".repeat(6_000) }, { content: "x".repeat(6_001) }],
	])("rejects an oversized replacement before approval (%#)", async (todos) => {
		const { state, task, callbacks } = fixture()
		const previous = state.todoList
		await updateTodoListTool.execute({ todos }, task, callbacks)
		expect(state.todoList).toBe(previous)
		expect(callbacks.askApproval).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("100 items and 12000 content characters"),
		)
	})

	it("previews native arguments without changing accepted state", async () => {
		const { state, task } = fixture()
		await updateTodoListTool.handlePartial(task, {
			type: "tool_use",
			name: "update_todo_list",
			params: {},
			nativeArgs: { todos: "[ ] Preview" },
			partial: true,
		})
		expect(state.ask).toHaveBeenCalledWith("tool", expect.stringContaining("Preview"), true)
		expect(state.todoList[0]?.id).toBe("existing")
	})

	it("previews complete checklist entries before a streamed entry finishes", async () => {
		const { state, task } = fixture()
		const previous = state.todoList
		await updateTodoListTool.handlePartial(task, {
			type: "tool_use",
			name: "update_todo_list",
			params: {},
			nativeArgs: { todos: "[x] Completed item\n[ " },
			partial: true,
		})
		const [, preview, partial] = state.ask.mock.calls[0] ?? []
		expect(partial).toBe(true)
		expect(JSON.parse(preview ?? "")).toEqual({
			tool: "updateTodoList",
			todos: [expect.objectContaining({ content: "Completed item", status: "completed" })],
		})
		expect(state.todoList).toBe(previous)
	})

	it("restores the accepted JSON-format update from saved UI history", async () => {
		const { state, task, callbacks } = fixture()
		callbacks.askApproval.mockImplementationOnce(async (_type, text) => {
			state.clineMessages.push({ ts: 1, type: "ask", ask: "tool", text, isAnswered: true })
			return true
		})
		await updateTodoListTool.execute(
			{ todos: [{ content: "Saved JSON task", status: "in_progress" }] },
			task,
			callbacks,
		)
		const accepted = state.todoList
		state.clineMessages = JSON.parse(JSON.stringify(state.clineMessages))
		state.todoList = []
		restoreTodoListForTask(task)
		expect(state.todoList).toEqual(accepted)
	})

	it("requires approval before an intentional empty replacement", async () => {
		const { state, task, callbacks } = fixture()
		await updateTodoListTool.execute({ todos: "" }, task, callbacks)
		expect(callbacks.askApproval).toHaveBeenCalledOnce()
		expect(state.todoList).toEqual([])
	})

	it("rejects invalid initial todos before delegating a new task", async () => {
		const { task, callbacks } = fixture()
		const delegate = vi.fn()
		// NewTask validation additionally reads this provider state before delegation.
		task.providerRef = new WeakRef({
			getState: vi.fn().mockResolvedValue({}),
			delegateParentAndOpenChild: delegate,
		} as unknown as import("../../webview/ClineProvider").ClineProvider)
		await newTaskTool.execute(
			{ mode: "code", message: "Work", todos: '[{"content":"Task","status":"done"}]' },
			task,
			callbacks,
		)
		expect(delegate).not.toHaveBeenCalled()
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(
			expect.stringContaining("status must be pending, in_progress, or completed"),
		)
	})
})
