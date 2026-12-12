import type { ClineMessage } from "@roo-code/types"

import { checkAutoApproval } from "../../auto-approval"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

vi.mock("../../auto-approval", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../auto-approval")>()
	return { ...actual, checkAutoApproval: vi.fn(actual.checkAutoApproval) }
})

type AddedMessage = { ts: number; type: string }

function buildTask() {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	task["clineMessages"] = [] as ClineMessage[]
	task["lastMessageTs"] = undefined
	task["addToClineMessages"] = vi.fn(async () => {})
	task["saveClineMessages"] = vi.fn(async () => true)
	task["updateClineMessage"] = vi.fn(async () => {})
	// Double assertion: `providerRef` is a `WeakRef<ClineProvider>`; `Task.ask` only calls `deref()` and `getState()`.
	task["providerRef"] = { deref: () => ({ getState: async () => ({}) }) } as unknown as Task["providerRef"]
	Object.defineProperty(task, "messageQueueService", { value: new MessageQueueService() })
	return task
}

function addedMessages(task: Task): AddedMessage[] {
	const calls = (task["addToClineMessages"] as ReturnType<typeof vi.fn>).mock.calls
	return calls.map((call) => call[0] as AddedMessage)
}

describe("Task askTs uniqueness within a task", () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: false })
		vi.setSystemTime(1_700_000_000_000)
		vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
		vi.mocked(checkAutoApproval).mockResolvedValue({ decision: "ask" })
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.useRealTimers()
	})

	it("gives two asks in one millisecond different askTs values", async () => {
		const task = buildTask()

		const first = task.ask("command_output", "output one")
		const firstRejection = expect(first).rejects.toThrow("superseded")
		const second = task.ask("command_output", "output two")

		await vi.waitFor(() => expect(addedMessages(task)).toHaveLength(2))
		await vi.advanceTimersByTimeAsync(150)

		const [one, two] = addedMessages(task)
		expect(two.ts).toBe(one.ts + 1)
		expect(task["lastMessageTs"]).toBe(two.ts)

		task.approveAsk()
		await vi.advanceTimersByTimeAsync(150)
		await expect(second).resolves.toMatchObject({ response: "yesButtonClicked" })
		await firstRejection
	})

	it("gives a say after an ask a later ts at the same clock read", async () => {
		const task = buildTask()

		const askPromise = task.ask("command_output", "output one")
		const askRejection = expect(askPromise).rejects.toThrow("superseded")
		await vi.waitFor(() => expect(addedMessages(task)).toHaveLength(1))
		await task.say("text", "say text")

		const [, sayMessage] = addedMessages(task)
		expect(sayMessage.ts).toBeGreaterThan(addedMessages(task)[0].ts)

		await vi.advanceTimersByTimeAsync(150)
		await askRejection
	})

	it("gives a say, an ask, and a supersede step three different timestamps", async () => {
		const task = buildTask()

		await task.say("text", "say text")
		const askPromise = task.ask("command", "echo hi", false)
		const askRejection = expect(askPromise).rejects.toThrow("superseded")
		await vi.waitFor(() => expect(addedMessages(task)).toHaveLength(2))
		task.supersedePendingAsk()

		const messages = addedMessages(task)
		expect(messages[1].ts).toBe(messages[0].ts + 1)
		expect(task["lastMessageTs"]).toBe(messages[1].ts + 1)

		await vi.advanceTimersByTimeAsync(150)
		await askRejection
	})

	it("gives an ask after a resumed task a ts after the restored watermark", async () => {
		const task = buildTask()
		task["lastAllocatedTs"] = 1_700_000_000_500
		task["lastMessageTs"] = 1_700_000_000_500

		const askPromise = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(addedMessages(task)).toHaveLength(1))

		const [message] = addedMessages(task)
		expect(message.ts).toBe(1_700_000_000_501)

		task.approveAsk()
		await vi.advanceTimersByTimeAsync(150)
		await expect(askPromise).resolves.toMatchObject({ response: "yesButtonClicked" })
	})

	it("keeps a non-interactive say off the watermark and gives it a fresh ts", async () => {
		const task = buildTask()

		const askPromise = task.ask("command", "echo hi", false)
		const askRejection = expect(askPromise).rejects.toThrow("superseded")
		await vi.waitFor(() => expect(addedMessages(task)).toHaveLength(1))
		const askStamp = addedMessages(task)[0].ts

		// The non-interactive say takes a fresh row ts from the allocation
		// watermark. It leaves the sink watermark alone, so the ask still waits.
		await task.say("api_req_started", "started", undefined, undefined, undefined, undefined, {
			isNonInteractive: true,
		})
		expect(task["lastMessageTs"]).toBe(askStamp)
		expect(task["lastAllocatedTs"]).toBe(askStamp + 1)
		expect(addedMessages(task)[1].ts).toBe(askStamp + 1)

		await task.say("text", "interactive say")
		expect(new Set(addedMessages(task).map((message) => message.ts)).size).toBe(3)

		await vi.advanceTimersByTimeAsync(150)
		await askRejection
	})

	it("gives every generated ask and say shape a distinct ts", async () => {
		const task = buildTask()

		const shapes: Array<() => Promise<void>> = [
			async () => {
				await task.say("text", "say one", undefined, undefined, undefined, undefined, {
					isNonInteractive: true,
				})
			},
			async () => {
				await task.say("text", "say two", undefined, false)
			},
			async () => {
				await task.say("error", "say three")
			},
			async () => {
				await expect(task.ask("tool", "partial ask", true)).rejects.toThrow("new partial")
			},
		]
		for (const shape of shapes) {
			await shape()
		}

		const stamps = addedMessages(task).map((message) => message.ts)
		expect(new Set(stamps).size).toBe(stamps.length)
		for (let index = 1; index < stamps.length; index++) {
			expect(stamps[index]).toBe(stamps[index - 1] + 1)
		}
	})
})
