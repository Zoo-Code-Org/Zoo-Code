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
		await new TaskModeSwitches().begin("task", "architect", "ask")(store)
		expect(store.get("task")).toEqual({ mode: "ask", tokens: 7 })
	})

	it("keeps a mode that something else stored before the undo, or while the undo waited", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("debug")
		await switches.begin("task", "architect", "ask")(store)
		expect(store.atomicReadAndUpdate).not.toHaveBeenCalled()

		store.items.set("task", { mode: "architect", tokens: 7 })
		const update = store.atomicReadAndUpdate.getMockImplementation()!
		store.atomicReadAndUpdate.mockImplementationOnce(async (taskId, updater) => {
			store.items.set("task", { mode: "debug", tokens: 8 })
			await update(taskId, updater)
		})
		await switches.begin("task", "architect", "ask")(store)
		expect(store.get("task")).toEqual({ mode: "debug", tokens: 8 })
	})

	it("does not bring back a deleted task", async () => {
		const store = storeWith("architect")
		store.items.delete("task")
		await new TaskModeSwitches().begin("task", "architect", "ask")(store)
		expect(store.atomicReadAndUpdate).not.toHaveBeenCalled()
	})

	it("says which mode the task keeps when the undo fails", async () => {
		const store = storeWith("architect")
		store.atomicReadAndUpdate.mockRejectedValueOnce(new Error("disk full"))
		await expect(new TaskModeSwitches().begin("task", "architect", "ask")(store)).rejects.toThrow(
			"The refused task keeps 'architect': Error: disk full",
		)
	})

	it("keeps the mode of a later switch that was stored, also when it is the same mode", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		const undoRefused = switches.begin("task", "architect", "ask")
		switches.begin("task", "architect", "architect")
		switches.settle("task")
		await undoRefused(store)
		expect(store.get("task")?.mode).toBe("architect")
	})

	it.each(["refused", "later"])("goes back to before both switches when the %s one ends first", async (first) => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		const undoRefused = switches.begin("task", "architect", "ask")
		const undoLater = switches.begin("task", "debug", "architect")
		const [undoFirst, undoLast] = first === "refused" ? [undoRefused, undoLater] : [undoLater, undoRefused]
		await undoFirst(store)
		expect(store.get("task")?.mode).toBe("architect")
		await undoLast(store)
		expect(store.get("task")?.mode).toBe("ask")
	})

	it("does not mix up tasks, or a new switch with settled ones", async () => {
		const switches = new TaskModeSwitches()
		const store = storeWith("architect")
		switches.begin("other", "architect", "code")
		switches.begin("task", "debug", "ask")
		switches.settle("task")
		await switches.begin("task", "architect", "debug")(store)
		expect(store.get("task")?.mode).toBe("debug")
	})
})
