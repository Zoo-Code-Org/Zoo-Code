import type { ClineMessage } from "@roo-code/types"

import { Task } from "../Task"

interface TaskInternals {
	clineMessages: ClineMessage[]
	saveClineMessages: ReturnType<typeof vi.fn>
	updateClineMessage: ReturnType<typeof vi.fn>
	checkpointSave: ReturnType<typeof vi.fn>
	autoApprovalTimeoutRef: unknown
}

function internals(task: Task): TaskInternals {
	return task as unknown as TaskInternals
}

function createTask(messages: ClineMessage[]) {
	const task = Object.create(Task.prototype) as Task
	Object.assign(internals(task), {
		clineMessages: messages,
		saveClineMessages: vi.fn(async () => true),
		updateClineMessage: vi.fn(async () => {}),
		checkpointSave: vi.fn(async () => {}),
		autoApprovalTimeoutRef: undefined,
	})
	return task
}

function ask(kind: ClineMessage["ask"], ts = 1): ClineMessage {
	return { ts, type: "ask", ask: kind, text: "{}" }
}

describe("Task.handleWebviewAskResponse isAnswered marking", () => {
	it.each(["command", "use_mcp_server"] as const)("marks approved %s ask and persists it", (kind) => {
		const message = ask(kind)
		const task = createTask([message])

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(message.isAnswered).toBe(true)
		expect(internals(task).updateClineMessage).toHaveBeenCalledWith(message)
		expect(internals(task).saveClineMessages).toHaveBeenCalled()
	})

	it.each(["command", "use_mcp_server", "tool"] as const)("does not mark denied %s ask", (kind) => {
		const message = ask(kind)
		const task = createTask([message])

		task.handleWebviewAskResponse("noButtonClicked", "feedback")

		expect(message.isAnswered).not.toBe(true)
		expect(internals(task).saveClineMessages).not.toHaveBeenCalled()
	})

	it.each(["command", "use_mcp_server"] as const)("marks %s ask via approveAsk()", (kind) => {
		const message = ask(kind)
		const task = createTask([message])

		task.approveAsk()

		expect(message.isAnswered).toBe(true)
		expect(internals(task).saveClineMessages).toHaveBeenCalled()
	})

	it("still marks approved tool asks", () => {
		const message = ask("tool")
		const task = createTask([message])

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(message.isAnswered).toBe(true)
	})

	it("still marks followup asks on messageResponse and approval", () => {
		const first = ask("followup", 1)
		const task = createTask([first])
		task.handleWebviewAskResponse("messageResponse", "answer")
		expect(first.isAnswered).toBe(true)

		const second = ask("followup", 2)
		internals(task).clineMessages.push(second)
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(second.isAnswered).toBe(true)
	})

	it("does not mark approval asks on messageResponse", () => {
		const message = ask("command")
		const task = createTask([message])

		task.handleWebviewAskResponse("messageResponse", "text")

		expect(message.isAnswered).not.toBe(true)
	})

	it.each(["command", "use_mcp_server"] as const)("marks approved %s ask with text and images", (kind) => {
		const message = ask(kind)
		const task = createTask([message])

		task.handleWebviewAskResponse("yesButtonClicked", "proceed", ["data:image/png;base64,abc"])

		expect(message.isAnswered).toBe(true)
		expect(internals(task).updateClineMessage).toHaveBeenCalledWith(message)
		expect(internals(task).saveClineMessages).toHaveBeenCalled()
	})

	it.each(["command", "use_mcp_server", "tool"] as const)(
		"does not mark denied %s ask without feedback or via denyAsk()",
		(kind) => {
			const message = ask(kind)
			const task = createTask([message])

			task.handleWebviewAskResponse("noButtonClicked")
			expect(message.isAnswered).not.toBe(true)

			task.denyAsk()
			expect(message.isAnswered).not.toBe(true)
			expect(internals(task).saveClineMessages).not.toHaveBeenCalled()
		},
	)

	it("does not modify or persist when no unanswered approval ask exists", () => {
		const answered: ClineMessage = { ts: 1, type: "ask", ask: "command", text: "{}", isAnswered: true }
		const task = createTask([answered])

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(internals(task).updateClineMessage).not.toHaveBeenCalled()
		expect(internals(task).saveClineMessages).not.toHaveBeenCalled()
	})

	it("logs persistence failure without throwing when saving approved command ask", async () => {
		const message = ask("command")
		const task = createTask([message])
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		internals(task).saveClineMessages = vi.fn().mockRejectedValue(new Error("disk full"))

		try {
			expect(() => task.handleWebviewAskResponse("yesButtonClicked")).not.toThrow()
			await Promise.resolve()
			expect(message.isAnswered).toBe(true)
			expect(errorSpy).toHaveBeenCalled()
		} finally {
			errorSpy.mockRestore()
		}
	})
})
