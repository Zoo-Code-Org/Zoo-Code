import type { ClineMessage } from "@roo-code/types"

import { ZooRemoteTranscripts } from "../transcripts.js"

type Task = { taskId: string; clineMessages: ClineMessage[] }

const messages = (...timestamps: number[]): ClineMessage[] => timestamps.map((ts) => ({ ts, type: "say", say: "text" }))
const open = (taskId: string, ...timestamps: number[]): Task => ({ taskId, clineMessages: messages(...timestamps) })
const all = () => true

describe("ZooRemoteTranscripts", () => {
	function sent(task: Task) {
		const transcripts = new ZooRemoteTranscripts<Task>(() => 7)
		transcripts.track(task)
		transcripts.setSent(task.taskId, task.clineMessages)
		return transcripts
	}

	it("needs a snapshot for a new message list, not for a message added to it", () => {
		const task = open("a", 1)
		const transcripts = sent(task)
		task.clineMessages.push(...messages(2))
		expect(transcripts.outdated(task, all)).toBeUndefined()
		task.clineMessages = messages(1)
		expect(transcripts.outdated(task, all)).toBe(task)
	})

	it("remembers every task that changed before the user left it, and lets go of each once it is sent", () => {
		const [a, b, c] = [open("a", 1, 2), open("b", 1, 2), open("c", 1)]
		const transcripts = sent(a)
		a.clineMessages = messages(1)
		transcripts.track(b)
		transcripts.setSent("b", b.clineMessages)
		b.clineMessages = messages(1)

		const isShared = (taskId: string) => taskId !== "c"
		for (const task of [a, b]) {
			expect(transcripts.outdated(c, isShared)).toBe(task)
			transcripts.setSent(task.taskId, task.clineMessages)
		}
		expect(transcripts.outdated(c, isShared)).toBeUndefined()
		transcripts.releaseClosed(c, () => false)
		transcripts.invalidate()
		expect(transcripts.outdated(c, isShared)).toBeUndefined()
	})

	it("keeps a closed task while events of it are queued, or a snapshot of it is due", () => {
		const task = open("a", 1)
		const transcripts = sent(task)
		transcripts.releaseClosed(undefined, (taskId) => taskId === "a")
		transcripts.invalidate()
		transcripts.releaseClosed(undefined, () => false)
		expect(transcripts.outdated(undefined, all)).toBe(task)
	})

	it("needs a snapshot for a closed task whose messages are replaced after it was let go", () => {
		const task = open("a", 1, 2)
		const transcripts = sent(task)
		transcripts.releaseClosed(undefined, () => false)
		expect(transcripts.outdated(undefined, all)).toBeUndefined()
		task.clineMessages = messages(1)
		expect(transcripts.outdated(undefined, all)).toBe(task)
		// Due again after a failed upload, like any other.
		transcripts.setSent("a", undefined)
		transcripts.releaseClosed(undefined, () => false)
		expect(transcripts.outdated(undefined, all)).toBe(task)
	})

	it("does not hold a closed task in memory, and holds it again once it is opened", () => {
		const held = new Map<Task, boolean>()
		class Ref {
			constructor(private readonly task: Task) {
				held.set(task, true)
			}
			deref() {
				return held.get(this.task) ? this.task : undefined
			}
		}
		vi.stubGlobal("WeakRef", Ref)
		try {
			const [a, b] = [open("a", 1), open("b", 1)]
			const transcripts = sent(a)
			transcripts.releaseClosed(undefined, () => false)
			transcripts.track(a)
			transcripts.invalidate()
			expect(transcripts.outdated(a, all)).toBe(a)

			transcripts.setSent("a", a.clineMessages)
			transcripts.releaseClosed(undefined, () => false)
			held.set(a, false)
			transcripts.releaseClosed(undefined, () => false)
			held.set(a, true)
			a.clineMessages = messages(2)
			expect(transcripts.outdated(undefined, all)).toBeUndefined()

			transcripts.track(b)
			held.set(b, false)
			expect(transcripts.outdated(undefined, all)).toBeUndefined()
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it("keeps the earlier copy's change while a reopened one still loads", () => {
		const task = open("a", 1, 2)
		const transcripts = sent(task)
		task.clineMessages = messages(1)
		const reopened = open("a")
		transcripts.track(reopened)
		expect(transcripts.outdated(open("b"), all)).toBe(task)
		reopened.clineMessages = messages(1)
		expect(transcripts.outdated(reopened, all)).toBe(reopened)
	})

	it("knows the last event number of the copy before a reopened one, once that one has loaded", () => {
		const task = open("a", 1)
		const transcripts = sent(task)
		const reopened = open("a")
		transcripts.track(reopened)
		expect(transcripts.reopenedAt("a")).toBe(0)
		expect(transcripts.isTracked(task)).toBe(true)
		reopened.clineMessages = messages(1)
		transcripts.track(reopened)
		expect(transcripts.reopenedAt("a")).toBe(7)
		expect(transcripts.isTracked(task)).toBe(false)
		expect(transcripts.reopenedAt("b")).toBe(0)
	})

	it("remembers a new task before its first message, and forgets one that closed without any", () => {
		const task = open("a")
		const transcripts = new ZooRemoteTranscripts<Task>(() => 7)
		transcripts.track(task)
		expect(transcripts.outdated(task, all)).toBeUndefined()
		task.clineMessages.push(...messages(1))
		expect(transcripts.outdated(undefined, all)).toBe(task)

		const empty = open("b")
		transcripts.clear()
		transcripts.track(empty)
		transcripts.releaseClosed(undefined, () => false)
		empty.clineMessages.push(...messages(1))
		expect(transcripts.outdated(undefined, all)).toBeUndefined()
	})

	it("needs a snapshot for a task whose messages were all deleted, also in a new session", () => {
		const task = open("a", 1)
		const transcripts = sent(task)
		task.clineMessages = []
		transcripts.clear()
		expect(transcripts.outdated(task, all)).toBe(task)
	})

	it("forgets a task that is no longer shared", () => {
		const task = open("a", 1)
		const transcripts = sent(task)
		task.clineMessages = messages(2)
		expect(transcripts.outdated(undefined, () => false)).toBeUndefined()
		expect(transcripts.outdated(undefined, all)).toBeUndefined()
	})

	it("ignores a task without a message list", () => {
		expect(new ZooRemoteTranscripts<Task>(() => 7).outdated({ taskId: "a" } as Task, all)).toBeUndefined()
	})
})
