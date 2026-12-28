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

	it("keeps nothing of the commands that have run", async () => {
		add("a")
		add("b")
		await settle()
		expect(await (queue as unknown as { done: Promise<unknown> }).done).toBeUndefined()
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

	it.each(["terminal_operation", "cancel_task", "end_remote_session"] as const)(
		"lets %s pass a slow command, but only after a short wait",
		async (type) => {
			add("slow", "message", deferred().promise)
			add("stop", type)
			await vi.advanceTimersByTimeAsync(STOP_COMMAND_MAX_WAIT_MS - 1)
			expect(ran).toEqual(["slow"])
			await vi.advanceTimersByTimeAsync(1)
			expect(ran).toEqual(["slow", "stop"])
		},
	)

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
