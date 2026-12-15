import { SubagentManager, nextAgentState } from "../manager"

const owner = { taskId: "parent" }
function setup(limit = 2) {
	const manager = new SubagentManager()
	manager.configure(true, limit)
	return manager
}

describe("SubagentManager", () => {
	it("bounds shutdown without cancelling a delayed write or reopening the manager", async () => {
		vi.useFakeTimers()
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		let finish!: () => void
		const write = new Promise<void>((resolve) => {
			finish = resolve
		})
		try {
			const manager = setup()
			const task = { ...owner, persistSubagentResult: () => write }
			manager.spawn(task, "a", "first", async () => "late", { type: "ask", ask: "tool", ts: 1 })
			const closed = vi.fn()
			const shutdown = manager.shutdown().then(closed)
			await vi.advanceTimersByTimeAsync(1999)
			expect(closed).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1)
			await shutdown
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("pending"), 1)
			expect(manager["pendingWrites"].size).toBe(1)
			manager.dispose()
			manager.configure(true)
			expect(() => manager.spawn(task, "b", "second", async () => "blocked")).toThrow("shutting down")
			finish()
			await manager.flushResults()
			expect(manager["pendingWrites"].size).toBe(0)
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			finish()
			warn.mockRestore()
			vi.useRealTimers()
		}
	})

	it("retains partial output and reports failures separately", async () => {
		const manager = setup()
		const id = manager.spawn(owner, "a", "first", async (_, report) => {
			report({ output: "partial" })
			throw new Error("failed")
		})
		const result = await manager.wait(owner, [id], "all", 100)
		expect(result.agents[0]).toMatchObject({ state: "failed", error: "failed", output: "partial" })
	})
	it("identifies the run timeout separately from a user stop", async () => {
		vi.useFakeTimers()
		try {
			const manager = setup()
			const id = manager.spawn(
				owner,
				"a",
				"first",
				(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("late"))),
			)
			await vi.advanceTimersByTimeAsync(600000)
			expect(manager.status(owner, [id])[0]).toMatchObject({ state: "cancelled", stopReason: "timeout" })
		} finally {
			vi.useRealTimers()
		}
	})

	it("shares capacity between parents and waits for cleanup before admitting a queued run", async () => {
		const manager = setup()
		const other = { ...owner }
		let finish!: (answer: string) => void
		const first = manager.spawn(
			owner,
			"a",
			"first",
			() =>
				new Promise((resolve) => {
					finish = resolve
				}),
		)
		const second = manager.spawn(other, "b", "second", async () => "second")
		const third = manager.spawn(owner, "c", "third", async () => "third")
		expect(manager.snapshots().map((run) => run.state)).toEqual(["running", "running", "queued"])
		expect(manager.stop(first, owner).state).toBe("stopping")
		expect(manager.status(owner, [third])[0].state).toBe("queued")
		expect(() => manager.stop(second, owner)).toThrow()
		await expect(manager.wait(owner, [second], "all", 10)).rejects.toThrow()
		const waiting = manager.wait(owner, [first, third], "all", 1000)
		finish("late answer")
		const { agents, timedOut } = await waiting
		expect(timedOut).toBe(false)
		expect(agents.map((run) => [run.state, run.output])).toEqual([
			["cancelled", ""],
			["succeeded", "third"],
		])
	})
	it("keeps work alive after a timeout and cancels a queued run without starting it", async () => {
		const manager = setup(1)
		const first = manager.spawn(
			owner,
			"a",
			"first",
			(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve("late"))),
		)
		const worker = vi.fn(async () => "never")
		const second = manager.spawn(owner, "b", "second", worker)
		expect(manager.spawn(owner, "b", "again", worker)).toBe(second)
		expect((await manager.wait(owner, [first], "any", 1)).timedOut).toBe(true)
		manager.stop(second, owner)
		expect((await manager.wait(owner, [first, second], "any", 10)).timedOut).toBe(false)
		manager.configure(false)
		expect((await manager.wait(owner, [first], "all", 100)).agents[0].state).toBe("cancelled")
		expect(worker).not.toHaveBeenCalled()
		expect(() => manager.spawn(owner, "c", "disabled", worker)).toThrow()
	})
	it("keeps active runs after a limit reduction and cancels only the released owner", async () => {
		const manager = setup()
		const other = { ...owner }
		const worker = (signal: AbortSignal) =>
			new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("cancelled")))
		const a = manager.spawn(owner, "a", "a", worker)
		const b = manager.spawn(other, "b", "b", worker)
		const start = vi.fn(async () => "answer")
		const c = manager.spawn(other, "c", "c", start)
		manager.configure(true, 1)
		const waiting = manager.wait(owner, [a], "all", 10000)
		manager.release(owner)
		await waiting
		expect(manager.status(other, [b])[0].state).toBe("running")
		expect(start).not.toHaveBeenCalled()
		manager.stop(b, other)
		const result = await manager.wait(other, [b, c], "all", 1000)
		expect(result.agents.map((run) => run.state)).toEqual(["cancelled", "succeeded"])
	})

	it("drains on a limit increase and releases capacity on failure", async () => {
		const manager = setup(1)
		const a = manager.spawn(owner, "a", "first", async () => {
			throw new Error("failed")
		})
		const b = manager.spawn(owner, "b", "second", async () => "ok")
		manager.configure(true, 2)
		expect(manager.status(owner, [b])[0].state).toBe("running")
		expect((await manager.wait(owner, [a, b], "all", 100)).agents.map((run) => run.state)).toEqual([
			"failed",
			"succeeded",
		])
		manager.release(owner)
		expect(manager.status(owner)).toEqual([])
	})
	it("keeps terminal states stable across all short stop and completion races", () => {
		const events = ["start", "stop", "success", "failure"] as const
		const seen = new Set<string>()
		function explore(state: ReturnType<typeof nextAgentState>, depth: number) {
			seen.add(state)
			if (!depth) return
			for (const event of events) {
				const next = nextAgentState(state, event)
				if (["succeeded", "failed", "cancelled"].includes(state)) expect(next).toBe(state)
				if (state === "stopping") expect(["stopping", "cancelled"]).toContain(next)
				explore(next, depth - 1)
			}
		}
		explore("queued", 4)
		expect(seen.size).toBe(6)
	})
})
