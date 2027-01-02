import type { ClineMessage, HistoryItem } from "@roo-code/types"
import { ClineMessageDelivery } from "../ClineMessageDelivery"

const message = (ts: number, text = "hello"): ClineMessage => ({ ts, type: "say", say: "text", text })

describe("incremental transcript delivery", () => {
	it("keeps full file snapshots out of both initial delivery and later deltas", () => {
		const delivery = new ClineMessageDelivery()
		const originalContent = "large pre-edit file".repeat(10_000)
		const fileEdit = (ts: number): ClineMessage => ({
			ts,
			type: "ask",
			ask: "tool",
			text: JSON.stringify({ tool: "appliedDiff", path: "file.ts", originalContent }),
		})
		const messages = [fileEdit(1)]
		const first = delivery.prepare({ currentTaskId: "task", clineMessagesSeq: 1, clineMessages: messages })
		expect(JSON.stringify(first)).not.toContain(originalContent)
		messages.push(fileEdit(2))
		const second = delivery.prepare({ currentTaskId: "task", clineMessagesSeq: 2, clineMessages: messages })
		expect(second?.clineMessagesDelta?.updates).toHaveLength(1)
		expect(JSON.stringify(second)).not.toContain(originalContent)
		expect(JSON.parse(messages[1].text ?? "{}").originalContent).toBe(originalContent)
	})

	it("sends one appended message for a 10,000-message transcript", () => {
		const delivery = new ClineMessageDelivery()
		const messages = Array.from({ length: 10000 }, (_, index) => message(index, "x".repeat(2000)))
		const state = { currentTaskId: "task", clineMessagesSeq: 1, clineMessages: messages }
		expect(delivery.prepare(state)?.state?.clineMessages).toHaveLength(10000)
		const added = message(10000, "new")
		messages.push(added)
		const stringify = vi.spyOn(JSON, "stringify")
		const result = delivery.prepare({ ...state, clineMessagesSeq: 2 })
		const serializedRows = stringify.mock.calls.map(([value]) => value)
		stringify.mockRestore()
		expect(serializedRows).toEqual([added])
		expect(result?.state?.clineMessages).toBeUndefined()
		expect(result?.clineMessagesDelta).toEqual({
			taskId: "task",
			baseSeq: 1,
			baseLength: 10000,
			length: 10001,
			updates: [{ index: 10000, message: added }],
		})
		expect(JSON.stringify(result).length).toBeLessThan(500)
	})

	it("detects nested changes and does no hashing for compatibility sends", () => {
		const delivery = new ClineMessageDelivery()
		const imageRow = { ...message(1), images: ["first"] }
		const state = { currentTaskId: "task", clineMessagesSeq: 1, clineMessages: [imageRow] }
		const stringify = vi.spyOn(JSON, "stringify")
		const legacy = delivery.prepare(state, false, undefined, false)
		const serializedRows = stringify.mock.calls.length
		stringify.mockRestore()
		expect(serializedRows).toBe(0)
		expect(legacy).toEqual({ type: "state", state })
		expect(delivery.prepare({ ...state, clineMessagesSeq: 2 })?.state?.clineMessages).toEqual([imageRow])
		imageRow.images[0] = "changed"
		expect(delivery.prepare({ ...state, clineMessagesSeq: 3 })?.clineMessagesDelta?.updates).toEqual([
			{ index: 0, message: { ...message(1), images: ["changed"] } },
		])
	})

	it("detects in-place edits and preserves the baseline after a stale async snapshot", () => {
		const delivery = new ClineMessageDelivery()
		const messages = [message(1), message(2)]
		const state = { currentTaskId: "task", clineMessagesSeq: 2, clineMessages: messages }
		delivery.prepare(state)
		expect(delivery.prepare({ ...state, clineMessagesSeq: 1, clineMessages: [] })).toBeUndefined()
		messages[0].text = "edited"
		const result = delivery.prepare({ ...state, clineMessagesSeq: 3 })
		expect(result?.clineMessagesDelta?.updates).toEqual([{ index: 0, message: messages[0] }])
		expect(result?.clineMessagesDelta?.baseSeq).toBe(2)
	})

	it("delivers history from a reordered full state without rolling back the transcript", () => {
		const delivery = new ClineMessageDelivery()
		const state = { currentTaskId: "task", clineMessagesSeq: 4, clineMessages: [message(1)] }
		const taskHistory: HistoryItem[] = []
		delivery.prepare(state)
		expect(delivery.prepare({ ...state, clineMessagesSeq: 3, clineMessages: [], taskHistory }, true)).toEqual({
			type: "taskHistoryUpdated",
			taskHistory,
		})
		expect(delivery.prepare({ ...state, clineMessagesSeq: 2, taskHistory }, true)).toBeUndefined()
		expect(delivery.prepare({ ...state, clineMessagesSeq: 5 })?.clineMessagesDelta?.baseSeq).toBe(4)
	})

	it("preserves ordering for settings and transcript updates on either side of recovery", () => {
		const delivery = new ClineMessageDelivery()
		const first = message(1)
		const second = message(2)
		const state = { currentTaskId: "task", clineMessagesSeq: 1, clineMessages: [first] }
		delivery.prepare(state)
		expect(delivery.prepareRecovery({ ...state, clineMessagesSeq: 4 })?.type).toBe("clineMessagesSync")
		expect(delivery.prepare({ ...state, clineMessagesSeq: 3, soundEnabled: true }, true)).toEqual({
			type: "state",
			state: { soundEnabled: true },
		})
		expect(delivery.prepare({ ...state, clineMessagesSeq: 2, soundEnabled: false }, true)).toBeUndefined()
		expect(delivery.prepareRecovery({ ...state, clineMessagesSeq: 3 })).toBeUndefined()
		expect(
			delivery.prepare({ ...state, clineMessagesSeq: 5, clineMessages: [first, second] })?.clineMessagesDelta,
		).toEqual({ taskId: "task", baseSeq: 4, baseLength: 1, length: 2, updates: [{ index: 1, message: second }] })
	})

	it.each(["clineMessages", "currentTaskId", "clineMessagesSeq"] as const)(
		"clears the previous baseline when %s is unavailable",
		(missing) => {
			const delivery = new ClineMessageDelivery()
			const state = { currentTaskId: "task", clineMessagesSeq: 1, clineMessages: [message(1)] }
			delivery.prepare(state)
			const incomplete = { ...state, clineMessagesSeq: 2, [missing]: undefined }
			expect(delivery.prepare(incomplete)).toEqual({ type: "state", state: incomplete })
			const recovered = { ...state, clineMessagesSeq: 3, clineMessages: [message(1), message(2)] }
			expect(delivery.prepare(recovered)).toEqual({ type: "state", state: recovered })
			expect(delivery.prepare({ ...recovered, clineMessagesSeq: 4 })?.clineMessagesDelta).toEqual({
				taskId: "task",
				baseSeq: 3,
				baseLength: 2,
				length: 2,
				updates: [],
			})
		},
	)

	it("resetTranscript clears sequence state so a new renderer can hydrate with a lower sequence", () => {
		const delivery = new ClineMessageDelivery()
		const state = { currentTaskId: "task", clineMessagesSeq: 4, clineMessages: [message(1)] }
		expect(delivery.prepare(state)?.state?.clineMessages).toEqual(state.clineMessages)
		delivery.resetTranscript()
		expect(
			delivery.prepare({ ...state, clineMessagesSeq: 1, clineMessages: [message(2)] })?.state?.clineMessages,
		).toEqual([message(2)])
	})

	it("same-renderer recovery keeps sequence guards so a stale post cannot pass", () => {
		const delivery = new ClineMessageDelivery()
		const state = { currentTaskId: "task", clineMessagesSeq: 4, clineMessages: [message(1)] }
		expect(delivery.prepare(state)?.state?.clineMessages).toEqual(state.clineMessages)
		delivery.resetTranscriptForRecovery()
		// Older in-flight read (seq 3) must be rejected, not mistaken for success.
		expect(delivery.prepare({ ...state, clineMessagesSeq: 3, clineMessages: [message(2)] })).toBeUndefined()
		// Newer post still delivers a full snapshot.
		expect(
			delivery.prepare({ ...state, clineMessagesSeq: 5, clineMessages: [message(3)] })?.state?.clineMessages,
		).toEqual([message(3)])
	})

	it("fully syncs on task switches, shrinking history and explicit recovery", () => {
		const delivery = new ClineMessageDelivery()
		const state = { currentTaskId: "a", clineMessagesSeq: 1, clineMessages: [message(1), message(2)] }
		delivery.prepare(state)
		expect(delivery.prepare({ ...state, currentTaskId: "b", clineMessagesSeq: 2 })?.state?.clineMessages).toEqual(
			state.clineMessages,
		)
		const shrunk = { ...state, currentTaskId: "b", clineMessagesSeq: 3, clineMessages: [message(1)] }
		expect(delivery.prepare(shrunk)).toEqual({ type: "state", state: shrunk })
		const sameTask = { currentTaskId: "b", clineMessagesSeq: 4, clineMessages: [message(1)] }
		expect(delivery.prepare(sameTask)?.clineMessagesDelta?.updates).toEqual([])
		const recovered = delivery.prepare({ ...sameTask, clineMessagesSeq: 5 }, true)
		expect(recovered?.state?.clineMessages).toEqual(sameTask.clineMessages)
		expect(recovered?.clineMessagesDelta).toBeUndefined()
	})
})
