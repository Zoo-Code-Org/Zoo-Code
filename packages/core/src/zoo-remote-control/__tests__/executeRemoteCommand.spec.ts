import { describe, expect, it, vi } from "vitest"

import { executeRemoteCommand } from "../executeRemoteCommand.js"
import type {
	ZooRemoteCommandHost,
	ZooRemoteCommandHostTask,
	ZooRemoteHandledCommands,
} from "../executeRemoteCommand.js"

function liveTask(overrides: Partial<ZooRemoteCommandHostTask> = {}): ZooRemoteCommandHostTask {
	return {
		taskId: "t1",
		hasPendingAsk: () => false,
		pendingAskTs: () => undefined,
		hasRunningCommand: () => false,
		approveAsk: vi.fn(),
		denyAsk: vi.fn(),
		handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		submitMessage: vi.fn().mockResolvedValue(undefined),
		...overrides,
	}
}

function makeHost(overrides: Partial<ZooRemoteCommandHost> = {}): ZooRemoteCommandHost {
	return {
		isLifecycleCurrent: () => true,
		isEligible: () => true,
		isTaskConsented: () => true,
		handleModeSwitch: vi.fn().mockResolvedValue(undefined),
		switchModel: vi.fn().mockResolvedValue(undefined),
		getCurrentTask: () => undefined,
		cancelCurrentTask: vi.fn().mockResolvedValue(undefined),
		resumeTask: vi.fn().mockResolvedValue(undefined),
		startNewTask: vi.fn().mockResolvedValue(undefined),
		endRemoteSession: vi.fn().mockResolvedValue(undefined),
		...overrides,
	}
}

