import { describe, expect, it, vi } from "vitest"

import { clineAsks } from "@roo-code/types"

import { executeRemoteCommand as executeWithHandledCommands, OpenedTaskFailedError } from "../executeRemoteCommand.js"
import { RemoteCommandQueue } from "../remoteCommandQueue.js"
import type {
	ZooRemoteCommandHost,
	ZooRemoteCommandHostTask,
	ZooRemoteHandledCommands,
} from "../executeRemoteCommand.js"
import type { ZooRemoteCommand } from "../types.js"

type ExecuteOptions = Parameters<typeof executeWithHandledCommands>[0]

/** Runs one delivery. Tests of redelivery pass the map that the deliveries share. */
function executeRemoteCommand(options: Omit<ExecuteOptions, "handledCommands"> & Partial<ExecuteOptions>) {
	return executeWithHandledCommands({ handledCommands: new Map(), ...options })
}

function liveTask(overrides: Partial<ZooRemoteCommandHostTask> = {}): ZooRemoteCommandHostTask {
	return {
		taskId: "t1",
		instanceId: "i1",
		hasPendingAsk: () => false,
		pendingAskTs: () => undefined,
		pendingAskType: () => "tool",
		runningCommandTs: () => undefined,
		assertMayContinue: vi.fn(),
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
		startNewTask: vi.fn().mockResolvedValue("new-task"),
		endRemoteSession: vi.fn().mockResolvedValue(undefined),
		...overrides,
	}
}

