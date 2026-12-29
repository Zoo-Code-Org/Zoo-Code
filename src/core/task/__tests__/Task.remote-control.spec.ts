import { providerIdentifiers, RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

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
		apiConfiguration: { apiProvider: providerIdentifiers.zooGateway },
		runRejections: [],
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
	task.markInitialized()
	return task
}

async function attachQueue(task: Task) {
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	fields(task).messageQueueService = new MessageQueueService()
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
		async (_name, messages, lastMessageTs, askResponse, aborted, expected) => {
			const task = buildTask()
			await attachQueue(task)
			fields(task).clineMessages = messages
			fields(task).lastMessageTs = lastMessageTs
			fields(task).askResponse = askResponse
			fields(task).activeBlockingAskId = 1
			setAbortLatch(task, aborted)

			expect(task.hasPendingAsk()).toBe(expected)
		},
	)

	it("is true while ask() waits and false once it is answered", async () => {
		const task = buildTask()
		await attachQueue(task)

		const asked = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))

		const whenAnswered: boolean[] = []
		vi.mocked(task.emit).mockImplementation((event) => {
			if (event === RooCodeEventName.TaskAskResponded) whenAnswered.push(task.hasPendingAsk())
			return true
		})
		task.approveAsk()
		await asked
		expect(whenAnswered).toEqual([false])
		expect(task.hasPendingAsk()).toBe(false)
	})

	it("is false once the ask is superseded, also within the same millisecond", async () => {
		const task = buildTask()
		await attachQueue(task)
		const result = expect(task.ask("command", "echo hi", false)).rejects.toThrow("superseded")
		await vi.waitFor(() => expect(task.hasPendingAsk()).toBe(true))
		const clock = vi.spyOn(Date, "now").mockReturnValue(task.lastMessageTs!)
		task.supersedePendingAsk()
		clock.mockRestore()
		expect(task.hasPendingAsk()).toBe(false)
		await result
	})

	it("is false while an ask that auto-approval already decided is being shown", async () => {
		const task = buildTask()
		await attachQueue(task)
		const provider = fields(task).providerRef as { deref: () => { getState: unknown } }
		const getState = async () => ({ autoApprovalEnabled: true, alwaysAllowReadOnly: true })
		fields(task).providerRef = { deref: () => ({ ...provider.deref(), getState }) }
		const whileShown: unknown[] = []
		fields(task).addToClineMessages = async (message: unknown) => {
			task.clineMessages.push(message as ClineMessage)
			whileShown.push(fields(task).askResponse, task.hasPendingAsk())
		}

		const { response } = await task.ask("tool", JSON.stringify({ tool: "readFile", path: "a.ts" }), false)
		expect(response).toBe("yesButtonClicked")
		expect(whileShown).toEqual([undefined, false])
	})
})
