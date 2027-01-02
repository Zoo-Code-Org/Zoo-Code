import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { RemoteCommandQueue, STOP_COMMAND_MAX_WAIT_MS } from "../remoteCommandQueue.js"
import type { ZooRemoteCommand } from "../types.js"

function deferred() {
	let resolve!: () => void
	let reject!: (error: Error) => void
	const promise = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

describe("RemoteCommandQueue", () => {
	const log = vi.fn()
	let queue: RemoteCommandQueue
	let ran: string[]

	const add = (
		commandId: string,
		type: ZooRemoteCommand["type"] = "message",
		wait: Promise<void> = Promise.resolve(),
		isCurrent = () => true,
	) =>
		queue.enqueue({ commandId, type }, isCurrent, () => {
			ran.push(commandId)
			return wait
		})
	const settle = () => vi.advanceTimersByTimeAsync(0)

	beforeEach(() => {
		vi.useFakeTimers()
		log.mockClear()
		queue = new RemoteCommandQueue(log)
		ran = []
	})
	afterEach(() => void vi.useRealTimers())

	it("runs commands one at a time, in the order they arrive", async () => {
		const first = deferred()
		add("a", "message", first.promise)
		add("b")
		add("c")
		await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS * 10)
		expect(ran).toEqual(["a"])

		first.resolve()
		await settle()
		expect(ran).toEqual(["a", "b", "c"])
	})

	it("runs a terminal command without a payload in its turn, like any other", async () => {
		const first = deferred()
		add("a", "message", first.promise)
		add("b", "terminal_operation")
		add("c")
		await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS * 2)
		expect(ran).toEqual(["a"])

		first.resolve()
		await settle()
		expect(ran).toEqual(["a", "b", "c"])
	})

	it("keeps nothing of the commands that have run", async () => {
		add("a")
		add("b")
		await settle()
		expect(await queue["done"]).toBeUndefined()
	})

	it("ignores a second delivery while the first waits or runs, and takes it afterwards", async () => {
		const first = deferred()
		add("a", "message", first.promise)
		add("b")
		await settle()
		add("a")
		add("b")
		first.resolve()
		await settle()
		expect(ran).toEqual(["a", "b"])

		add("a")
		add("b")
		await settle()
		expect(ran).toEqual(["a", "b", "a", "b"])
	})

	it.each([
		{ type: "terminal_operation", payload: { terminalOperation: "abort" } },
		{ type: "cancel_task" },
		{ type: "end_remote_session" },
	] as const)("lets $type pass a slow command, but only after a short wait", async (command) => {
		add("slow", "message", deferred().promise)
		queue.enqueue(
			{ commandId: "stop", ...command },
			() => true,
			async () => void ran.push("stop"),
		)
		await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS - 1)
		expect(ran).toEqual(["slow"])
		await vi.advanceTimersByTimeAsync(1)
		expect(ran).toEqual(["slow", "stop"])
	})

	it("does not let another command pass a slow one because it carries a terminal operation", async () => {
		add("slow", "message", deferred().promise)
		queue.enqueue(
			{ commandId: "text", type: "message", payload: { text: "hi", terminalOperation: "abort" } },
			() => true,
			async () => void ran.push("text"),
		)
		await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS * 2)
		expect(ran).toEqual(["slow"])
	})

	it("keeps a terminal Continue behind a slow command, because it lets the task go on", async () => {
		const slow = deferred()
		add("slow", "switch_model", slow.promise)
		const command = { type: "terminal_operation", payload: { terminalOperation: "continue" } } as const
		queue.enqueue(
			{ commandId: "go on", ...command },
			() => true,
			async () => void ran.push("go on"),
		)
		await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS * 10)
		expect(ran).toEqual(["slow"])
		slow.resolve()
		await settle()
		expect(ran).toEqual(["slow", "go on"])
	})

	describe("arrive", () => {
		const open = (taskId: string) => ({ taskId })

		it("tells the batches that wait which task replaced the one that was open when they arrived", () => {
			add("slow", "start_task", deferred().promise)
			const first = queue.arrive(open("x"))
			const sameTask = queue.arrive(open("x"))
			const noTask = queue.arrive(undefined)
			const openedByUser = queue.arrive(open("y"))
			first.replacing()("a")
			expect([first, sameTask, noTask, openedByUser].map((arrival) => arrival.openTaskId)).toEqual([
				"a",
				"a",
				"a",
				"y",
			])
			sameTask.replacing()("b")
			expect(noTask.openTaskId).toBe("b")
		})

		it("gives the new task only the batches that arrived before it opened", () => {
			add("slow", "resume_task", deferred().promise)
			queue.onTaskOpened("before")
			const first = queue.arrive(open("x"))
			const report = first.replacing()
			const justBefore = queue.arrive(open("x"))
			const beforeItOpened = queue.arrive(undefined)
			queue.onTaskOpened("a")
			const onIt = queue.arrive(open("a"))
			const afterItClosed = queue.arrive(undefined)
			queue.onTaskOpened("x")
			const wentBack = queue.arrive(open("x"))
			report("a")
			const arrivals = [first, justBefore, beforeItOpened, onIt, afterItClosed, wentBack]
			expect(arrivals.map((arrival) => arrival.openTaskId)).toEqual(["a", "a", "a", "a", undefined, "x"])
		})

		it("keeps a batch that arrived after the new task closed out of it, also when the next session replaces a task", () => {
			add("slow", "start_task", deferred().promise)
			const first = queue.arrive(open("x"))
			const report = first.replacing()
			queue.onTaskOpened("a")
			const afterItClosed = queue.arrive(undefined)
			queue.reset()
			const reportNext = queue.arrive(open("y")).replacing()
			report("a")
			expect([first, afterItClosed].map((arrival) => arrival.openTaskId)).toEqual(["a", undefined])
			reportNext("b")
			expect([first, afterItClosed].map((arrival) => arrival.openTaskId)).toEqual(["a", undefined])
		})

		it.each([
			{ name: "follows two replacements when the newer one ends first", older: "b", expected: "c" },
			{ name: "does not follow a replacement that opened no task", older: undefined, expected: "a" },
		])("$name", async ({ older, expected }) => {
			const command = { commandId: "waits", type: "start_task" } as const
			add("slow", "resume_task", deferred().promise)
			await settle()
			const reportOlder = queue.arrive(open("a")).replacing()
			queue.arrivalOf(command, queue.arrive(open("a")))
			queue.onTaskOpened("b")
			const onceOpen = queue.arrive(undefined)
			const wentBack = queue.arrive(open("a"))
			if (!older) reportOlder(undefined)
			queue.reset()
			const newer = queue.arrive(open("b")).replacing()
			const waits = queue.arrivalOf(command, queue.arrive(open("b")))
			queue.onTaskOpened("c")
			newer("c")
			expect(waits.openTaskId).toBe(expected)
			if (older) reportOlder(older)
			expect(waits.openTaskId).toBe(expected)
			// Those arrived after the older one had opened its task, so they were meant for what was open then.
			expect([onceOpen, wentBack].map((arrival) => arrival.openTaskId)).toEqual([undefined, "a"])
		})

		it.each(["bcd", "bdc", "cbd", "cdb", "dbc", "dcb"])(
			"follows three overlapping replacements that end in the order %s",
			async (order) => {
				const command = { commandId: "waits", type: "start_task" } as const
				add("slow", "resume_task", deferred().promise)
				await settle()
				const reports = new Map<string, (taskId: string) => void>()
				let waits = queue.arrivalOf(command, queue.arrive(open("a")))
				const batches = []
				for (const [from, to] of ["ab", "bc", "cd"] as const) {
					reports.set(to!, queue.arrive(open(from!)).replacing())
					waits = queue.arrivalOf(command, queue.arrive(open(from!)))
					queue.onTaskOpened(to!)
					batches.push(queue.arrive(open("a")))
					queue.reset()
				}
				for (const taskId of order) {
					reports.get(taskId)!(taskId)
					if (taskId === "d") expect(waits.openTaskId).toBe("d")
				}
				expect(waits.openTaskId).toBe("d")
				// The user had gone back to the first task before these arrived.
				expect(batches.map((batch) => batch.openTaskId)).toEqual(["a", "a", "a"])
			},
		)

		it("changes what a command keeps only for the replacements that had begun by then", () => {
			add("slow", "resume_task", deferred().promise)
			const report = queue.arrive(open("x")).replacing()
			const batch = queue.arrive(open("x"))
			const kept = batch.keep()
			expect(kept.openTaskId).toBe("x")
			report("a")
			expect([batch.openTaskId, kept.openTaskId]).toEqual(["a", "a"])
			batch.replacing()("b")
			expect([batch.openTaskId, kept.openTaskId]).toEqual(["b", "a"])
		})

		it.each(["start_task", "resume_task"] as const)(
			"keeps a %s that is delivered again in a later session to what was open at first",
			(type) => {
				const command = { commandId: "again", type }
				const first = queue.arrive(open("x"))
				expect(queue.arrivalOf(command, first)).toBe(first)
				queue.reset()
				add("slow", "message", deferred().promise)
				const batch = queue.arrive(open("y"))
				const again = queue.arrivalOf(command, batch)
				expect([again.openTaskId, batch.openTaskId]).toEqual(["x", "y"])
				// It still hears which task an earlier command of its own session opens.
				queue.arrive(open("x")).replacing()("z")
				expect(again.openTaskId).toBe("z")
				// So does its delivery in the session after that.
				queue.reset()
				expect(queue.arrivalOf(command, queue.arrive(open("z"))).openTaskId).toBe("z")
			},
		)

		it("tells a start that was delivered again which task a start of the ended session opened", () => {
			const command = { commandId: "again", type: "start_task" } as const
			add("slow", "start_task", deferred().promise)
			const opened = queue.arrive(open("x")).replacing()
			queue.arrivalOf(command, queue.arrive(open("x")))
			queue.onTaskOpened("z")
			queue.reset()
			const batch = queue.arrive(open("z"))
			const again = queue.arrivalOf(command, batch)
			opened("z")
			expect(again.openTaskId).toBe("z")
		})

		it("remembers that no task was open at first, and lets other commands go by their own batch", () => {
			const start = { commandId: "start", type: "start_task" } as const
			const mode = { commandId: "mode", type: "switch_mode" } as const
			const first = queue.arrive(undefined)
			queue.arrivalOf(start, first)
			queue.arrivalOf(mode, first)
			queue.reset()
			const batch = queue.arrive(open("y"))
			expect(queue.arrivalOf(start, batch).openTaskId).toBeUndefined()
			expect(queue.arrivalOf(mode, batch)).toBe(batch)
		})

		it("forgets the batches of an ended session, and those whose commands have all run", async () => {
			const slow = deferred()
			add("slow", "start_task", slow.promise)
			await settle()
			expect(ran).toEqual(["slow"])
			const before = queue.arrive(open("x"))
			queue.reset()
			const next = queue.arrive(open("x"))
			before.replacing()("a")
			expect(next.openTaskId).toBe("x")
			next.replacing()("b")
			expect(next.openTaskId).toBe("b")
			slow.resolve()

			const idle = new RemoteCommandQueue(log)
			for (const id of ["1", "2", "3"]) idle.arrive(open(id))
			expect(idle["arrivals"]).toHaveLength(1)
			idle.enqueue(
				{ commandId: "waits", type: "message" },
				() => true,
				() => new Promise(() => {}),
			)
			idle.arrive(open("x"), 0)
			expect(idle["arrivals"]).toHaveLength(1)
			idle.arrive(open("x"), 2)
			expect(idle["arrivals"]).toHaveLength(2)
		})
	})

	it("runs a stop right after a quick command and leaves no timer behind", async () => {
		const quick = deferred()
		add("quick", "message", quick.promise)
		add("stop", "cancel_task")
		await settle()
		expect(ran).toEqual(["quick"])
		quick.resolve()
		await settle()
		expect(ran).toEqual(["quick", "stop"])
		expect(vi.getTimerCount()).toBe(0)
	})

	it("keeps a later command waiting for the slow one that a stop passed", async () => {
		const slow = deferred()
		add("slow", "message", slow.promise)
		add("stop", "cancel_task")
		add("later")
		await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS)
		expect(ran).toEqual(["slow", "stop"])
		slow.resolve()
		await settle()
		expect(ran).toEqual(["slow", "stop", "later"])
	})

	it("logs a command that fails and goes on with the next", async () => {
		const failing = deferred()
		add("a", "switch_mode", failing.promise)
		add("b")
		failing.reject(new Error("no such mode"))
		await settle()
		expect(ran).toEqual(["a", "b"])
		expect(log).toHaveBeenCalledExactlyOnceWith(
			"[ZooRemoteControl] command switch_mode failed: Error: no such mode",
		)
	})

	it("does not run a command whose session ended while it waited", async () => {
		const first = deferred()
		let current = true
		add("a", "message", first.promise)
		add("b", "message", undefined, () => current)
		current = false
		first.resolve()
		await settle()
		expect(ran).toEqual(["a"])
	})

	it("does not let an ended session hold up or refuse a command of the next one", async () => {
		add("slow", "message", deferred().promise)
		add("waiting", "message", undefined, () => false)
		await settle()
		queue.reset()
		add("waiting")
		await settle()
		expect(ran).toEqual(["slow", "waiting"])
	})

	it("does not run a command again in the next session while it still runs", async () => {
		add("slow", "message", deferred().promise)
		await settle()
		queue.reset()
		add("slow")
		await settle()
		expect(ran).toEqual(["slow"])
	})
})