describe("executeRemoteCommand", () => {
	it.each([
		["message", "refused", { text: "go on", askTs: 7 }],
		["answer_followup", "refused", { text: "yes", askTs: 7 }],
		["approve_ask", "refused", { askTs: 7 }],
		["deny_ask", "refused", { askTs: 7 }],
		["terminal_operation", "done", { terminalOperation: "abort", askTs: 7 }],
		["terminal_operation", "refused", { terminalOperation: "continue", askTs: 7 }],
		["cancel_task", "done", undefined],
	] as const)("%s on a task that may not continue is %s", async (type, outcome, payload) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({
			hasPendingAsk: () => true,
			pendingAskTs: () => 7,
			runningCommandTs: () => 7,
			assertMayContinue: () => {
				throw new Error("blocked by your organization")
			},
		})
		await executeRemoteCommand({
			command: { commandId: "p1", type, taskId: "t1", payload },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})
		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(task.approveAsk).not.toHaveBeenCalled()
		expect(task.denyAsk).not.toHaveBeenCalled()
		expect(task.handleTerminalOperation).toHaveBeenCalledTimes(
			outcome === "done" && type === "terminal_operation" ? 1 : 0,
		)
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith(
			outcome === "done"
				? { commandId: "p1", status: "acked" }
				: {
						commandId: "p1",
						status: "failed",
						errorCode: "execution_failed",
						message: "blocked by your organization",
					},
		)
	})

	it("aborts a running command", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ runningCommandTs: () => 7 })

		await executeRemoteCommand({
			command: {
				commandId: "k1",
				type: "terminal_operation",
				taskId: "t1",
				payload: { terminalOperation: "abort", askTs: 7 },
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
		const task = liveTask({ runningCommandTs: () => undefined })

		await executeRemoteCommand({
			command: {
				commandId: "k2",
				type: "terminal_operation",
				taskId: "t1",
				payload: { terminalOperation: "abort", askTs: 7 },
			},
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.handleTerminalOperation).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "k2", status: "failed", errorCode: "no_running_command" })
	})

	it.each([
		["a command that started since", 8, "ask_mismatch"],
		["no command", undefined, "missing_ask_id"],
	])("does not abort the running command when the dashboard named %s", async (_name, askTs, errorCode) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ runningCommandTs: () => 7 })

		await executeRemoteCommand({
			command: {
				commandId: "k3",
				type: "terminal_operation",
				taskId: "t1",
				payload: { terminalOperation: "abort", askTs },
			},
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
		})

		expect(task.handleTerminalOperation).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({ commandId: "k3", status: "failed", errorCode })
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

		expect(switchModel).toHaveBeenCalledWith("zai/glm-5.3-flash", undefined, expect.any(Function))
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
		expect(host.handleModeSwitch).toHaveBeenCalledWith("code", "t1", expect.any(Function))
		expect(ackCommand).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c7", status: "acked" })
		// Entry, before the mode switch, before the send, and before the ack.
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

	it("never ends the next session when the host fails after it ended this one", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		let session = 1
		const endRemoteSession = vi.fn(async () => {
			session++
			throw new Error("cleanup failed")
		})
		const delivery = {
			command: { commandId: "c1", type: "end_remote_session" as const },
			client: { ackCommand },
			host: makeHost({ endRemoteSession, isLifecycleCurrent: (epoch) => epoch === session }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand({ ...delivery, epoch: 1 })
		await executeRemoteCommand({ ...delivery, epoch: 2 })

		expect(endRemoteSession).toHaveBeenCalledTimes(1)
		expect(ackCommand.mock.calls).toEqual(Array(2).fill([{ commandId: "c1", status: "acked" }]))
	})

	it("tries again to end a session that the host could not end", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		const endRemoteSession = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue(undefined)
		const delivery = {
			command: { commandId: "c1", type: "end_remote_session" as const },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ endRemoteSession }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand(delivery)
		await executeRemoteCommand(delivery)

		expect(ackCommand.mock.calls).toEqual([
			[{ commandId: "c1", status: "failed", errorCode: "execution_failed", message: "busy" }],
			[{ commandId: "c1", status: "acked" }],
		])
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

		expect(resumeTask).toHaveBeenCalledWith("t9", expect.any(Function))
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "acked" })
	})

	it("starts a new task", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const startNewTask = vi.fn().mockResolvedValue("new-task")

		await executeRemoteCommand({
			command: { commandId: "c1", type: "start_task", payload: { text: "go" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
		})

		expect(startNewTask).toHaveBeenCalledWith("go", expect.any(Function))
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

		expect(handleModeSwitch).toHaveBeenCalledWith("architect", undefined, expect.any(Function))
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
			return "new-task"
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

	it.each(clineAsks)("denies a %s prompt only if a denial keeps the agent from going on", async (ask) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42, pendingAskType: () => ask })
		const run = (type: "approve_ask" | "deny_ask") =>
			executeRemoteCommand({
				command: { commandId: type, type, taskId: "t1", payload: { askTs: 42 } },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({ getCurrentTask: () => task }),
			})
		const goesOn = [
			"followup",
			"command_output",
			"completion_result",
			"resume_task",
			"resume_completed_task",
			"mistake_limit_reached",
			"api_req_failed",
			"auto_approval_max_req_reached",
		].includes(ask)

		await run("deny_ask")
		expect(task.denyAsk).toHaveBeenCalledTimes(goesOn ? 0 : 1)
		expect(ackCommand).toHaveBeenLastCalledWith(
			goesOn
				? { commandId: "deny_ask", status: "failed", errorCode: "ask_not_deniable" }
				: { commandId: "deny_ask", status: "acked" },
		)
		await run("approve_ask")
		expect(task.approveAsk).toHaveBeenCalledTimes(1)
	})

	it.each([
		{ type: "switch_mode" as const, payload: { mode: "code" }, value: "code" },
		{ type: "switch_model" as const, payload: { modelId: "m1" }, value: "m1" },
	])("tells the host which task $type is for", async ({ value, ...command }) => {
		const host = makeHost({ getCurrentTask: () => liveTask() })
		await executeRemoteCommand({
			command: { commandId: "c", ...command },
			epoch: 1,
			client: { ackCommand: vi.fn().mockResolvedValue({ ok: true, status: 200 }) },
			host,
		})
		const change = command.type === "switch_mode" ? host.handleModeSwitch : host.switchModel
		expect(change).toHaveBeenCalledExactlyOnceWith(value, "t1", expect.any(Function))
	})

	it.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("does not apply $type to a task that was reopened while the host prepared it", async (command) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const applied = vi.fn()
		let instanceId = "i1"
		const change = async (_value: string, _openTaskId: string | undefined, beforeApply: () => void) => {
			instanceId = "reopened"
			beforeApply()
			applied()
		}
		await executeRemoteCommand({
			command: { commandId: "c", ...command },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				getCurrentTask: () => liveTask({ instanceId }),
				handleModeSwitch: change,
				switchModel: change,
			}),
		})
		expect(applied).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ commandId: "c", status: "failed", errorCode: "task_mismatch" }),
		)
	})

	it.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t2" },
	])("reports a $type that replaced the task before the session ended as done", async (command) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const handledCommands: ZooRemoteHandledCommands = new Map()
		let currentEpoch = 1
		const replaced = vi.fn()
		const replace = async (_target: string, beforeReplace: () => void) => {
			beforeReplace()
			replaced()
			currentEpoch = 2
		}
		const host = makeHost({
			isLifecycleCurrent: (epoch) => epoch === currentEpoch,
			startNewTask: (text, beforeReplace) => replace(text, beforeReplace).then(() => "t2"),
			resumeTask: replace,
		})
		const delivery = { command: { commandId: "c", ...command }, client: { ackCommand }, host, handledCommands }

		await executeRemoteCommand({ ...delivery, epoch: 1 })
		expect(ackCommand).not.toHaveBeenCalled()

		await executeRemoteCommand({ ...delivery, epoch: 2 })
		expect(replaced).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({ commandId: "c", status: "acked" })
	})

	it("does not start a task twice when the session restarts before the first start was acked", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const handledCommands: ZooRemoteHandledCommands = new Map()
		let currentEpoch = 1
		const startNewTask = vi.fn(async () => {
			currentEpoch = 2
			return "new-task"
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
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "shared" },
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
			return [host.handleModeSwitch, host.switchModel, host.startNewTask, host.resumeTask].reduce(
				(calls, action) => calls + vi.mocked(action).mock.calls.length,
				0,
			)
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

	it.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "shared" },
	])("stops $type when a task the user did not share opens before the current one closes", async (command) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		let open = "shared"
		const closeOpenTask = vi.fn()
		const replace = async (_target: string, beforeReplace: () => void) => {
			open = "private"
			beforeReplace()
			closeOpenTask()
			return "new"
		}

		await executeRemoteCommand({
			command: { commandId: "c", ...command },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				isTaskConsented: (taskId) => taskId === "shared",
				getCurrentTask: () => liveTask({ taskId: open }),
				startNewTask: replace,
				resumeTask: async (...args) => void (await replace(...args)),
			}),
		})

		expect(closeOpenTask).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({
			commandId: "c",
			status: "failed",
			errorCode: "task_not_consented",
			message: "A task that is not shared is open",
		})
	})

	it.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t2" },
	])("lets $type close only the task that was open when it arrived", async (command) => {
		const run = async (openAtStart: string | undefined, openLater: string | undefined) => {
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			let open = openAtStart
			const replace = async (_target: string, beforeReplace: () => void) => {
				open = openLater
				beforeReplace()
				// Once the change began, the host itself puts another task in place.
				open = "new"
				beforeReplace()
				return open
			}
			await executeRemoteCommand({
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({
					getCurrentTask: () => (open ? liveTask({ taskId: open }) : undefined),
					startNewTask: replace,
					resumeTask: async (...args) => void (await replace(...args)),
				}),
			})
			expect(ackCommand).toHaveBeenCalledOnce()
			const ack = ackCommand.mock.calls[0]?.[0]
			return [open, ack.errorCode ?? ack.status, ack.message]
		}

		const refused = ["opened-by-user", "task_mismatch", "Another task was opened"]
		expect(await run("t1", "t1")).toEqual(["new", "acked", undefined])
		expect(await run("t1", undefined)).toEqual(["new", "acked", undefined])
		expect(await run("t1", "opened-by-user")).toEqual(refused)
		expect(await run(undefined, "opened-by-user")).toEqual(refused)
	})

	it.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t3" },
	])("keeps refusing $type for a task opened since it arrived when it is delivered again", async (command) => {
		const queue = new RemoteCommandQueue(vi.fn())
		const opened = liveTask({ taskId: "t2", instanceId: "i2" })
		const reached = vi.fn()
		const act = async (beforeIt: () => void) => {
			beforeIt()
			reached()
		}
		const change = (_value: string, _openTaskId: string | undefined, beforeIt: () => void) => act(beforeIt)
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		const shared = {
			command: { commandId: "c", ...command },
			epoch: 1,
			client: { ackCommand },
			handledCommands: new Map() as ZooRemoteHandledCommands,
			host: makeHost({
				getCurrentTask: () => opened,
				handleModeSwitch: change,
				switchModel: change,
				startNewTask: async (_text, beforeReplace) => {
					await act(beforeReplace)
					return "new"
				},
				resumeTask: (_taskId, beforeReplace) => act(beforeReplace),
			}),
		}

		await executeRemoteCommand({ ...shared, arrival: queue.arrive(liveTask()) })
		await executeRemoteCommand({ ...shared, arrival: queue.arrive(opened) })

		expect(reached).not.toHaveBeenCalled()
		const refused = expect.objectContaining({ status: "failed", errorCode: "task_mismatch" })
		expect(ackCommand.mock.calls).toEqual([[refused], [refused]])
	})

	describe.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t3" },
	])("$type that is delivered again after its preparation failed", (command) => {
		const a = { taskId: "a", instanceId: "a1" }
		const b = { taskId: "b", instanceId: "b1" }

		it.each([
			{ name: "closes the same task", first: a, second: a, replaced: ["a1"] },
			{ name: "closes a reopened copy of it", first: a, second: { ...a, instanceId: "a2" }, replaced: ["a2"] },
			{ name: "goes on when that task was closed", first: a, second: undefined, replaced: [undefined] },
			{ name: "leaves a task opened since alone", first: a, second: b, replaced: [] },
			{ name: "goes on when still none is open", first: undefined, second: undefined, replaced: [undefined] },
			{ name: "leaves one opened since none was alone", first: undefined, second: b, replaced: [] },
			{
				name: "leaves a task that a later command of the batch opened alone",
				first: a,
				second: b,
				openedByBatch: "b",
				replaced: [],
			},
			{
				name: "closes the task that an earlier command was still opening at the first try",
				first: a,
				second: b,
				openedEarlier: "b",
				replaced: ["b1"],
			},
		])("$name", async ({ first, second, openedByBatch, openedEarlier, replaced }) => {
			const queue = new RemoteCommandQueue(vi.fn())
			queue.enqueue(
				{ commandId: "earlier", type: "message" },
				() => true,
				() => new Promise(() => {}),
			)
			const reportEarlier = openedEarlier ? queue.arrive(first).replacing() : undefined
			let open = first
			let failing = true
			const closed: Array<string | undefined> = []
			const replace = async (beforeReplace: () => void) => {
				if (failing) throw new Error("the settings cannot be read")
				beforeReplace()
				closed.push(open?.instanceId)
			}
			// Every result is lost on the way, so the server delivers the command again.
			const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
			const shared = {
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				handledCommands: new Map() as ZooRemoteHandledCommands,
				host: makeHost({
					getCurrentTask: () => (open ? liveTask(open) : undefined),
					startNewTask: async (_text, beforeReplace) => {
						await replace(beforeReplace)
						return "new"
					},
					resumeTask: (_taskId, beforeReplace) => replace(beforeReplace),
				}),
			}

			const arrival = queue.arrive(open)
			await executeRemoteCommand({ ...shared, arrival })
			if (openedByBatch) arrival.replacing()(openedByBatch)
			if (openedEarlier) reportEarlier?.(openedEarlier)
			open = second
			failing = false
			await executeRemoteCommand({ ...shared, arrival: queue.arrive(open) })

			expect(closed).toEqual(replaced)
			expect(ackCommand).toHaveBeenLastCalledWith(
				replaced.length > 0
					? { commandId: "c", status: "acked" }
					: expect.objectContaining({ status: "failed", errorCode: "task_mismatch" }),
			)
		})
	})

	it.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t2" },
	])("goes by the task that was open when the batch of $type arrived, not when its turn comes", async (command) => {
		const run = async (arrived: string | undefined, atItsTurn: string, openedAfterFirst?: string) => {
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			const arrival = new RemoteCommandQueue(vi.fn()).arrive(arrived ? liveTask({ taskId: arrived }) : undefined)
			const opened = command.type === "resume_task" ? command.taskId : "started"
			let open = atItsTurn
			let replaced = 0
			const replace = async (_target: string, beforeReplace: () => void) => {
				beforeReplace()
				replaced++
				open = openedAfterFirst ?? opened
				return opened
			}
			const host = makeHost({
				getCurrentTask: () => liveTask({ taskId: open }),
				startNewTask: replace,
				resumeTask: async (taskId, beforeReplace) => void (await replace(taskId, beforeReplace)),
			})
			for (const commandId of ["first", "second"]) {
				await executeRemoteCommand({
					command: { commandId, ...command },
					epoch: 1,
					client: { ackCommand },
					host,
					arrival,
				})
			}
			return [replaced, ...ackCommand.mock.calls.map(([ack]) => ack.errorCode ?? ack.status)]
		}

		// The second command of the batch may replace the task that the first one opened.
		expect(await run("t1", "t1")).toEqual([2, "acked", "acked"])
		// But not one that the user opened before the first command returned.
		expect(await run("t1", "t1", "opened-by-user")).toEqual([1, "acked", "task_mismatch"])
		expect(await run("t1", "opened-by-user")).toEqual([0, "task_mismatch", "task_mismatch"])
		expect(await run(undefined, "opened-by-user")).toEqual([0, "task_mismatch", "task_mismatch"])
	})

	it.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("applies $type only to the task that was open when it arrived, or the one it names", async (command) => {
		const run = async (
			arrived: string | undefined,
			open: string | undefined,
			named?: string,
			replacedBy?: string,
		) => {
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			const arrival = new RemoteCommandQueue(vi.fn()).arrive(arrived ? liveTask({ taskId: arrived }) : undefined)
			if (replacedBy) arrival.replacing()(replacedBy)
			const apply = vi.fn().mockResolvedValue(undefined)
			await executeRemoteCommand({
				command: { commandId: "c", ...command, taskId: named },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({
					getCurrentTask: () => (open ? liveTask({ taskId: open }) : undefined),
					handleModeSwitch: apply,
					switchModel: apply,
				}),
				arrival,
			})
			const ack = ackCommand.mock.calls[0]?.[0]
			return [apply.mock.calls.length, ack.errorCode ?? ack.status]
		}

		expect(await run("t1", "t1")).toEqual([1, "acked"])
		expect(await run(undefined, undefined)).toEqual([1, "acked"])
		expect(await run("t1", "opened-by-user")).toEqual([0, "task_mismatch"])
		expect(await run(undefined, "opened-by-user")).toEqual([0, "task_mismatch"])
		// An earlier command of the dashboard opened the task that is open now.
		expect(await run("t1", "started", undefined, "started")).toEqual([1, "acked"])
		expect(await run("t1", "t2", "t2")).toEqual([1, "acked"])
		expect(await run("t1", "t2", "t1")).toEqual([0, "task_mismatch"])
	})

	it.each([
		{ why: "the user stopped the task it had opened", type: "resume_task", opened: "t2", ran: true },
		{ why: "the user stopped the task it had opened", type: "start_task", opened: "t2", ran: true },
		{ why: "it failed before it opened one, and the user opened another", type: "resume_task", ran: false },
	] as const)("a start that waits behind a failed $type runs ($ran) when $why", async ({ type, ran, ...failure }) => {
		const openedTaskId = "opened" in failure ? failure.opened : undefined
		const queue = new RemoteCommandQueue(vi.fn())
		queue.enqueue(
			{ commandId: "running", type: "message" },
			() => true,
			() => new Promise(() => {}),
		)
		let open = liveTask({ taskId: "t1" })
		const fail = async (beforeReplace: () => void): Promise<never> => {
			beforeReplace()
			open = liveTask({ taskId: "t2", instanceId: "i2" })
			throw openedTaskId ? new OpenedTaskFailedError(openedTaskId) : new Error("the history cannot be read")
		}
		const started = vi.fn()
		const startNewTask = vi.fn(async (_text: string, beforeReplace: () => void) => {
			beforeReplace()
			started()
			return "t3"
		})
		if (type === "start_task") startNewTask.mockImplementationOnce((_text, beforeReplace) => fail(beforeReplace))
		const host = makeHost({
			getCurrentTask: () => open,
			resumeTask: (_taskId, beforeReplace) => fail(beforeReplace),
			startNewTask,
		})
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const [first, waits] = [queue.arrive(open), queue.arrive(open)]
		const shared = { epoch: 1, client: { ackCommand }, host }
		const payload = { text: "go" }

		await executeRemoteCommand({
			command: { commandId: "1", type, taskId: "t2", ...(type === "start_task" && { payload }) },
			arrival: first,
			...shared,
		})
		const second = { commandId: "2", type: "start_task", payload } as const
		await executeRemoteCommand({ command: second, arrival: waits, ...shared })

		expect(ackCommand.mock.calls.map(([ack]) => ack.errorCode ?? ack.status)).toEqual([
			"execution_failed",
			ran ? "acked" : "task_mismatch",
		])
		expect(started).toHaveBeenCalledTimes(ran ? 1 : 0)
	})

	it.each([
		{ error: new Error("the history cannot be read"), reported: undefined },
		{ error: new OpenedTaskFailedError("t2"), reported: "t2" },
	])("reports $reported as opened when a resume fails with: $error.message", async ({ error, reported }) => {
		const report = vi.fn()
		const arrival = { openTaskId: "t1", keep: () => ({ openTaskId: "t1" }), replacing: () => report }
		const resumeTask = async (_taskId: string, beforeReplace: () => void) => {
			beforeReplace()
			throw error
		}
		await executeRemoteCommand({
			command: { commandId: "r", type: "resume_task", taskId: "t2" },
			epoch: 1,
			client: { ackCommand: vi.fn().mockResolvedValue({ ok: true, status: 200 }) },
			host: makeHost({ getCurrentTask: () => liveTask({ taskId: "t1" }), resumeTask }),
			handledCommands: new Map(),
			arrival,
		})
		expect(report.mock.calls).toEqual([[reported]])
	})

	it.each([
		{ now: "the task the user went back to", back: "t1" },
		{ now: "the next task, when the user closed the resumed one", back: undefined },
	])("applies a switch to $now while a resume was still finishing", async ({ back }) => {
		const queue = new RemoteCommandQueue(vi.fn())
		queue.enqueue(
			{ commandId: "running", type: "message" },
			() => true,
			() => new Promise(() => {}),
		)
		let open: ZooRemoteCommandHostTask | undefined = liveTask({ taskId: "t1", instanceId: "t1-first" })
		const switched: Array<string | undefined> = []
		const later: Array<ReturnType<RemoteCommandQueue["arrive"]>> = []
		const host = makeHost({
			getCurrentTask: () => open,
			handleModeSwitch: async () => void switched.push(open?.taskId),
			resumeTask: async (taskId, beforeReplace) => {
				beforeReplace()
				open = liveTask({ taskId, instanceId: "t2-first" })
				queue.onTaskOpened(taskId)
				open = back ? liveTask({ taskId: back, instanceId: "again" }) : undefined
				later.push(queue.arrive(open))
			},
		})
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const deliver = (
			command: Parameters<typeof executeRemoteCommand>[0]["command"],
			arrival: ReturnType<RemoteCommandQueue["arrive"]>,
		) => executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, arrival })

		await deliver({ commandId: "r", type: "resume_task", taskId: "t2" }, queue.arrive(open))
		await deliver({ commandId: "m", type: "switch_mode", payload: { mode: "ask" } }, later[0]!)

		expect(ackCommand.mock.calls.map(([ack]) => ack.errorCode ?? ack.status)).toEqual(["acked", "acked"])
		expect(switched).toEqual([back])
	})

	describe.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("$type that waits before it applies", (command) => {
		const run = async (
			change: (state: { current: boolean; open: string | undefined; shared: string[] }) => void,
			open = "t1",
		) => {
			const state: { current: boolean; open: string | undefined; shared: string[] } = {
				current: true,
				open,
				shared: ["t1", "t2"],
			}
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			const write = vi.fn()
			const apply = async (_value: string, _openTaskId: string | undefined, beforeApply: () => void) => {
				change(state)
				beforeApply()
				write()
			}
			await executeRemoteCommand({
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({
					isLifecycleCurrent: () => state.current,
					isTaskConsented: (taskId) => state.shared.includes(taskId),
					getCurrentTask: () => (state.open ? liveTask({ taskId: state.open }) : undefined),
					handleModeSwitch: apply,
					switchModel: apply,
				}),
			})
			return { writes: write.mock.calls.length, results: ackCommand.mock.calls.map(([ack]) => ack.errorCode) }
		}

		it("applies when nothing changed, with or without an open task", async () => {
			expect(await run(() => {})).toEqual({ writes: 1, results: [undefined] })
			expect(await run(() => {}, "")).toEqual({
				writes: 1,
				results: [undefined],
			})
		})

		it.each([
			["the session ended", (state: { current: boolean }) => (state.current = false), []],
			["another shared task opened", (state: { open?: string }) => (state.open = "t2"), ["task_mismatch"]],
			["the open task was closed", (state: { open?: string }) => (state.open = undefined), ["task_mismatch"]],
			[
				"the task stopped being shared",
				(state: { shared: string[] }) => (state.shared = []),
				["task_not_consented"],
			],
		])("changes nothing when %s", async (_name, change, results) => {
			expect(await run(change)).toEqual({ writes: 0, results })
		})
	})

	describe.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("$type that is delivered again while another shared task is open", (command) => {
		const failed = expect.objectContaining({ commandId: "c", status: "failed", errorCode: "execution_failed" })

		it.each([
			["failed after its first write", true, false, [[failed], [failed]]],
			["failed after its first write and after the session ended", true, true, [[failed]]],
			["landed after the session ended", false, true, [[{ commandId: "c", status: "acked" }]]],
		])("repeats the first result when that one %s", async (_name, fails, ends, acks) => {
			let open = "t1"
			let sessionOn = true
			const written: string[] = []
			const apply = async (_value: string, _openTaskId: string | undefined, beforeApply: () => void) => {
				beforeApply()
				written.push(open)
				if (ends) sessionOn = false
				if (fails) throw new Error("profile write failed")
			}
			const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
			const delivery = {
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				handledCommands: new Map() as ZooRemoteHandledCommands,
				host: makeHost({
					isLifecycleCurrent: () => sessionOn,
					getCurrentTask: () => liveTask({ taskId: open }),
					handleModeSwitch: apply,
					switchModel: apply,
				}),
			}

			await executeRemoteCommand(delivery)
			open = "t2"
			sessionOn = true
			await executeRemoteCommand(delivery)

			expect(written).toEqual(["t1"])
			expect(ackCommand.mock.calls).toEqual(acks)
		})
	})

	describe.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("$type that is delivered again after a first try that changed nothing", (command) => {
		type Open = { taskId: string; instanceId: string } | undefined
		const original: Open = { taskId: "t1", instanceId: "i1" }
		const reopened: Open = { taskId: "t1", instanceId: "i2" }
		const other: Open = { taskId: "t2", instanceId: "i3" }
		const unshared: Open = { taskId: "private", instanceId: "i4" }

		it.each([
			{ name: "applies to the same task", first: original, second: original, written: ["i1"] },
			{ name: "applies when still no task is open", first: undefined, second: undefined, written: [undefined] },
			{ name: "refuses the reopened task", first: original, second: reopened, written: [] },
			{ name: "refuses another shared task", first: original, second: other, written: [] },
			{ name: "refuses a task opened since", first: undefined, second: other, written: [] },
			{ name: "refuses when the task was closed", first: original, second: undefined, written: [] },
			{
				name: "refuses the reopened task that the first try met before it applied",
				first: original,
				during: reopened,
				second: reopened,
				written: [],
			},
			{
				name: "refuses a shared task after a first try for a private one",
				first: unshared,
				second: other,
				written: [],
			},
		])("$name", async ({ first, during, second, written }) => {
			let open: Open = first
			let tries = 0
			const writes: Array<string | undefined> = []
			const apply = async (_value: string, _openTaskId: string | undefined, beforeApply: () => void) => {
				tries++
				if (tries === 1 && first !== unshared) {
					if (!during) throw new Error("settings read failed")
					open = during
				}
				beforeApply()
				writes.push(open?.instanceId)
			}
			// Every result is lost on the way, so the server delivers the command again.
			const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
			const delivery = {
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				handledCommands: new Map() as ZooRemoteHandledCommands,
				host: makeHost({
					isTaskConsented: (taskId) => taskId !== "private",
					getCurrentTask: () => (open ? liveTask(open) : undefined),
					handleModeSwitch: apply,
					switchModel: apply,
				}),
			}

			await executeRemoteCommand(delivery)
			expect(writes).toEqual([])
			open = second
			await executeRemoteCommand(delivery)

			expect(writes).toEqual(written)
			expect(ackCommand).toHaveBeenLastCalledWith(
				written.length > 0
					? { commandId: "c", status: "acked" }
					: expect.objectContaining({ status: "failed", errorCode: "task_mismatch" }),
			)
		})
	})

	it.each([
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "switch_model" as const, payload: { modelId: "m1" } },
	])("refuses $type that names a task other than the open one", async (command) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const host = makeHost({ getCurrentTask: () => liveTask() })
		const run = (taskId: string) =>
			executeRemoteCommand({
				command: { commandId: taskId, taskId, ...command },
				epoch: 1,
				client: { ackCommand },
				host,
			})

		await run("t2")
		expect(host.handleModeSwitch).not.toHaveBeenCalled()
		expect(host.switchModel).not.toHaveBeenCalled()
		await run("t1")
		expect(ackCommand.mock.calls).toEqual([
			[{ commandId: "t2", status: "failed", errorCode: "task_mismatch" }],
			[{ commandId: "t1", status: "acked" }],
		])
	})

	it.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t2" },
	])("leaves the open task alone when the session ends while $type is being prepared", async (command) => {
		for (const ended of ["lifecycle", "eligibility"]) {
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			let running = true
			const closeOpenTask = vi.fn()
			const replace = async (_target: string, beforeReplace: () => void) => {
				running = false
				beforeReplace()
				closeOpenTask()
				return "new"
			}
			await executeRemoteCommand({
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({
					isLifecycleCurrent: () => ended !== "lifecycle" || running,
					isEligible: () => ended !== "eligibility" || running,
					getCurrentTask: () => liveTask(),
					startNewTask: replace,
					resumeTask: async (...args) => void (await replace(...args)),
				}),
			})

			expect(closeOpenTask).not.toHaveBeenCalled()
			// Nothing is sent for a session that is over.
			expect(ackCommand.mock.calls.map(([ack]) => ack.errorCode)).toEqual(
				ended === "lifecycle" ? [] : ["not_eligible"],
			)
		}
	})

	it("does not resume a task that stops being shared while the resume is being prepared", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const shared = new Set(["t1", "t2"])
		const closeOpenTask = vi.fn()

		await executeRemoteCommand({
			command: { commandId: "c", type: "resume_task", taskId: "t2" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				isTaskConsented: (taskId) => shared.has(taskId),
				getCurrentTask: () => liveTask(),
				resumeTask: async (_taskId, beforeReplace) => {
					shared.delete("t2")
					beforeReplace()
					closeOpenTask()
				},
			}),
		})

		expect(closeOpenTask).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({
			commandId: "c",
			status: "failed",
			errorCode: "task_not_consented",
			message: "The task to resume is no longer shared",
		})
	})

	it.each([
		{ type: "start_task" as const, payload: { text: "go" } },
		{ type: "resume_task" as const, taskId: "t1" },
	])("never repeats $type once it began to close the open task, even if it then failed", async (command) => {
		const handledCommands: ZooRemoteHandledCommands = new Map()
		const replace = vi.fn(async (_target: string, beforeReplace: () => void) => {
			beforeReplace()
			throw new Error("boom")
		})
		const failed = { commandId: "c", status: "failed", errorCode: "execution_failed", message: "boom" }
		// The first result is lost on the way, so the server delivers the command again.
		const ackCommand = vi
			.fn()
			.mockResolvedValueOnce({ ok: false, status: 503 })
			.mockResolvedValue({ ok: true, status: 200 })
		const deliver = () =>
			executeRemoteCommand({
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({ startNewTask: replace, resumeTask: replace }),
				handledCommands,
			})

		await deliver()
		await deliver()

		expect(replace).toHaveBeenCalledTimes(1)
		expect(ackCommand.mock.calls).toEqual([[failed], [failed]])
	})

	it("reports a message as done on redelivery when the session ended before the ack", async () => {
		let sessionOn = true
		const submitMessage = vi.fn(async () => {
			sessionOn = false
		})
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const delivery = {
			command: { commandId: "c", type: "message" as const, taskId: "t1", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({
				isLifecycleCurrent: () => sessionOn,
				getCurrentTask: () => liveTask({ submitMessage }),
			}),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand(delivery)
		expect(ackCommand).not.toHaveBeenCalled()
		sessionOn = true
		await executeRemoteCommand(delivery)

		expect(submitMessage).toHaveBeenCalledOnce()
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({ commandId: "c", status: "acked" })
	})

	it("sends a message again on redelivery when the task did not accept it", async () => {
		const submitMessage = vi.fn().mockRejectedValueOnce(new Error("not accepted")).mockResolvedValue(undefined)
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		const delivery = {
			command: { commandId: "c", type: "message" as const, taskId: "t1", payload: { text: "hi" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => liveTask({ submitMessage }) }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand(delivery)
		await executeRemoteCommand(delivery)

		expect(submitMessage).toHaveBeenCalledTimes(2)
		expect(ackCommand.mock.calls).toEqual([
			[{ commandId: "c", status: "failed", errorCode: "execution_failed", message: "not accepted" }],
			[{ commandId: "c", status: "acked" }],
		])
	})

	describe.each([{ type: "message" as const }, { type: "answer_followup" as const }])(
		"$type with a mode",
		({ type }) => {
			const initial = { taskId: "t1", instanceId: "i1", askTs: 42, shared: true, eligible: true, sessionOn: true }

			/** Every result is lost on the way, so each delivery after the first is a redelivery. */
			function setup() {
				const state: Omit<typeof initial, "askTs"> & { askTs: number | undefined } = { ...initial }
				const log: string[] = []
				const task = () =>
					liveTask({
						taskId: state.taskId,
						instanceId: state.instanceId,
						hasPendingAsk: () => state.askTs !== undefined,
						pendingAskTs: () => state.askTs,
						submitMessage: async (text) => {
							log.push(`${state.instanceId} got ${text}`)
						},
					})
				const switchMode = vi.fn(async (mode: string, _open: string | undefined, beforeApply: () => void) => {
					beforeApply()
					log.push(`${state.instanceId} in ${mode}`)
				})
				const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
				const handledCommands: ZooRemoteHandledCommands = new Map()
				const host = makeHost({
					isLifecycleCurrent: () => state.sessionOn,
					isEligible: () => state.eligible,
					isTaskConsented: () => state.shared,
					getCurrentTask: task,
					handleModeSwitch: switchMode,
				})
				const payload = { text: "hi", mode: "code", askTs: 42 }
				const deliver = () =>
					executeRemoteCommand({
						command: { commandId: "c", type, taskId: "t1", payload },
						epoch: 1,
						client: { ackCommand },
						host,
						handledCommands,
					})
				return {
					state,
					log,
					host,
					switchMode,
					deliver,
					results: () => ackCommand.mock.calls.map(([ack]) => ack),
				}
			}

			it("refuses an empty mode and sends nothing", async () => {
				const { log, host } = setup()
				const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })

				await executeRemoteCommand({
					command: { commandId: "c", type, taskId: "t1", payload: { text: "hi", mode: "", askTs: 42 } },
					epoch: 1,
					client: { ackCommand },
					host,
				})

				expect(log).toEqual([])
				expect(ackCommand.mock.calls).toEqual([
					[{ commandId: "c", status: "failed", errorCode: "missing_mode" }],
				])
			})

			it("sends the text only once the mode is on", async () => {
				const { log, host, switchMode, deliver, results } = setup()
				let finish!: () => void
				switchMode.mockImplementation(async (_mode, _open, beforeApply) => {
					beforeApply()
					await new Promise<void>((resolve) => (finish = resolve))
					log.push("i1 in code")
				})

				const delivery = deliver()
				await new Promise((resolve) => setTimeout(resolve))
				expect(host.handleModeSwitch).toHaveBeenCalledWith("code", "t1", expect.any(Function))
				expect(log).toEqual([])
				finish()
				await delivery
				await deliver()

				expect(log).toEqual(["i1 in code", "i1 got hi"])
				expect(results()).toEqual(Array(2).fill({ commandId: "c", status: "acked" }))
			})

			it.each([
				{ when: "the ask closed", change: { askTs: undefined }, errorCode: "no_pending_ask" },
				{ when: "another ask opened", change: { askTs: 43 }, errorCode: "ask_mismatch" },
				{ when: "the task was reopened", change: { instanceId: "i2" }, errorCode: "task_mismatch" },
				{
					when: "another task opened",
					change: { taskId: "t2", instanceId: "i3" },
					errorCode: "task_mismatch",
				},
				{ when: "the task stopped being shared", change: { shared: false }, errorCode: "task_not_consented" },
				{ when: "the account lost access", change: { eligible: false }, errorCode: "not_eligible" },
			])("keeps the text back when $when during the switch", async ({ change, errorCode }) => {
				const { state, log, switchMode, deliver, results } = setup()
				switchMode.mockImplementation(async (mode, _open, beforeApply) => {
					beforeApply()
					log.push(`${state.instanceId} in ${mode}`)
					Object.assign(state, change)
				})

				await deliver()
				Object.assign(state, initial)
				await deliver()

				expect(log).toEqual(["i1 in code"])
				const failed = expect.objectContaining({ commandId: "c", status: "failed", errorCode })
				expect(results()).toEqual([failed, failed])
			})

			it("sends each of two queued messages in its own mode", async () => {
				const { log, host, switchMode } = setup()
				switchMode.mockImplementation(async (mode, _open, beforeApply) => {
					beforeApply()
					log.push(`i1 in ${mode}`)
					await new Promise((resolve) => setTimeout(resolve))
				})
				const queue = new RemoteCommandQueue(vi.fn())
				const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
				const handledCommands: ZooRemoteHandledCommands = new Map()

				for (const mode of ["code", "architect"]) {
					const command = {
						commandId: mode,
						type,
						taskId: "t1",
						payload: { text: `text for ${mode}`, mode, askTs: 42 },
					}
					queue.enqueue(
						command,
						() => true,
						() =>
							executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands }),
					)
				}
				await vi.waitFor(() => expect(ackCommand).toHaveBeenCalledTimes(2))

				expect(log).toEqual([
					"i1 in code",
					"i1 got text for code",
					"i1 in architect",
					"i1 got text for architect",
				])
			})

			it("checks the ask right before it sends, so that of two answers only the first gets through", async () => {
				const { state, log, host } = setup()
				const receiver = host.getCurrentTask
				host.getCurrentTask = () => ({
					...receiver()!,
					submitMessage: async (text) => {
						log.push(text)
						state.askTs = 43
					},
				})
				const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
				const handledCommands: ZooRemoteHandledCommands = new Map()

				await Promise.all(
					["first", "second"].map((text) =>
						executeRemoteCommand({
							command: {
								commandId: text,
								type,
								taskId: "t1",
								payload: { text, mode: "code", askTs: 42 },
							},
							epoch: 1,
							client: { ackCommand },
							host,
							handledCommands,
						}),
					),
				)

				expect(log).toEqual(["i1 in code", "i1 in code", "first"])
				expect(ackCommand.mock.calls.map(([ack]) => ack)).toEqual(
					expect.arrayContaining([
						{ commandId: "first", status: "acked" },
						expect.objectContaining({ commandId: "second", status: "failed", errorCode: "ask_mismatch" }),
					]),
				)
				expect(ackCommand).toHaveBeenCalledTimes(2)
			})

			it("keeps the failure of a text that the task did not take after the switch", async () => {
				const { log, host, deliver, results } = setup()
				const receiver = host.getCurrentTask
				const submitMessage = vi.fn().mockRejectedValue(new Error("not accepted"))
				host.getCurrentTask = () => ({ ...receiver()!, submitMessage })

				await deliver()
				await deliver()

				expect(log).toEqual(["i1 in code"])
				expect(submitMessage).toHaveBeenCalledTimes(1)
				expect(results()).toEqual(
					Array(2).fill({
						commandId: "c",
						status: "failed",
						errorCode: "execution_failed",
						message: "not accepted",
					}),
				)
			})

			it("keeps the text back when the session ended during the switch, also in the next one", async () => {
				const { state, log, switchMode, deliver, results } = setup()
				switchMode.mockImplementation(async (_mode, _open, beforeApply) => {
					beforeApply()
					state.sessionOn = false
				})

				await deliver()
				expect(results()).toEqual([])
				state.sessionOn = true
				await deliver()

				expect(switchMode).toHaveBeenCalledOnce()
				expect(log).toEqual([])
				expect(results()).toEqual([{ commandId: "c", status: "failed", errorCode: "execution_failed" }])
			})

			it.each([
				{ when: "before it changed anything", began: false, log: ["i1 in code", "i1 got hi"] },
				{ when: "after it began", began: true, log: [] },
			])("sends nothing when the switch fails $when", async ({ began, log: expected }) => {
				const { log, switchMode, deliver, results } = setup()
				switchMode.mockImplementationOnce(async (_mode, _open, beforeApply) => {
					if (began) beforeApply()
					throw new Error("bad mode")
				})

				await deliver()
				expect(log).toEqual([])
				await deliver()

				expect(log).toEqual(expected)
				const failed = {
					commandId: "c",
					status: "failed",
					errorCode: "mode_switch_failed",
					message: "bad mode",
				}
				expect(results()).toEqual([failed, began ? failed : { commandId: "c", status: "acked" }])
			})

			it("changes nothing in a copy of the task reopened while the switch waits for its turn", async () => {
				const { state, log, switchMode, deliver, results } = setup()
				switchMode.mockImplementationOnce(async (_mode, _open, beforeApply) => {
					state.instanceId = "i2"
					beforeApply()
				})

				await deliver()
				await deliver()

				expect(log).toEqual([])
				const failed = expect.objectContaining({ status: "failed", errorCode: "task_mismatch" })
				expect(results()).toEqual([failed, failed])
			})
		},
	)

	describe.each([
		{ type: "cancel_task" as const, taskId: "t1" },
		{ type: "message" as const, taskId: "t1", payload: { text: "hi" } },
		{ type: "switch_mode" as const, taskId: "t1", payload: { mode: "code" } },
	])("$type whose refusal is lost on the way", (command) => {
		it.each([
			{ when: "the task was not shared", change: { shared: false } },
			{ when: "the account had no access", change: { eligible: false } },
			{ when: "another task was open", change: { taskId: "t2" } },
		])("does not reach a copy of the task opened since, when $when", async ({ change }) => {
			const state = { shared: true, eligible: true, taskId: "t1", instanceId: "i1", ...change }
			const reached = vi.fn().mockResolvedValue(undefined)
			const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
			const delivery = {
				command: { commandId: "c", ...command },
				epoch: 1,
				client: { ackCommand },
				handledCommands: new Map() as ZooRemoteHandledCommands,
				host: makeHost({
					isEligible: () => state.eligible,
					isTaskConsented: () => state.shared,
					getCurrentTask: () =>
						liveTask({ taskId: state.taskId, instanceId: state.instanceId, submitMessage: reached }),
					cancelCurrentTask: reached,
					handleModeSwitch: reached,
				}),
			}

			await executeRemoteCommand(delivery)
			Object.assign(state, { shared: true, eligible: true, taskId: "t1", instanceId: "i2" })
			await executeRemoteCommand(delivery)

			expect(reached).not.toHaveBeenCalled()
			expect(ackCommand).toHaveBeenLastCalledWith(
				expect.objectContaining({ status: "failed", errorCode: "task_mismatch" }),
			)
		})
	})

	it("reports a start that failed after the session ended as failed when it is delivered again", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const handledCommands: ZooRemoteHandledCommands = new Map()
		let currentEpoch = 1
		const startNewTask = vi.fn(async (_text: string, beforeReplace: () => void) => {
			beforeReplace()
			currentEpoch = 2
			throw new Error("boom")
		})
		const host = makeHost({ isLifecycleCurrent: (epoch) => epoch === currentEpoch, startNewTask })
		const command = { commandId: "c", type: "start_task" as const, payload: { text: "go" } }

		await executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		expect(ackCommand).not.toHaveBeenCalled()
		await executeRemoteCommand({ command, epoch: 2, client: { ackCommand }, host, handledCommands })

		expect(startNewTask).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({
			commandId: "c",
			status: "failed",
			errorCode: "execution_failed",
		})
	})

	it.each([{ type: "message" as const }, { type: "answer_followup" as const }])(
		"delivers a $type that names the pending ask",
		async ({ type }) => {
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42 })

			await executeRemoteCommand({
				command: { commandId: "c", type, taskId: "t1", payload: { text: "yes", askTs: 42 } },
				epoch: 1,
				client: { ackCommand },
				host: makeHost({ getCurrentTask: () => task }),
			})

			expect(task.submitMessage).toHaveBeenCalledExactlyOnceWith("yes")
			expect(ackCommand).toHaveBeenCalledExactlyOnceWith({ commandId: "c", status: "acked" })
		},
	)

	it.each([{ type: "approve_ask" as const }, { type: "deny_ask" as const }])(
		"answers once when the result of a $type is lost and it is delivered again",
		async ({ type }) => {
			const ackCommand = vi
				.fn()
				.mockRejectedValueOnce(new Error("network"))
				.mockResolvedValue({ ok: true, status: 200 })
			const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42 })
			const handledCommands: ZooRemoteHandledCommands = new Map()
			const deliver = () =>
				executeRemoteCommand({
					command: { commandId: "c", type, taskId: "t1", payload: { askTs: 42 } },
					epoch: 1,
					client: { ackCommand },
					host: makeHost({ getCurrentTask: () => task }),
					handledCommands,
				})

			await deliver()
			await deliver()

			const answers = [task.approveAsk, task.denyAsk].map((answer) => vi.mocked(answer).mock.calls.length)
			expect(answers).toEqual(type === "approve_ask" ? [1, 0] : [0, 1])
			expect(ackCommand.mock.calls).toEqual([
				[{ commandId: "c", status: "acked" }],
				[{ commandId: "c", status: "acked" }],
			])
		},
	)

	it("lets a duplicate that waited try again when the first delivery fails", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		let failStart: (error: Error) => void = () => {}
		const startNewTask = vi
			.fn()
			.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => (failStart = reject)))
			.mockResolvedValue("new")
		const handledCommands: ZooRemoteHandledCommands = new Map()
		const host = makeHost({ startNewTask })
		const command = { commandId: "dup", type: "start_task" as const, payload: { text: "go" } }

		const first = executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		const second = executeRemoteCommand({ command, epoch: 1, client: { ackCommand }, host, handledCommands })
		await Promise.resolve()
		expect(startNewTask).toHaveBeenCalledTimes(1)
		failStart(new Error("boom"))
		await Promise.all([first, second])

		expect(startNewTask).toHaveBeenCalledTimes(2)
		expect(ackCommand.mock.calls).toEqual([
			[{ commandId: "dup", status: "failed", errorCode: "execution_failed", message: "boom" }],
			[{ commandId: "dup", status: "acked" }],
		])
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

	it.each([
		{ type: "start_task" as const, payload: { text: "go", mode: "code" } },
		{ type: "start_task" as const, payload: { text: "go", modelId: "m1" } },
		{ type: "resume_task" as const, taskId: "t1", payload: { text: "go on" } },
		{ type: "approve_ask" as const, taskId: "t1", payload: { askTs: 42, mode: "code" } },
		{ type: "message" as const, taskId: "t1", payload: { text: "hi", askTs: 42, modelId: "m1" } },
		{ type: "switch_model" as const, payload: { modelId: "m1", mode: "code" } },
	])("refuses $type with $payload, a part of which it would ignore", async (command) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask({ hasPendingAsk: () => true, pendingAskTs: () => 42, pendingAskType: () => "tool" })
		const host = makeHost({ getCurrentTask: () => task })
		await executeRemoteCommand({ command: { commandId: "c1", ...command }, epoch: 1, client: { ackCommand }, host })
		for (const action of [
			host.startNewTask,
			host.resumeTask,
			host.switchModel,
			task.approveAsk,
			task.submitMessage,
		]) {
			expect(action).not.toHaveBeenCalled()
		}
		expect(ackCommand).toHaveBeenCalledExactlyOnceWith({
			commandId: "c1",
			status: "failed",
			errorCode: "unsupported_field",
		})
	})

	it("stops a task whatever else the command carries, and ignores a field without a value", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const host = makeHost({ getCurrentTask: () => liveTask() })
		const run = (command: Omit<ZooRemoteCommand, "commandId">) =>
			executeRemoteCommand({
				command: { commandId: command.type, ...command },
				epoch: 1,
				client: { ackCommand },
				host,
			})
		await run({ type: "cancel_task", taskId: "t1", payload: { text: "stop", mode: "code" } })
		await run({ type: "start_task", payload: { text: "go", mode: undefined } })
		expect(host.cancelCurrentTask).toHaveBeenCalledTimes(1)
		expect(host.startNewTask).toHaveBeenCalledTimes(1)
		expect(ackCommand.mock.calls.map(([ack]) => ack.status)).toEqual(["acked", "acked"])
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

	it.each([
		["message that names a closed ask", { type: "message", payload: { text: "yes", askTs: 42 } }],
		["follow-up answer that names a closed ask", { type: "answer_followup", payload: { text: "yes", askTs: 42 } }],
		["follow-up answer that names no ask", { type: "answer_followup", payload: { text: "yes" } }],
	] as const)("refuses a %s instead of queuing it", async (_name, partial) => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const task = liveTask()

		await executeRemoteCommand({
			command: { commandId: "c1", taskId: "t1", ...partial },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => task }),
			handledCommands: new Map(),
		})

		expect(task.submitMessage).not.toHaveBeenCalled()
		expect(ackCommand).toHaveBeenCalledWith({ commandId: "c1", status: "failed", errorCode: "no_pending_ask" })
	})

	it("stops the task on a redelivery when the first try failed before it stopped anything", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		const stopped = vi.fn()
		const cancelCurrentTask = vi
			.fn(async (beforeStop: () => void) => {
				beforeStop()
				stopped()
			})
			.mockRejectedValueOnce(new Error("history read failed"))
		const delivery = {
			command: { commandId: "stop", type: "cancel_task" as const, taskId: "t1" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => liveTask(), cancelCurrentTask }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand(delivery)
		expect(stopped).not.toHaveBeenCalled()
		await executeRemoteCommand(delivery)

		expect(stopped).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenLastCalledWith({ commandId: "stop", status: "acked" })
	})

	it("does not stop the task the user reopened after a first try that stopped nothing", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		let instanceId = "first"
		const cancelCurrentTask = vi
			.fn(async (beforeStop: () => void) => beforeStop())
			.mockRejectedValueOnce(new Error("history read failed"))
		const delivery = {
			command: { commandId: "stop", type: "cancel_task" as const, taskId: "t1" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => liveTask({ instanceId }), cancelCurrentTask }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand(delivery)
		instanceId = "reopened"
		await executeRemoteCommand(delivery)
		await executeRemoteCommand(delivery)

		expect(cancelCurrentTask).toHaveBeenCalledTimes(1)
		expect(ackCommand).toHaveBeenLastCalledWith({
			commandId: "stop",
			status: "failed",
			errorCode: "task_mismatch",
			message: "Another task was open at the first try",
		})
	})

	it("stops the task once when several redeliveries waited for a first try that failed", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const cancelCurrentTask = vi
			.fn(async (beforeStop: () => void) => beforeStop())
			.mockRejectedValueOnce(new Error("history read failed"))
		const delivery = {
			command: { commandId: "stop", type: "cancel_task" as const, taskId: "t1" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => liveTask(), cancelCurrentTask }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await Promise.all([1, 2, 3].map(() => executeRemoteCommand(delivery)))

		expect(cancelCurrentTask).toHaveBeenCalledTimes(2)
		expect(ackCommand.mock.calls.map(([ack]) => ack.status)).toEqual(["failed", "acked", "acked"])
	})

	it.each([
		["the session ends", { sessionOn: false }],
		["the user loses access", { eligible: false }],
		["another task opens", { taskId: "t2" }],
		["the task is reopened", { instanceId: "reopened" }],
		["sharing stops", { shared: false }],
	])("does not stop anything when %s while the host prepares to stop", async (_name, change) => {
		const now = { sessionOn: true, eligible: true, shared: true, taskId: "t1", instanceId: "i1" }
		const stopped = vi.fn()
		await executeRemoteCommand({
			command: { commandId: "stop", type: "cancel_task", taskId: "t1" },
			epoch: 1,
			client: { ackCommand: vi.fn().mockResolvedValue({ ok: true, status: 200 }) },
			host: makeHost({
				isLifecycleCurrent: () => now.sessionOn,
				isEligible: () => now.eligible,
				isTaskConsented: () => now.shared,
				getCurrentTask: () => liveTask({ taskId: now.taskId, instanceId: now.instanceId }),
				cancelCurrentTask: async (beforeStop) => {
					Object.assign(now, change)
					beforeStop()
					stopped()
				},
			}),
			handledCommands: new Map(),
		})
		expect(stopped).not.toHaveBeenCalled()
	})

	it("repeats a cancel's failure instead of stopping the task that was reopened since", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: false, status: 0 })
		const cancelCurrentTask = vi.fn(async (beforeStop: () => void) => {
			beforeStop()
			throw new Error("history write failed")
		})
		let instanceId = "i1"
		const delivery = {
			command: { commandId: "stop", type: "cancel_task" as const, taskId: "t1" },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => liveTask({ instanceId }), cancelCurrentTask }),
			handledCommands: new Map() as ZooRemoteHandledCommands,
		}

		await executeRemoteCommand(delivery)
		instanceId = "reopened"
		await executeRemoteCommand(delivery)

		expect(cancelCurrentTask).toHaveBeenCalledTimes(1)
		const failed = {
			commandId: "stop",
			status: "failed",
			errorCode: "execution_failed",
			message: "history write failed",
		}
		expect(ackCommand.mock.calls).toEqual([[failed], [failed]])
	})

	it("tries a failed start again on redelivery", async () => {
		const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
		const startNewTask = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("new-task")
		const handledCommands: ZooRemoteHandledCommands = new Map()

		await executeRemoteCommand({
			command: { commandId: "retry-me", type: "start_task", payload: { text: "go" } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ startNewTask }),
			handledCommands,
		})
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

	it.each([{ payload: { text: "ok" } }, { payload: {} }, { payload: undefined }])(
		"acks missing_ask_id when approve_ask omits the ask timestamp: $payload",
		async ({ payload }) => {
			const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
			const approveAsk = vi.fn()

			await executeRemoteCommand({
				command: { commandId: "c1", type: "approve_ask", taskId: "t1", payload },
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
		},
	)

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
		[
			"terminal_operation",
			{ type: "terminal_operation", taskId: "t1", payload: { terminalOperation: "abort", askTs: 7 } },
		],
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
			runningCommandTs: () => 7,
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
			{ type: "terminal_operation", taskId: "t1", payload: { terminalOperation: "abort", askTs: 7 } },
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
		const task = liveTask({ runningCommandTs: () => 7 })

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

	it("sends only the refusal when its result cannot be delivered", async () => {
		const ackCommand = vi.fn().mockRejectedValue(new Error("offline"))

		await executeRemoteCommand({
			command: { commandId: "c", type: "message", taskId: "t1", payload: { text: " " } },
			epoch: 1,
			client: { ackCommand },
			host: makeHost({ getCurrentTask: () => liveTask() }),
		})

		expect(ackCommand.mock.calls).toEqual([[{ commandId: "c", status: "failed", errorCode: "empty_message" }]])
	})

	// The invariants of docs/architecture/tla/RemoteCommandDelivery.tla, on the real code.
	describe.each([
		{ type: "message" as const, payload: { text: "hi", mode: "code", askTs: 1 } },
		{ type: "switch_mode" as const, payload: { mode: "code" } },
		{ type: "cancel_task" as const, payload: undefined },
		{ type: "start_task" as const, payload: { text: "go" } },
	])("$type delivered twice", ({ type, payload }) => {
		const events = ["nothing", "another task opens", "the ask is answered", "a new session starts"] as const
		const moments = ["before the change", "after the change", "between the deliveries"] as const
		const outcomes = ["works", "fails before the change", "fails after the change"] as const
		const cases = events.flatMap((event) =>
			moments.flatMap((moment) =>
				outcomes.flatMap((outcome) => [true, false].map((overlap) => ({ event, moment, outcome, overlap }))),
			),
		)

		it.each(cases)("$event $moment, the host $outcome, overlap $overlap", async (test) => {
			const state = { instance: 1, ask: 1, epoch: 1, tries: 0 }
			const meant = "i1"
			const changed: string[] = []
			const texts: string[] = []
			const faults: string[] = []
			const happen = (moment: string) => {
				if (moment !== test.moment || state.tries > 1) return
				if (test.event === "another task opens") state.instance = 2
				if (test.event === "the ask is answered") state.ask = 2
				if (test.event === "a new session starts") state.epoch = 2
			}
			const change = (epoch: () => number) => async (beforeChange: () => void) => {
				state.tries++
				const failing = state.tries === 1 && test.outcome
				await Promise.resolve()
				happen("before the change")
				if (failing === "fails before the change") throw new Error("not ready")
				beforeChange()
				if (epoch() !== state.epoch) faults.push("changed after its session")
				changed.push(`i${state.instance}`)
				await Promise.resolve()
				happen("after the change")
				if (failing === "fails after the change") throw new Error("half done")
			}
			const handledCommands: ZooRemoteHandledCommands = new Map()
			const deliver = async () => {
				const epoch = state.epoch
				const apply = change(() => epoch)
				const results: string[] = []
				await executeRemoteCommand({
					command: { commandId: "c", type, ...(type === "start_task" ? {} : { taskId: "t1" }), payload },
					epoch,
					client: {
						ackCommand: async ({ status }) => {
							results.push(status)
							return { ok: false, status: 0 }
						},
					},
					handledCommands,
					host: makeHost({
						isLifecycleCurrent: (asked) => asked === state.epoch,
						getCurrentTask: () => {
							const instanceId = `i${state.instance}`
							return liveTask({
								instanceId,
								hasPendingAsk: () => true,
								pendingAskTs: () => state.ask,
								submitMessage: async () => {
									if (changed.length === 0) faults.push("text before the mode")
									if (instanceId !== `i${state.instance}` || state.ask !== 1)
										faults.push("stray text")
									texts.push(instanceId)
								},
							})
						},
						handleModeSwitch: (_mode, _taskId, beforeApply) => apply(beforeApply),
						cancelCurrentTask: (beforeStop) => apply(beforeStop),
						startNewTask: (_text, beforeReplace) => apply(beforeReplace).then(() => "new"),
					}),
				})
				return results
			}

			const first = deliver()
			if (!test.overlap) {
				await first
				happen("between the deliveries")
			}
			const results = await Promise.all([first, deliver()])

			expect(faults).toEqual([])
			expect(changed.length).toBeLessThanOrEqual(1)
			expect(texts.length).toBeLessThanOrEqual(1)
			// A start is not meant for the open task, so it may replace whichever is open.
			if (type !== "start_task") expect([...changed, ...texts].filter((at) => at !== meant)).toEqual([])
			for (const told of results) expect(told.length).toBeLessThanOrEqual(1)
			const landed = type === "message" ? texts.length === 1 : changed.length === 1
			if (results.flat().includes("acked")) expect(landed).toBe(true)
			// Without this the host could do nothing at all and still pass.
			if (test.event === "nothing" && test.outcome === "works") {
				expect(landed).toBe(true)
				expect(results[1]).toEqual(["acked"])
			}
		})
	})
})
