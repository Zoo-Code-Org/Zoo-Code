import { SubagentManager } from "../manager"

const actions = ["stop", "release", "finish", "disable", "raise"] as const
type Action = (typeof actions)[number]

function* schedules(rest: readonly Action[]): Generator<Action[]> {
	if (!rest.length) yield []
	for (const action of rest) {
		for (const tail of schedules(rest.filter((next) => next !== action))) yield [action, ...tail]
	}
}

// Compare every ordering with an independent two-owner model. The first worker
// holds its permit until finish, even when its owner releases it.
it("checks admission, cancellation and waiter cleanup across 120 schedules", async () => {
	let checked = 0
	for (const schedule of schedules(actions)) {
		const manager = new SubagentManager()
		manager.configure(true, 1)
		const owner = { taskId: "a" }
		const other = { taskId: "b" }
		let finish!: (value: string) => void
		const first = manager.spawn(
			owner,
			"a",
			"a",
			() =>
				new Promise((resolve) => {
					finish = resolve
				}),
		)
		const worker = vi.fn(async () => "result")
		const second = manager.spawn(other, "b", "b", worker)
		const waiting = manager.wait(other, [second], "all", 1000)
		let admitted = false
		let cancelled = false
		let released = false
		let finished = false
		for (const action of schedule) {
			switch (action) {
				case "stop":
					if (!released) manager.stop(first, owner)
					break
				case "release":
					released = true
					manager.release(owner)
					break
				case "finish":
					finished = true
					finish("done")
					if (!cancelled) admitted = true
					break
				case "disable":
					manager.configure(false)
					if (!admitted) cancelled = true
					break
				case "raise":
					if (!cancelled) {
						manager.configure(true, 2)
						admitted = true
					}
					break
			}
			// Settle both the completion and the next queued worker.
			await Promise.resolve()
			await Promise.resolve()
			expect(worker.mock.calls.length, schedule.join(",")).toBe(Number(admitted))
			expect(manager["active"]).toBe(Number(!finished))
			expect(manager["listeners"].size).toBe(Number(!admitted && !cancelled))
		}
		expect((await waiting).agents[0].state).toBe(cancelled ? "cancelled" : "succeeded")
		manager.dispose()
		manager.configure(true, 2)
		expect(() => manager.spawn(other, "late", "late", worker), schedule.join(",")).toThrow("shutting down")
		expect(manager["enabled"]).toBe(false)
		expect(manager["active"]).toBe(0)
		checked++
	}
	expect(checked).toBe(120)
})
