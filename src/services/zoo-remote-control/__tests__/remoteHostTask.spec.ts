import { describe, expect, it, vi } from "vitest"

import type { Task } from "../../../core/task/Task"
import { userSegments } from "../../../shared/mentionSegments"
import { toRemoteHostTask } from "../remoteHostTask"

function setup({ pendingAsk = false, running = false } = {}) {
	const task = {
		taskId: "task-1",
		lastMessageTs: 42,
		hasPendingAsk: () => pendingAsk,
		terminalProcesses: new Map(running ? [["command", {}]] : []),
		approveAsk: vi.fn(),
		denyAsk: vi.fn(),
		handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		submitUserMessage: vi.fn().mockResolvedValue(undefined),
		messageQueueService: { addMessage: vi.fn() },
	}
	return { task, host: toRemoteHostTask(task as unknown as Task) }
}

describe("toRemoteHostTask", () => {
	it.each([true, false])("reports a running command: %s", (running) => {
		expect(setup({ running }).host.hasRunningCommand()).toBe(running)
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

		expect(task.approveAsk).toHaveBeenCalledExactlyOnceWith({ text: "yes" })
		expect(task.denyAsk).toHaveBeenCalledExactlyOnceWith({ text: "no" })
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
			userSegments(text),
		)
		expect(waiting.task.messageQueueService.addMessage).not.toHaveBeenCalled()

		const busy = setup({ pendingAsk: false })
		await busy.host.submitMessage(text)
		expect(busy.task.messageQueueService.addMessage).toHaveBeenCalledExactlyOnceWith(
			text,
			undefined,
			userSegments(text),
		)
		expect(busy.task.submitUserMessage).not.toHaveBeenCalled()
	})
})
