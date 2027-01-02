import { describe, expect, it, vi } from "vitest"

import type { ClineAsk } from "@roo-code/types"

import { createRemoteHostTask, remoteSegments, type RemoteControllableTask } from "../remoteHostTask.js"

type Options = { pendingAsk?: boolean; running?: boolean; ask?: ClineAsk; abort?: boolean; abandoned?: boolean }

function setup({
	pendingAsk = false,
	running = false,
	ask = "followup",
	abort = false,
	abandoned = false,
}: Options = {}) {
	const clineMessages: { ts: number; ask?: ClineAsk }[] = [
		{ ts: 20, ask: "command" },
		{ ts: 30, ask: "command" },
		pendingAsk ? { ts: 42, ask } : { ts: 42 },
	]
	const task = {
		abort,
		abandoned,
		taskId: "task-1",
		instanceId: "instance-1",
		lastMessageTs: 42,
		clineMessages,
		hasPendingAsk: () => pendingAsk,
		terminalProcesses: new Map(running ? [["command", {}]] : []),
		handleWebviewAskResponse: vi.fn(),
		handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		submitUserMessage: vi.fn(async () => {
			pendingAsk = false
		}),
		messageQueueService: { addMessage: vi.fn() },
	} satisfies RemoteControllableTask
	return { task, host: createRemoteHostTask(task, () => {}) }
}

describe("createRemoteHostTask", () => {
	it("names the newest command only while one is running", () => {
		expect(setup({ running: true }).host.runningCommandTs()).toBe(30)
		expect(setup({ running: false }).host.runningCommandTs()).toBeUndefined()
	})

	it("names the copy of the task, which changes when the task is reopened", () => {
		expect(setup().host.instanceId).toBe("instance-1")
	})

	it("names the waiting ask only while one is waiting", () => {
		expect(setup({ pendingAsk: true }).host.pendingAskTs()).toBe(42)
		expect(setup({ pendingAsk: false }).host.pendingAskTs()).toBeUndefined()
	})

	it("passes approvals, denials and terminal operations to the task", async () => {
		const { task, host } = setup({ pendingAsk: true, running: true })
		host.approveAsk({ text: "yes" })
		host.denyAsk({ text: "no" })
		await host.handleTerminalOperation("abort")

		expect(task.handleWebviewAskResponse.mock.calls).toEqual([
			["yesButtonClicked", "yes", [], remoteSegments("yes")],
			["noButtonClicked", "no", [], remoteSegments("no")],
		])
		expect(task.handleTerminalOperation).toHaveBeenCalledExactlyOnceWith("abort")
	})

	it("answers a waiting ask with a message, and queues it while the agent is busy", async () => {
		const text = "look at @/src/index.ts"
		const waiting = setup({ pendingAsk: true })
		await waiting.host.submitMessage(text)
		expect(waiting.task.submitUserMessage).toHaveBeenCalledExactlyOnceWith(
			text,
			undefined,
			undefined,
			undefined,
			remoteSegments(text),
		)
		expect(waiting.task.messageQueueService.addMessage).not.toHaveBeenCalled()

		const busy = setup({ pendingAsk: false })
		await busy.host.submitMessage(text)
		expect(busy.task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
			text,
			undefined,
			remoteSegments(text),
			{ remote: true },
		)
		expect(busy.task.submitUserMessage).not.toHaveBeenCalled()
	})

	it("rejects a message that the task did not take", async () => {
		const { task, host } = setup({ pendingAsk: true })
		task.submitUserMessage.mockResolvedValue(undefined)
		await expect(host.submitMessage("hi")).rejects.toThrow("The task did not take the message")
	})

	it("counts a message as taken when the next ask already waits", async () => {
		const { task, host } = setup({ pendingAsk: true })
		task.submitUserMessage.mockImplementation(async () => {
			task.lastMessageTs = 43
		})
		await expect(host.submitMessage("hi")).resolves.toBeUndefined()
	})

	it.each(["api_req_failed", "auto_approval_max_req_reached"] as const)(
		"queues a message at an %s prompt, which reads only the button",
		async (ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			await host.submitMessage("try the other file")
			expect(task.submitUserMessage).not.toHaveBeenCalled()
			expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
				"try the other file",
				undefined,
				remoteSegments("try the other file"),
				{ remote: true },
			)
		},
	)

	it.each(["api_req_failed", "auto_approval_max_req_reached"] as const)(
		"presses the button at an %s prompt and queues the text sent with it",
		(ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			host.approveAsk({ text: "retry with the other file" })
			expect(task.handleWebviewAskResponse).toHaveBeenCalledExactlyOnceWith("yesButtonClicked", "", [], [])
			expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
				"retry with the other file",
				undefined,
				remoteSegments("retry with the other file"),
				{ remote: true },
			)
		},
	)

	it.each(["resume_task", "resume_completed_task", "completion_result", "mistake_limit_reached"] as const)(
		"sends the text of a button at a %s prompt as a typed reply, the only answer whose text it reads",
		(ask) => {
			const { task, host } = setup({ pendingAsk: true, ask })
			host.approveAsk({ text: "and add a test" })
			host.approveAsk()
			expect(task.handleWebviewAskResponse.mock.calls).toEqual([
				["messageResponse", "and add a test", [], remoteSegments("and add a test")],
				["yesButtonClicked", "", [], []],
			])
			expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
		},
	)

	it("says which prompt waits, so that one a denial cannot refuse is never denied", () => {
		expect(setup({ pendingAsk: true, ask: "resume_task" }).host.pendingAskType()).toBe("resume_task")
		expect(setup().host.pendingAskType()).toBeUndefined()
	})

	it("goes by the waiting prompt when an earlier one has the same timestamp", async () => {
		const { task, host } = setup({ pendingAsk: true, ask: "api_req_failed" })
		task.clineMessages.unshift({ ts: 42, ask: "followup" })
		await host.submitMessage("try the other file")
		expect(task.submitUserMessage).not.toHaveBeenCalled()
		expect(task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
			"try the other file",
			undefined,
			remoteSegments("try the other file"),
			{ remote: true },
		)
	})

	it.each([{ abort: true }, { abandoned: true }])("refuses a message for a stopping task (%o)", async (stopping) => {
		const { task, host } = setup(stopping)
		await expect(host.submitMessage("hi")).rejects.toThrow("The task is stopping")
		expect(task.submitUserMessage).not.toHaveBeenCalled()
		expect(task.messageQueueService.addMessage).not.toHaveBeenCalled()
	})
})
