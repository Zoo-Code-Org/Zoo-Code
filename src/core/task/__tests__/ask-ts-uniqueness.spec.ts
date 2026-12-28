import type { ClineMessage } from "@roo-code/types"

import type { ApiHandler } from "../../../api"
import { checkAutoApproval } from "../../auto-approval"
import { MessageManager } from "../../message-manager"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { prepareApiConversationMessage } from "../apiConversationHistory"
import { Task } from "../Task"
import { setAbortLatch } from "../../../test-utils/run-state"

vi.mock("../../auto-approval", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../auto-approval")>()
	return { ...actual, checkAutoApproval: vi.fn(actual.checkAutoApproval) }
})

type AddedMessage = { ts: number; type: string }

const CLOCK = 1_700_000_000_000

function buildTask() {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	task["clineMessages"] = [] as ClineMessage[]
	task["apiConversationHistory"] = []
	task["lastMessageTs"] = undefined
	task["lastAllocatedTs"] = undefined
	// Bind the real row writers. Each one pushes the row to `clineMessages`.
	// The mocks below keep disk and event work free. The list stays real.
	task["addToClineMessages"] = vi.fn(async (message: ClineMessage) => {
		;(task.clineMessages as ClineMessage[]).push(message)
	})
	task["saveClineMessages"] = vi.fn(async () => true)
	task["updateClineMessage"] = vi.fn(async () => {})
	task["saveApiConversationHistory"] = vi.fn(async () => true)
	task["assistantMessageSavedToHistory"] = true
	task["userMessageContent"] = []
	task["overwriteClineMessages"] = vi.fn(async (messages: ClineMessage[]) => {
		task["clineMessages"] = messages
	})
	task["overwriteApiConversationHistory"] = vi.fn(async () => {})
	// Double assertion: `providerRef` is a `WeakRef<ClineProvider>`; `Task.ask` only calls `deref()` and `getState()`.
	task["providerRef"] = { deref: () => ({ getState: async () => ({}) }) } as unknown as Task["providerRef"]
	Object.defineProperty(task, "messageQueueService", { value: new MessageQueueService() })
	// Double assertion: the flush path reads only `saveApiConversationHistory`.
	task["api"] = {} as unknown as ApiHandler
	task["apiConfiguration"] = {} as unknown as Task["apiConfiguration"]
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

	it("gives a partial ask and a partial say one row and one ts each", async () => {
		const task = buildTask()

		// Partial creation allocates one row. An update allocates nothing.
		// Completion keeps the same row and the same ts.
		const askPromise = task.ask("command", "echo hi", true)
		askPromise.catch(() => {})
		await expect(task.ask("command", "echo hi updated", true)).rejects.toThrow("updating existing partial")
		await task.say("text", "say one", undefined, true)
		await task.say("text", "say one updated", undefined, true)

		const rows = task.clineMessages as ClineMessage[]
		expect(rows).toHaveLength(2)
		expect(new Set(rows.map((row) => row.ts)).size).toBe(2)
		const [askRow, sayRow] = rows
		expect(askRow.type).toBe("ask")
		expect(sayRow.type).toBe("say")

		// Completion keeps both rows. The partial ask already ends ignored.
		await task.say("text", "say one done", undefined, false)
		await expect(askPromise).rejects.toThrow("new partial")

		expect(task.clineMessages).toHaveLength(2)
		expect(task.clineMessages[0].ts).toBe(askRow.ts)
		expect(task.clineMessages[1].ts).toBe(sayRow.ts)
		expect(task["lastMessageTs"]).toBe(sayRow.ts)

		// One fresh row after the partial flows takes the next value.
		// No partial step spent an extra allocation.
		await task.say("text", "fresh say")
		expect(task.clineMessages[2].ts).toBe(sayRow.ts + 1)
	})

	it("seeds the watermark from restored rows at hydration", async () => {
		const task = buildTask()
		const restored: ClineMessage[] = [
			{ ts: CLOCK, type: "say", say: "text", text: "restored one" },
			// A row with no numeric ts adds no seed. The guard skips it.
			{ type: "say", say: "text", text: "legacy row" } as ClineMessage,
			{ ts: CLOCK + 500, type: "say", say: "text", text: "restored two" },
		]

		// Hydration is the resume path. It sets the floor for later rows.
		task["hydrateClineMessages"](restored)
		expect(task["lastAllocatedTs"]).toBe(CLOCK + 500)

		const askPromise = task.ask("command", "echo hi", false)
		await vi.waitFor(() => expect(task.clineMessages).toHaveLength(4))
		expect(task.clineMessages[3].ts).toBe(CLOCK + 501)

		task.approveAsk()
		await vi.advanceTimersByTimeAsync(150)
		await expect(askPromise).resolves.toMatchObject({ response: "yesButtonClicked" })
	})

	it("keeps a higher watermark that this instance already owns", async () => {
		const task = buildTask()
		const row: ClineMessage = { ts: CLOCK + 500, type: "say", say: "text", text: "restored" }

		await task.say("text", "first row")
		expect(task["lastAllocatedTs"]).toBe(CLOCK)
		task["hydrateClineMessages"]([row, ...task.clineMessages])
		expect(task["lastAllocatedTs"]).toBe(CLOCK + 500)

		// A later hydration with older rows keeps the higher watermark.
		task["hydrateClineMessages"]([{ ...row, ts: CLOCK + 100 }])
		expect(task["lastAllocatedTs"]).toBe(CLOCK + 500)
	})

	it("gives the API turn the chat ts of its user feedback row", async () => {
		const task = buildTask()

		// One prior allocation puts the watermark at CLOCK.
		await task.say("text", "first row")
		await task.say("user_feedback", "tell me a joke")

		const feedback = task.clineMessages[1]
		expect(feedback.ts).toBe(CLOCK + 1)

		// The tool_result API turn allocates next. Its chat boundary
		// stands past the wall clock. The edit rewind then drops it.
		// The ts filter handles the new shape. The position rule covers
		// old histories that still carry the raw clock ts.
		task["userMessageContent"] = [
			{ type: "tool_result", tool_use_id: "tool_1", content: "tell me a joke" },
		] as never
		await task.flushPendingToolResultsToHistory()

		const apiTurn = task.apiConversationHistory[0]
		expect(apiTurn.ts).toBe(feedback.ts + 1)
		expect(apiTurn.ts).toBeGreaterThan(CLOCK)

		const manager = new MessageManager(task)
		task["apiConversationHistory"] = [
			{ ts: CLOCK, role: "user", content: [{ type: "text", text: "initial" }] },
			{ ts: CLOCK + 1, role: "user", content: [{ type: "text", text: "feedback turn" }] },
		] as never
		task["overwriteApiConversationHistory"] = vi.fn(async (history: unknown) => {
			task["apiConversationHistory"] = history as never
		})
		await manager.rewindToTimestamp(feedback.ts)
		expect(task.apiConversationHistory.map((message) => message.ts)).toEqual([CLOCK])
	})

	it("rewinds an edit when the chat ts stands past its API ts", async () => {
		const task = buildTask()
		const feedback: ClineMessage = { ts: CLOCK + 1, type: "say", say: "user_feedback", text: "edit me" }
		task["clineMessages"] = [{ ts: CLOCK, type: "say", say: "text", text: "first" }, feedback]
		task["apiConversationHistory"] = [
			{ ts: CLOCK - 5, role: "user", content: [{ type: "text", text: "initial" }] },
			{ ts: CLOCK, role: "user", content: [{ type: "text", text: "stale turn" }] },
		] as never
		task["overwriteClineMessages"] = vi.fn(async (messages: ClineMessage[]) => {
			task["clineMessages"] = messages
		})
		task["overwriteApiConversationHistory"] = vi.fn(async (history: unknown) => {
			task["apiConversationHistory"] = history as never
		})

		// The chat ts stands past the API ts. The rewind still drops the turn.
		const manager = new MessageManager(task)
		await manager.rewindToTimestamp(feedback.ts)
		expect(task.clineMessages.map((message) => message.ts)).toEqual([CLOCK])
		expect(task.apiConversationHistory.map((message) => message.ts)).toEqual([CLOCK - 5])
	})

	it("jumps the cutoff past an intervention before the edited turn", async () => {
		const task = buildTask()
		const kept: ClineMessage = { ts: CLOCK - 5, type: "say", say: "text", text: "kept" }
		const feedback: ClineMessage = { ts: CLOCK + 1, type: "say", say: "user_feedback", text: "edit me" }
		const later: ClineMessage = { ts: CLOCK + 2, type: "say", say: "text", text: "later" }
		task["clineMessages"] = [kept, feedback, later]
		task["apiConversationHistory"] = [
			{ ts: CLOCK - 5, role: "user", content: [{ type: "text", text: "initial" }] },
			{ ts: CLOCK, role: "user", content: [{ type: "text", text: "stale turn" }] },
			{ ts: CLOCK + 2, role: "user", content: [{ type: "text", text: "later turn" }] },
		] as never
		task["overwriteClineMessages"] = vi.fn(async (messages: ClineMessage[]) => {
			task["clineMessages"] = messages
		})
		task["overwriteApiConversationHistory"] = vi.fn(async (history: unknown) => {
			task["apiConversationHistory"] = history as never
		})

		// The race rule puts the cutoff at the later turn. The ts filter
		// drops the later turn. The stale turn stays. It predates the
		// cutoff and owns no removed row. A fresh save under the
		// allocator owns the feedback value, so no stale turn forms.
		const manager = new MessageManager(task)
		await manager.rewindToTimestamp(feedback.ts)
		expect(task.clineMessages.map((message) => message.ts)).toEqual([CLOCK - 5])
		expect(task.apiConversationHistory.map((message) => message.ts)).toEqual([CLOCK - 5, CLOCK])
	})

	it("gives a prepared user turn a ts after the last allocation", () => {
		const task = buildTask()
		task["lastAllocatedTs"] = CLOCK

		// The allocator is the source. The prepared turn takes its value.
		const allocator = () => task["nextMessageTs"]()
		const prepared = prepareApiConversationMessage({
			message: { role: "user", content: "next step" },
			api: task["api"],
			apiConfiguration: task["apiConfiguration"],
			apiConversationHistory: task.apiConversationHistory,
			allocateTs: allocator,
		})
		expect(prepared.ts).toBe(CLOCK + 1)
		expect(task["lastAllocatedTs"]).toBe(CLOCK + 1)

		// The assistant turn takes a later value. The history stays ordered.
		const assistant = prepareApiConversationMessage({
			message: { role: "assistant", content: "answer" },
			api: task["api"],
			apiConfiguration: task["apiConfiguration"],
			apiConversationHistory: task.apiConversationHistory,
			allocateTs: allocator,
		})
		expect(assistant.ts).toBe(CLOCK + 2)
		expect(assistant.ts).toBeGreaterThan(prepared.ts!)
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