describe("executeRemoteCommand", () => {
	it("aborts a running command", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasRunningCommand: () => true })

		await executeRemoteCommand({
			command: {
				commandId: "k1",
				type: "terminal_operation",
				taskId: "t1",
				payload: { terminalOperation: "abort" },
			},
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.handleTerminalOperation).toHaveBeenCalledWith("abort")
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "k1", status: "acked" })
	})

	it("refuses a terminal operation when no command is running", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasRunningCommand: () => false })

		await executeRemoteCommand({
			command: {
				commandId: "k2",
				type: "terminal_operation",
				taskId: "t1",
				payload: { terminalOperation: "abort" },
			},
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.handleTerminalOperation).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "k2", status: "failed", errorCode: "no_running_command" })
	})

	it("switches the model and acks", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const switchModel = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "m1", type: "switch_model", payload: { modelId: "zai/glm-5.3-flash" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ switchModel }),
		})

		expect(switchModel).toHaveBeenCalledWith("zai/glm-5.3-flash")
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "m1", status: "acked" })
	})

	it("fails a model switch without a model", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const switchModel = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "m2", type: "switch_model" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ switchModel }),
		})

		expect(switchModel).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "m2", status: "failed", errorCode: "missing_model" })
	})

	it("rejects task commands for a task the user did not opt in", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42 })
		const cancelCurrentTask = vi.fn().mockResolvedValue(undefined)
		const host = makeHost({ getCurrentTask: () => task, isTaskConsented: () => false, cancelCurrentTask })

		for (const command of [
			{ commandId: "a", type: "approve_ask" as const, taskId: "t1", payload: { askTs: 42 } },
			{ commandId: "b", type: "message" as const, taskId: "t1", payload: { text: "hi", askTs: 42 } },
			{ commandId: "c", type: "cancel_task" as const, taskId: "t1" },
		]) {
			await executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host })
			expect(ackCommand).toHaveBeenLastCalledWith({
				commandId: command.commandId,
				status: "failed",
				errorCode: "task_not_consented",
			})
		}
		expect(task.approveAsk).not.toHaveBeenCalled()
		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(cancelCurrentTask).not.toHaveBeenCalled()
	})

	it("does not resume a task the user did not opt in", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const resumeTask = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "resume_task", taskId: "other" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ resumeTask, isTaskConsented: (taskId) => taskId === "t1" }),
		})

		expect(resumeTask).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "task_not_consented",
		})
	})

	it("rejects a message that would answer a different pending ask", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42 })
		const host = makeHost({
			getCurrentTask: () => task,
		})

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "late", askTs: 7 } },
			epoch: 1,
			client: { ackCommand },
			host,
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "ask_mismatch",
		})
	})

	it("rejects a follow-up that does not name the pending ask", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42 })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "answer_followup", taskId: "t1", payload: { text: "later" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => task,
			}),
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "missing_ask_id",
		})
	})

	it("acks and sends a message when eligible and lifecycle is current", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()
		const host = makeHost({ getCurrentTask: () => task })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host,
		})

		expect(task.submitMessage).toHaveBeenCalledWith("hi")
		expect(host.handleModeSwitch).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("refuses a message with no payload", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()

		await executeRemoteCommand({
			command: { commandId: "np", type: "message", taskId: "t1" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "np", status: "failed", errorCode: "empty_message" })
	})

	it("checks the lifecycle with the epoch the command was received in", async () => {
		const isLifecycleCurrent = vi.fn((epoch: number) => epoch === 7)
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()
		const host = makeHost({ isLifecycleCurrent, getCurrentTask: () => task })

		await executeRemoteCommand({
			command: { commandId: "c7", type: "message", taskId: "t1", payload: { text: "hi", mode: "code" } },
			epoch: 7,
			client: { ackCommand },
			host,
		})

		expect(task.submitMessage).toHaveBeenCalledWith("hi")
		expect(host.handleModeSwitch).toHaveBeenCalledWith("code")
		expect(ackCommand).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c7", status: "acked" })
		// Entry, before the send, before the mode switch, and before the ack.
		expect(isLifecycleCurrent.mock.calls).toEqual([[7], [7], [7], [7]])
	})

	it("checks the lifecycle with the received epoch before a failure ack", async () => {
		const isLifecycleCurrent = vi.fn((epoch: number) => epoch === 7)
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const host = makeHost({ isLifecycleCurrent })

		await executeRemoteCommand({
			command: { commandId: "m7", type: "switch_mode" },
			epoch: 7,
			client: { ackCommand },
			host,
		})

		expect(host.handleModeSwitch).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "m7", status: "failed", errorCode: "missing_mode" })
		expect(isLifecycleCurrent.mock.calls).toEqual([[7], [7]])
	})

	it("does nothing for a command received in an earlier epoch", async () => {
		const isLifecycleCurrent = vi.fn((epoch: number) => epoch === 7)
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()
		const host = makeHost({ isLifecycleCurrent, getCurrentTask: () => task })

		await executeRemoteCommand({
			command: { commandId: "c6", type: "message", taskId: "t1", payload: { text: "hi", mode: "code" } },
			epoch: 6,
			client: { ackCommand },
			host,
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(host.handleModeSwitch).not.toHaveBeenCalled()
		expect(ackCommand).not.toHaveBeenCalled()
		expect(isLifecycleCurrent.mock.calls).toEqual([[6]])
	})

	it("delivers a message to the task that was validated when the current task changes", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const first = liveTask({ taskId: "t1" })
		const second = liveTask({ taskId: "t2" })
		let reads = 0

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => {
					reads += 1
					return reads === 1 ? first : second
				},
			}),
		})

		expect(first.submitMessage).toHaveBeenCalledWith("hi")
		expect(second.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("switches mode after sending a message when payload.mode is set", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const handleModeSwitch = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "hi", mode: "code" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ handleModeSwitch, getCurrentTask: () => liveTask() }),
		})

		expect(handleModeSwitch).toHaveBeenCalledWith("code")
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("skips host actions when lifecycle is stale", async () => {
		const ackCommand = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				isLifecycleCurrent: () => false,
			}),
		})

		expect(ackCommand).not.toHaveBeenCalled()
	})

	it("acks not_eligible when the host is ineligible", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ isEligible: () => false }),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "not_eligible",
		})
	})

	it("acks missing_task_id when approve_ask omits the task id", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const approveAsk = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "approve_ask", payload: { askTs: 1 } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 1, approveAsk }),
			}),
		})

		expect(approveAsk).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "missing_task_id",
		})
	})

	it("acks no_pending_ask when approve_ask has no pending ask", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const approveAsk = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "approve_ask", taskId: "t1", payload: { askTs: 1 } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ approveAsk }),
			}),
		})

		expect(approveAsk).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "no_pending_ask",
		})
	})

	it("acks task_mismatch when command.taskId does not match the live task", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const cancelCurrentTask = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "cancel_task", taskId: "other" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask(),
				cancelCurrentTask,
			}),
		})

		expect(cancelCurrentTask).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "task_mismatch",
		})
	})

	it("acks missing_task_id for resume_task without a task id", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "resume_task" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost(),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "missing_task_id",
		})
	})

	it("keeps the claim when a follow-up mode switch fails after the message lands", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()
		const handleModeSwitch = vi.fn().mockRejectedValue(new Error("bad mode"))
		const handledCommands: ZooRemoteHandledCommands = new Map()
		const command = {
			commandId: "c1",
			type: "message" as const,
			taskId: "t1",
			payload: { text: "hi", mode: "code" },
		}
		const host = makeHost({ handleModeSwitch, getCurrentTask: () => task })

		await executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		await executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })

		expect(task.submitMessage).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenNthCalledWith(1, {
			commandId: "c1",
			status: "failed",
			errorCode: "mode_switch_failed",
			message: "bad mode",
		})
		expect(ackCommand).toHaveBeenNthCalledWith(2, {
			commandId: "c1",
			status: "failed",
			errorCode: "mode_switch_failed",
			message: "bad mode",
		})
	})

	it("acks end_remote_session and leaves the remote session", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const endRemoteSession = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "end_remote_session" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ endRemoteSession }),
		})

		expect(endRemoteSession).toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("acks end_remote_session after the host invalidates the lifecycle", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		let current = true
		const endRemoteSession = vi.fn(async () => {
			current = false
		})

		await executeRemoteCommand({
			command: { commandId: "c1", type: "end_remote_session" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ endRemoteSession, isLifecycleCurrent: () => current }),
		})

		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("keeps the end_remote_session claim when its ack fails after the session ended", async () => {
		const ackCommand = vi.fn().mockRejectedValue(new Error("offline"))
		const endRemoteSession = vi.fn().mockResolvedValue(undefined)
		const handledCommands: ZooRemoteHandledCommands = new Map()

		await executeRemoteCommand({
			command: { commandId: "e1", type: "end_remote_session" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ endRemoteSession }),
			handledCommands,
		})

		expect(endRemoteSession).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "e1", status: "acked" })
		await expect(handledCommands.get("e1")).resolves.toEqual({ commandId: "e1", status: "acked" })
	})

	it("does not ack end_remote_session when the host rejects", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "end_remote_session" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ endRemoteSession: vi.fn().mockRejectedValue(new Error("nope")) }),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "execution_failed",
			message: "nope",
		})
	})

	it("acks missing_mode for switch_mode without a mode", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "switch_mode", payload: {} },
			epoch: 1,
			client: { ackCommand },
			host: makeHost(),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "missing_mode",
		})
	})

	it("acks execution_failed when the host throws", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		const task = liveTask({ submitMessage: vi.fn().mockRejectedValue(new Error("boom")) })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "execution_failed",
			message: "boom",
		})
	})

	it("approves a pending ask and acks", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const approveAsk = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "approve_ask", taskId: "t1", payload: { text: "ok", askTs: 42 } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42, approveAsk }),
			}),
		})

		expect(approveAsk).toHaveBeenCalledWith({ text: "ok" })
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("denies a pending ask and acks", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const denyAsk = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "deny_ask", taskId: "t1", payload: { text: "no", askTs: 42 } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42, denyAsk }),
			}),
		})

		expect(denyAsk).toHaveBeenCalledWith({ text: "no" })
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("cancels the current task when taskId matches", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const cancelCurrentTask = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "cancel_task", taskId: "t1" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask(),
				cancelCurrentTask,
			}),
		})

		expect(cancelCurrentTask).toHaveBeenCalledOnce()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("resumes a task by id", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const resumeTask = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "resume_task", taskId: "t9" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ resumeTask }),
		})

		expect(resumeTask).toHaveBeenCalledWith("t9")
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("starts a new task", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const startNewTask = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "start_task", payload: { text: "go" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
		})

		expect(startNewTask).toHaveBeenCalledWith("go")
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("switches mode", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const handleModeSwitch = vi.fn().mockResolvedValue(undefined)

		await executeRemoteCommand({
			command: { commandId: "c1", type: "switch_mode", payload: { mode: "architect" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ handleModeSwitch }),
		})

		expect(handleModeSwitch).toHaveBeenCalledWith("architect")
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("acks duplicate commandIds without re-running the host action", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		let markStarted: () => void = () => {}
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		let releaseStart: () => void = () => {}
		const canFinish = new Promise<void>((resolve) => {
			releaseStart = resolve
		})
		const startNewTask = vi.fn(async () => {
			markStarted()
			await canFinish
		})
		const handledCommands: ZooRemoteHandledCommands = new Map()

		const firstExecution = executeRemoteCommand({
			command: { commandId: "dup", type: "start_task", payload: { text: "first" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
			handledCommands,
		})
		await started
		const secondExecution = executeRemoteCommand({
			command: { commandId: "dup", type: "start_task", payload: { text: "again" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
			handledCommands,
		})

		expect(startNewTask).toHaveBeenCalledTimes(1)
		await Promise.resolve()
		expect(ackCommand).not.toHaveBeenCalled()
		releaseStart()
		await Promise.all([firstExecution, secondExecution])
		expect(ackCommand).toHaveBeenCalledTimes(2)
		expect(ackCommand).toHaveBeenLastCalledWith({ commandId: "dup", status: "acked" })
	})

	it("does not start a task twice when the session restarts before the first start was acked", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const handledCommands: ZooRemoteHandledCommands = new Map()
		let currentEpoch = 1
		const startNewTask = vi.fn(async () => {
			currentEpoch = 2
		})
		const host = makeHost({ isLifecycleCurrent: (epoch) => epoch === currentEpoch, startNewTask })
		const command = { commandId: "start", type: "start_task" as const, payload: { text: "go" } }

		await executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		expect(ackCommand).not.toHaveBeenCalled()

		await executeRemoteCommand({ command, epoch: 2, client: { ackCommand }, host, handledCommands })
		expect(startNewTask).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({ commandId: "start", status: "acked" })
	})

	it.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("refuses $type while a task the user did not share is open, and allows it otherwise", async (command) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const isTaskConsented = (taskId: string) => taskId === "shared"
		const run = async (open: string | undefined) => {
			const host = makeHost({
				isTaskConsented,
				getCurrentTask: () => (open ? liveTask({ taskId: open }) : undefined),
			})
			await executeRemoteCommand({
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				host,
			})
			return vi.mocked(host.handleModeSwitch).mock.calls.length + vi.mocked(host.switchModel).mock.calls.length
		}

		expect(await run("private")).toBe(0)
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({
			commandId: "c",
			status: "failed",
			errorCode: "task_not_consented",
		})
		expect(await run("shared")).toBe(1)
		expect(await run(undefined)).toBe(1)
	})

	it("sends no ack for a duplicate whose first delivery fails, so the server can deliver it again", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		let failStart: (error: Error) => void = () => {}
		const startNewTask = vi.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					failStart = reject
				}),
		)
		const handledCommands: ZooRemoteHandledCommands = new Map()
		const host = makeHost({ startNewTask })
		const command = { commandId: "dup", type: "start_task" as const, payload: { text: "go" } }

		const first = executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		const second = executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		await Promise.resolve()
		failStart(new Error("boom"))
		await Promise.all([first, second])

		expect(startNewTask).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "dup",
			status: "failed",
			errorCode: "execution_failed",
			message: "boom",
		})
		expect(handledCommands.has("dup")).toBe(false)
	})

	it("refuses a start with no text, so the current task is not replaced", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const startNewTask = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "start_task", payload: { text: "  " } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
		})

		expect(startNewTask).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "failed", errorCode: "empty_task" })
	})

	it("refuses an empty message or answer", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42 })
		const host = makeHost({ getCurrentTask: () => task })

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "" } },
			epoch: 1,
			client: { ackCommand },
			host,
		})
		await executeRemoteCommand({
			command: { commandId: "c2", type: "answer_followup", taskId: "t1", payload: { askTs: 42 } },
			epoch: 1,
			client: { ackCommand },
			host,
		})

		expect(ackCommand).toHaveBeenNthCalledWith(1, { commandId: "c1", status: "failed", errorCode: "empty_message" })
		expect(ackCommand).toHaveBeenNthCalledWith(2, { commandId: "c2", status: "failed", errorCode: "empty_message" })
		expect(task.submitMessage).not.toHaveBeenCalled()
	})

	it("refuses a reply to an ask that has already closed instead of queuing it", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", taskId: "t1", payload: { text: "yes", askTs: 42 } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "failed", errorCode: "no_pending_ask" })
	})

	it("releases a failed commandId so redelivery can retry", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const startNewTask = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(undefined)
		const handledCommands: ZooRemoteHandledCommands = new Map()

		await executeRemoteCommand({
			command: { commandId: "retry-me", type: "start_task", payload: { text: "go" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
			handledCommands,
		})
		expect(handledCommands.has("retry-me")).toBe(false)
		expect(ackCommand).toHaveBeenLastCalledWith({
			commandId: "retry-me",
			status: "failed",
			errorCode: "execution_failed",
			message: "boom",
		})

		await executeRemoteCommand({
			command: { commandId: "retry-me", type: "start_task", payload: { text: "go" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
			handledCommands,
		})

		expect(startNewTask).toHaveBeenCalledTimes(2)
		expect(handledCommands.has("retry-me")).toBe(true)
		expect(ackCommand).toHaveBeenLastCalledWith({ commandId: "retry-me", status: "acked" })
	})

	it("acks missing_task_id for a message that does not name a task", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "message", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "missing_task_id",
		})
	})

	it("acks missing_ask_id when approve_ask omits the ask timestamp", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const approveAsk = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "approve_ask", taskId: "t1", payload: { text: "ok" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42, approveAsk }),
			}),
		})

		expect(approveAsk).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "missing_ask_id",
		})
	})

	it("acks ask_mismatch when approve_ask names a different ask", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const approveAsk = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c1", type: "approve_ask", taskId: "t1", payload: { askTs: 7 } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42, approveAsk }),
			}),
		})

		expect(approveAsk).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "c1",
			status: "failed",
			errorCode: "ask_mismatch",
		})
	})

	function currentFor(calls: number) {
		let remaining = calls
		return () => remaining-- > 0
	}

	it.each([
		["message", { type: "message", taskId: "t1", payload: { text: "hi" } }],
		["approve_ask", { type: "approve_ask", taskId: "t1", payload: { askTs: 42 } }],
		["deny_ask", { type: "deny_ask", taskId: "t1", payload: { askTs: 42 } }],
		["terminal_operation", { type: "terminal_operation", taskId: "t1", payload: { terminalOperation: "abort" } }],
		["switch_model", { type: "switch_model", payload: { modelId: "m" } }],
		["cancel_task", { type: "cancel_task", taskId: "t1" }],
		["resume_task", { type: "resume_task", taskId: "t1" }],
		["start_task", { type: "start_task", payload: { text: "go" } }],
		["switch_mode", { type: "switch_mode", payload: { mode: "code" } }],
		["end_remote_session", { type: "end_remote_session" }],
	] as const)("does nothing for %s when the session ends just before it runs", async (_name, partial) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({
			hasPendingAsk: () => partial.type !== "message",
			pendingAskTs: () => 42,
			hasRunningCommand: () => true,
		})
		const host = makeHost({ isLifecycleCurrent: currentFor(1), getCurrentTask: () => task })

		await executeRemoteCommand({
			command: { commandId: `late-${partial.type}`, ...partial } as Parameters<
				typeof executeRemoteCommand
			>[0]["command"],
			epoch: 1,
			client: { ackCommand },
			host,
		})

		expect(ackCommand).not.toHaveBeenCalled()
		for (const action of [task.submitMessage, task.approveAsk, task.denyAsk, task.handleTerminalOperation]) {
			expect(action).not.toHaveBeenCalled()
		}
		for (const action of [
			host.switchModel,
			host.cancelCurrentTask,
			host.resumeTask,
			host.startNewTask,
			host.handleModeSwitch,
			host.endRemoteSession,
		]) {
			expect(action).not.toHaveBeenCalled()
		}
	})

	it("sends the message but skips its mode switch when the session ends in between", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()
		const host = makeHost({ isLifecycleCurrent: currentFor(2), getCurrentTask: () => task })

		await executeRemoteCommand({
			command: { commandId: "mm", type: "message", taskId: "t1", payload: { text: "hi", mode: "code" } },
			epoch: 1,
			client: { ackCommand },
			host,
		})

		expect(task.submitMessage).toHaveBeenCalledWith("hi")
		expect(host.handleModeSwitch).not.toHaveBeenCalled()
		expect(ackCommand).not.toHaveBeenCalled()
	})

	it("sends no failure ack once the session has ended", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "ne", type: "switch_mode", payload: { mode: "code" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ isLifecycleCurrent: currentFor(1), isEligible: () => false }),
		})

		expect(ackCommand).not.toHaveBeenCalled()
	})

	it.each([
		[
			"a terminal operation without an operation",
			{ type: "terminal_operation", taskId: "t1", payload: {} },
			"missing_terminal_operation",
		],
		[
			"a terminal operation on a task that is not shared",
			{ type: "terminal_operation", taskId: "t1", payload: { terminalOperation: "abort" } },
			"task_not_consented",
		],
		["cancelling a task that is not shared", { type: "cancel_task", taskId: "t1" }, "task_not_consented"],
		[
			"approving on a task that is not shared",
			{ type: "approve_ask", taskId: "t1", payload: { askTs: 1 } },
			"task_not_consented",
		],
	] as const)("refuses %s", async (_name, partial, errorCode) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasRunningCommand: () => true })

		await executeRemoteCommand({
			command: { commandId: "r", ...partial } as Parameters<typeof executeRemoteCommand>[0]["command"],
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ isTaskConsented: () => errorCode !== "task_not_consented", getCurrentTask: () => task }),
		})

		expect(task.handleTerminalOperation).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "r", status: "failed", errorCode })
	})

	it("refuses a command type it does not know", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "u", type: "teleport" } as unknown as Parameters<
				typeof executeRemoteCommand
			>[0]["command"],
			epoch: 1,
			client: { ackCommand },
			host: makeHost(),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "u",
			status: "failed",
			errorCode: "unknown_command",
			message: "teleport",
		})
	})

	it("reports failures that are not Error objects", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

		await executeRemoteCommand({
			command: { commandId: "s1", type: "switch_model", payload: { modelId: "m" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ switchModel: vi.fn().mockRejectedValue("no profile") }),
		})
		await executeRemoteCommand({
			command: { commandId: "s2", type: "message", taskId: "t1", payload: { text: "hi", mode: "code" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask(),
				handleModeSwitch: vi.fn().mockRejectedValue("no such mode"),
			}),
		})

		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "s1",
			status: "failed",
			errorCode: "execution_failed",
			message: "no profile",
		})
		expect(ackCommand).toHaveBeenCalledWith({
			commandId: "s2",
			status: "failed",
			errorCode: "mode_switch_failed",
			message: "no such mode",
		})
	})
})
