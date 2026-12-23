import { executeRemoteCommand, type ZooRemoteCommand } from "@roo-code/core"

import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"
import { toRemoteHostTask } from "../../../services/zoo-remote-control/remoteHostTask"

/** Private fields the tests set on a task built without its constructor. */
function fields(task: Task) {
	return task as unknown as Record<string, unknown>
}

function buildTask() {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	const clineMessages: unknown[] = []
	const provider = {
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		getState: async () => ({ autoApprovalEnabled: false, allowedCommands: [], deniedCommands: [] }),
	}
	Object.assign(fields(task), {
		taskId: "task-1",
		clineMessages,
		askResponse: undefined,
		askResponseText: undefined,
		askResponseImages: undefined,
		lastMessageTs: undefined,
		addToClineMessages: vi.fn(async (message: unknown) => {
			clineMessages.push(message)
		}),
		saveClineMessages: vi.fn(async () => {}),
		updateClineMessage: vi.fn(async () => {}),
		cancelAutoApprovalTimeout: vi.fn(() => {}),
		checkpointSave: vi.fn(async () => {}),
		emit: vi.fn(),
		providerRef: { deref: () => provider },
	})
	return task
}

async function attachQueue(task: Task) {
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	fields(task).messageQueueService = new MessageQueueService()
}

async function runRemote(task: Task, command: ZooRemoteCommand) {
	const ackCommand = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	await executeRemoteCommand({
		handledCommands: new Map(),
		command,
		epoch: 1,
		client: { ackCommand },
		host: {
			isLifecycleCurrent: () => true,
			isEligible: () => true,
			isTaskConsented: (taskId) => taskId === task.taskId,
			handleModeSwitch: vi.fn(),
			switchModel: vi.fn(),
			getCurrentTask: () => toRemoteHostTask(task),
			cancelCurrentTask: vi.fn(),
			resumeTask: vi.fn(),
			startNewTask: vi.fn(),
			endRemoteSession: vi.fn(),
		},
	})
	return ackCommand.mock.calls.map(([ack]) => ack)
}

describe("Task.hasPendingAsk", () => {
	it.each([
		["no ask has been shown", [], undefined, undefined, false, false],
		["a blocking ask waits", [{ ts: 5, type: "ask", ask: "command" }], 5, undefined, false, true],
		[
			"the ask is still streaming",
			[{ ts: 5, type: "ask", ask: "command", partial: true }],
			5,
			undefined,
			false,
			false,
		],
		[
			"the last message is a say at the ask's millisecond",
			[{ ts: 5, type: "say", say: "text" }],
			5,
			undefined,
			false,
			false,
		],
		["the ask has been answered", [{ ts: 5, type: "ask", ask: "command" }], 5, "yesButtonClicked", false, false],
		["the task was aborted", [{ ts: 5, type: "ask", ask: "command" }], 5, undefined, true, false],
	])(
		"matches whether an ask is waiting when %s",
		(_name, messages, lastMessageTs, askResponse, aborted, expected) => {
			const task = buildTask()
			fields(task).clineMessages = messages
			fields(task).lastMessageTs = lastMessageTs
			fields(task).askResponse = askResponse
			setAbortLatch(task, aborted)

			expect(task.hasPendingAsk()).toBe(expected)
			expect(toRemoteHostTask(task).pendingAskTs()).toBe(expected ? lastMessageTs : undefined)
		},
	)

	it("is true while ask() waits and false once it is answered", async () => {
		const task = buildTask()
		await attachQueue(task)

		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		expect(toRemoteHostTask(task).pendingAskTs()).toBe(task.lastMessageTs)

		task.approveAsk()
		await asked
		expect(task.hasPendingAsk()).toBe(false)
	})
})

describe("remote commands on a real task", () => {
	it("approves the waiting ask with the dashboard's text", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

		const acks = await runRemote(task, {
			commandId: "a1",
			type: "approve_ask",
			taskId: "task-1",
			payload: { askTs: task.lastMessageTs, text: "go ahead" },
		})

		await expect(asked).resolves.toEqual({ response: "yesButtonClicked", text: "go ahead", images: undefined })
		expect(acks).toEqual([{ commandId: "a1", status: "acked" }])
		expect(task.hasPendingAsk()).toBe(false)
	})

	it("refuses a denial that arrives right after the approval of the same ask", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const payload = { askTs: task.lastMessageTs }

		const approved = runRemote(task, { commandId: "a1", type: "approve_ask", taskId: "task-1", payload })
		const denied = runRemote(task, { commandId: "d1", type: "deny_ask", taskId: "task-1", payload })

		expect(await approved).toEqual([{ commandId: "a1", status: "acked" }])
		expect(await denied).toEqual([{ commandId: "d1", status: "failed", errorCode: "no_pending_ask" }])
		await expect(asked).resolves.toMatchObject({ response: "yesButtonClicked" })
	})

	it("refuses an approval aimed at an earlier ask and leaves the current one waiting", async () => {
		const task = buildTask()
		await attachQueue(task)
		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const askTs = task.lastMessageTs as number

		const acks = await runRemote(task, {
			commandId: "a1",
			type: "approve_ask",
			taskId: "task-1",
			payload: { askTs: askTs - 1 },
		})

		expect(acks).toEqual([{ commandId: "a1", status: "failed", errorCode: "ask_mismatch" }])
		expect(task.hasPendingAsk()).toBe(true)

		await runRemote(task, { commandId: "d1", type: "deny_ask", taskId: "task-1", payload: { askTs } })
		await expect(asked).resolves.toMatchObject({ response: "noButtonClicked" })
	})
})
