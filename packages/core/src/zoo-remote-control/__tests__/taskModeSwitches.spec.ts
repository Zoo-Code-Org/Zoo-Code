import { TaskModeSwitches } from "../taskModeSwitches.js"

type Item = { mode?: string; tokens: number }

function storeWith(mode: string) {
	const items = new Map<string, Item>([["task", { mode, tokens: 7 }]])
	return {
		items,
		get: (taskId: string) => items.get(taskId),
		atomicReadAndUpdate: vi.fn(async (taskId: string, updater: (current: Item) => Item) => {
			const current = items.get(taskId)
			if (!current) throw new Error("not found")
			items.set(taskId, updater(current))
		}),
	}
}

describe("TaskModeSwitches", () => {
	it("puts back the mode from before a refused switch, and nothing else", async () => {
		const store = storeWith("architect")
		await new TaskModeSwitches().begin("task", "architect", "ask").undo(store)
		expect(store.get("task")).toEqual({ mode: "ask", tokens: 7 })
	})

	it("keeps a mode that something else stored before the undo, or while the undo waited", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("debug")
		await switches.begin("task", "architect", "ask").undo(store)
		expect(store.atomicReadAndUpdate).not.toHaveBeenCalled()

		store.items.set("task", { mode: "architect", tokens: 7 })
		const update = store.atomicReadAndUpdate.getMockImplementation()!
		store.atomicReadAndUpdate.mockImplementationOnce(async (taskId, updater) => {
			store.items.set("task", { mode: "debug", tokens: 8 })
			await update(taskId, updater)
		})
		await switches.begin("task", "architect", "ask").undo(store)
		expect(store.get("task")).toEqual({ mode: "debug", tokens: 8 })
	})

	it("does not bring back a deleted task", async () => {
		const store = storeWith("architect")
		store.items.delete("task")
		await new TaskModeSwitches().begin("task", "architect", "ask").undo(store)
		expect(store.atomicReadAndUpdate).not.toHaveBeenCalled()
	})

	it("says which mode the task keeps when the undo fails", async () => {
		const store = storeWith("architect")
		store.atomicReadAndUpdate.mockRejectedValueOnce(new Error("disk full"))
		await expect(new TaskModeSwitches().begin("task", "architect", "ask").undo(store)).rejects.toThrow(
			"The refused task keeps 'architect': Error: disk full",
		)
	})

	it("keeps the mode of a later switch that was stored, also when it is the same mode", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		const refused = switches.begin("task", "architect", "ask")
		expect(switches.begin("task", "architect", "architect").settle()).toBe(true)
		await refused.undo(store)
		expect(store.get("task")?.mode).toBe("architect")
	})

	it.each(["refused", "later"])("goes back to before both switches when the %s one ends first", async (first) => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		const both = [switches.begin("task", "architect", "ask"), switches.begin("task", "debug", "architect")]
		const [endsFirst, endsLast] = first === "refused" ? both : both.reverse()
		await endsFirst!.undo(store)
		expect(store.get("task")?.mode).toBe("architect")
		await endsLast!.undo(store)
		expect(store.get("task")?.mode).toBe("ask")
	})

	it("does not mix up tasks, or a new switch with settled ones", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		switches.begin("other", "architect", "code")
		switches.begin("task", "debug", "ask").settle()
		await switches.begin("task", "architect", "debug").undo(store)
		expect(store.get("task")?.mode).toBe("debug")
	})

	it("restores the mode from before both when a switch begins during the undo of another, and fails after it", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		const refused = switches.begin("task", "architect", "ask")
		const update = store.atomicReadAndUpdate.getMockImplementation()!
		let later!: ReturnType<typeof switches.begin>
		store.atomicReadAndUpdate.mockImplementationOnce(async (taskId, updater) => {
			later = switches.begin("task", "debug", store.get("task")?.mode)
			await update(taskId, updater)
		})
		await refused.undo(store)
		expect(store.get("task")?.mode).toBe("ask")
		store.items.set("task", { mode: "debug", tokens: 7 })
		await later.undo(store)
		expect(store.get("task")?.mode).toBe("ask")
	})

	it.each(["fails", "succeeds"])("replaces a mode whose undo failed when the next switch %s", async (end) => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		store.atomicReadAndUpdate.mockRejectedValueOnce(new Error("disk full"))
		await expect(switches.begin("task", "architect", "ask").undo(store)).rejects.toThrow("disk full")

		// The store of the next one fails as well, so the refused mode is still there.
		const next = switches.begin("task", "debug", "architect")
		if (end === "succeeds") {
			store.items.set("task", { mode: "debug", tokens: 7 })
			expect(next.settle()).toBe(true)
		} else await next.undo(store)
		expect(store.get("task")?.mode).toBe(end === "fails" ? "ask" : "debug")
	})

	// Each switch begins and stores its mode in one step, and ends later. The store runs one write at a time.
	describe("with three overlapping switches, in every order", () => {
		const orders: number[][] = []
		const extend = (order: number[], begun: number, open: number[]) => {
			if (order.length === 6) orders.push(order)
			if (begun < 3) extend([...order, begun], begun + 1, [...open, begun])
			for (const id of open) {
				extend(
					[...order, id],
					begun,
					open.filter((other) => other !== id),
				)
			}
		}
		extend([], 0, [])
		const modes = ["ask", "architect", "debug"]
		const choices = modes.flatMap((a) => modes.flatMap((b) => modes.map((c) => [a, b, c])))
		const results = [...Array(8).keys()].map((bits) => [0, 1, 2].map((id) => Boolean(bits & (1 << id))))

		it.each([{ waits: true }, { waits: false }])(
			"the task ends in the mode of the newest one that succeeded (every write is over before the next step: $waits)",
			async ({ waits }) => {
				expect(orders).toHaveLength(15)
				const wrong: unknown[] = []
				for (const order of orders)
					for (const chosen of choices)
						for (const succeeds of results) {
							const switches = new TaskModeSwitches()
							let item: Item = { mode: "ask", tokens: 7 }
							let queue = Promise.resolve()
							const write = (updater: (current: Item) => Item) =>
								(queue = queue.then(() => void (item = updater(item))))
							const store = {
								get: () => item,
								atomicReadAndUpdate: (_id: string, updater: (current: Item) => Item) => write(updater),
							}
							const begun: Array<ReturnType<typeof switches.begin>> = []
							const undos: Promise<void>[] = []
							let live = "ask"
							const stores: Promise<void>[] = []
							for (const id of order) {
								const mode = chosen[id]!
								if (!begun[id]) {
									begun[id] = switches.begin("task", mode, item.mode)
									stores[id] = write((current) => ({ ...current, mode }))
									if (waits) await stores[id]
									continue
								}
								// A switch ends only after its own mode is stored, but others can still wait for theirs.
								await stores[id]
								if (succeeds[id] && begun[id].settle()) live = mode
								else undos.push(begun[id].undo(store))
								if (waits) await Promise.all(undos)
							}
							await Promise.all(undos)
							await queue
							const newest = [2, 1, 0].find((id) => succeeds[id])
							const expected = newest === undefined ? "ask" : chosen[newest]
							if (item.mode !== expected || live !== expected || switches["tasks"].size > 0)
								wrong.push({ order, chosen, succeeds, stored: item.mode, live, expected })
						}
				expect(wrong.slice(0, 3)).toEqual([])
			},
		)
	})
})
