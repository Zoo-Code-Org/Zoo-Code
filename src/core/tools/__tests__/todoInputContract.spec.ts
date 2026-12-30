import { getLatestTodo, isTodoAcknowledgment } from "../../../shared/todo"
import type { ClineMessage, TodoItem } from "@roo-code/types"
import type { Task } from "../../task/Task"
import type { ToolCallbacks } from "../BaseTool"
import { NativeToolCallParser } from "../../assistant-message/NativeToolCallParser"
import { restoreTodoListForTask, setPendingTodoList, updateTodoListTool } from "../UpdateTodoListTool"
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
	}
	// The tools under test use only these in-memory fields, notifications and error counters.
	const task = state as unknown as Task
	const callbacks = {
		toolCallId: "call",
		pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
		handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
		askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
	}
	return { state, task, callbacks }
}

describe("accepted checklist rows", () => {
	it.each([
		[undefined, false],
		["{", false],
		["{}", false],
		['{"acceptedUnchanged":false}', false],
		['{"acceptedUnchanged":"true"}', false],
		['{"acceptedUnchanged":true}', true],
	] as const)("recognizes only explicit acceptance (%s)", (text, accepted) => {
		expect(isTodoAcknowledgment({ ts: 1, type: "say", say: "user_edit_todos", text })).toBe(accepted)
		expect(isTodoAcknowledgment({ ts: 2, type: "say", say: "text", text })).toBe(false)
	})
})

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
		expect(callbacks.askApproval).toHaveBeenCalledExactlyOnceWith("tool", expect.any(String))
		const proposal = JSON.parse(callbacks.askApproval.mock.calls[0]?.[1] ?? "{}")
		expect(proposal).not.toHaveProperty("todos")
		expect(proposal.proposedTodos).toEqual([
			expect.objectContaining({ content: "#17: add https://example.com/link", status: "in_progress" }),
			expect.objectContaining({ content: "Tests", status: "pending" }),
		])
		expect(callbacks.handleError).not.toHaveBeenCalled()
		expect(state.consecutiveMistakeCount).toBe(0)
		expect(state.todoList).toEqual(proposal.proposedTodos)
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

	it.each([false, true])("restores only accepted replacements after reopening (approved=%s)", async (approved) => {
		const { state, task, callbacks } = fixture()
		const previous = state.todoList
		state.clineMessages.push({
			type: "ask",
			ask: "tool",
			ts: 1,
			text: JSON.stringify({ tool: "updateTodoList", todos: previous }),
		})
		callbacks.askApproval.mockImplementationOnce(async (_ask, text) => {
			state.clineMessages.push({ type: "ask", ask: "tool", ts: 2, text })
			const pending = fixture().task
			pending.clineMessages = JSON.parse(JSON.stringify(state.clineMessages))
			restoreTodoListForTask(pending)
			expect(pending.todoList).toEqual(previous)
			return approved
		})
		state.say.mockImplementationOnce(async (say, text) => {
			state.clineMessages.push({ type: "say", say, ts: 3, text })
		})
		await updateTodoListTool.execute({ todos: [{ content: "Replacement" }] }, task, callbacks)
		if (approved) expect(JSON.parse(state.clineMessages.at(-1)!.text!)).toMatchObject({ acceptedUnchanged: true })
		const resumed = fixture().task
		resumed.clineMessages = JSON.parse(JSON.stringify(state.clineMessages))
		restoreTodoListForTask(resumed)
		expect(resumed.todoList?.map((item) => item.content)).toEqual([approved ? "Replacement" : "Keep working"])
		expect(resumed.todoList).toEqual(task.todoList)
		expect(callbacks.handleError).not.toHaveBeenCalled()
	})
	it("does not apply a proposal removed by a rewind while approval was pending", async () => {
		const { state, task, callbacks } = fixture()
		const initial = state.todoList
		callbacks.askApproval.mockImplementationOnce(async (_ask, text) => {
			state.clineMessages.push({ type: "ask", ask: "tool", ts: 4, text })
			state.clineMessages = state.clineMessages.slice(0, -1)
			return true
		})
		await updateTodoListTool.execute({ todos: "[ ] superseded" }, task, callbacks)
		expect(state.say).not.toHaveBeenCalled()
		expect(state.todoList).toBe(initial)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("not applied"))
	})
	it("preserves a rewind completed while the acceptance is being published", async () => {
		const { state, task, callbacks } = fixture()
		const previous = state.todoList
		let release!: () => void
		const wait = new Promise<void>((resolve) => {
			release = resolve
		})
		state.say.mockImplementationOnce(async (say, text) => {
			state.clineMessages.push({ type: "say", say, text, ts: 2 })
			await wait
		})
		const pending = updateTodoListTool.execute({ todos: "[ ] old update" }, task, callbacks)
		await vi.waitFor(() => expect(state.say).toHaveBeenCalledOnce())
		state.clineMessages = []
		state.todoList = previous
		release()
		await pending
		expect(state.todoList).toBe(previous)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("rewound"))
	})
	it("reports approval failure without claiming a successful update", async () => {
		const { state, task, callbacks } = fixture()
		const failure = new Error("approval could not be saved")
		callbacks.askApproval.mockRejectedValueOnce(failure)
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
			proposedTodos: [expect.objectContaining({ content: "Completed item", status: "completed" })],
		})
		expect(state.todoList).toBe(previous)
	})

	it.each(["[ ] Draft", "[ ] One\n[ "])(
		"restores only the accepted list after an invalid final call following %j",
		async (todos) => {
			const { state, task, callbacks } = fixture()
			const accepted = state.todoList
			state.clineMessages.push({
				ts: 1,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "updateTodoList", todos: accepted }),
			})
			await updateTodoListTool.handlePartial(task, {
				type: "tool_use",
				name: "update_todo_list",
				params: {},
				nativeArgs: { todos },
				partial: true,
			})
			const [, text] = state.ask.mock.calls[0] ?? []
			expect(text).toContain("updateTodoList")
			state.clineMessages.push({ ts: 2, type: "ask", ask: "tool", text, partial: true })
			await updateTodoListTool.execute({ todos: "bad input" }, task, callbacks)
			expect(callbacks.askApproval).not.toHaveBeenCalled()
			const resumed = fixture().task
			resumed.clineMessages = JSON.parse(JSON.stringify(state.clineMessages))
			restoreTodoListForTask(resumed)
			expect(resumed.todoList).toEqual(accepted)
		},
	)
	it("isolates simultaneous proposals and edits across tasks", async () => {
		const a = fixture(),
			b = fixture()
		a.callbacks.askApproval.mockImplementationOnce(async () => {
			b.callbacks.askApproval.mockImplementationOnce(async () => {
				setPendingTodoList(b.task, [{ id: "edited", content: "Edited second", status: "pending" }])
				return true
			})
			await updateTodoListTool.execute({ todos: "[ ] Second" }, b.task, b.callbacks)
			return true
		})
		await updateTodoListTool.execute({ todos: "[ ] First" }, a.task, a.callbacks)
		expect(a.task.todoList?.[0]?.content).toBe("First")
		expect(b.task.todoList?.[0]?.content).toBe("Edited second")
		expect(b.callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("Edited second"))
		expect(b.state.say).toHaveBeenCalledWith(
			"user_edit_todos",
			JSON.stringify({ tool: "updateTodoList", todos: b.task.todoList }),
		)
	})
	it.each(["abort", "abandoned"] as const)("ignores approval after %s", async (flag) => {
		const { task, callbacks, state } = fixture()
		const saved = structuredClone(task.todoList)
		callbacks.askApproval.mockImplementationOnce(async () => {
			Object.assign(task, { [flag]: true })
			return true
		})
		await updateTodoListTool.execute({ todos: "[ ] New item" }, task, callbacks)
		expect(callbacks.pushToolResult).toHaveBeenCalledWith(expect.stringContaining("task changed during approval"))
		expect(task.todoList).toEqual(saved)
		expect(state.say).not.toHaveBeenCalled()
	})

	it("leaves the previous list active if the acceptance cannot be saved", async () => {
		const { state, task, callbacks } = fixture()
		state.say.mockRejectedValueOnce(new Error("write failed"))
		await updateTodoListTool.execute({ todos: "[ ] Change" }, task, callbacks)
		expect(state.todoList[0]?.id).toBe("existing")
		expect(callbacks.handleError).toHaveBeenCalledOnce()
		expect(callbacks.pushToolResult).not.toHaveBeenCalled()
	})
	it("ignores partial and denied legacy asks", () => {
		const { state, task } = fixture()
		const text = JSON.stringify({ tool: "updateTodoList", todos: state.todoList })
		const draft = JSON.stringify({ tool: "updateTodoList", todos: [] })
		state.clineMessages.push(
			{ type: "ask", ask: "tool", ts: 1, text },
			{ type: "ask", ask: "tool", ts: 2, text: draft, partial: true },
			{ type: "ask", ask: "tool", ts: 3, text: draft, autoApprovalDecision: "deny" },
		)
		restoreTodoListForTask(task)
		expect(task.todoList?.[0]?.id).toBe("existing")
	})
	it("distinguishes an accepted empty list from a missing checklist in a delegated task", () => {
		const seed = fixture().state.todoList
		const cleared = {
			type: "say",
			say: "user_edit_todos",
			ts: 1,
			text: JSON.stringify({ tool: "updateTodoList", todos: [] }),
		} as const
		expect(getLatestTodo([cleared], 1, seed)).toEqual(seed)
		expect(getLatestTodo([cleared], 2, seed)).toEqual([])
	})
	it("requires approval before an intentional empty replacement", async () => {
		const { state, task, callbacks } = fixture()
		const before = state.todoList
		callbacks.askApproval.mockImplementationOnce(async () => {
			expect(state.todoList).toBe(before)
			return true
		})
		await updateTodoListTool.execute({ todos: "" }, task, callbacks)
		expect(state.todoList).toEqual([])
		expect(callbacks.askApproval).toHaveBeenCalledExactlyOnceWith(
			"tool",
			JSON.stringify({ tool: "updateTodoList", proposedTodos: [] }),
		)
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
