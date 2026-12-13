import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { HistoryItem, PendingTaskAction } from "@roo-code/types"

import { TaskHistoryStore } from "../TaskHistoryStore"
import { GlobalFileNames } from "../../../shared/globalFileNames"
import { deleteJsonFile } from "../../../utils/jsonFileRecovery"

// These tests are the production replay of the DurableRecovery spec witness.
// Each test fails on the unfixed code for one named reason.
vi.mock("../../../utils/storage", () => ({
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
}))

vi.mock("../../../utils/jsonFileRecovery", async () => {
	const actual = await vi.importActual<typeof import("../../../utils/jsonFileRecovery")>(
		"../../../utils/jsonFileRecovery",
	)
	return { ...actual, deleteJsonFile: vi.fn(actual.deleteJsonFile) }
})

function makeItem(overrides: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id: `task-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
		number: 1,
		ts: Date.now(),
		task: "Test task",
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
		workspace: "/test/workspace",
		...overrides,
	}
}

function rejectedCreateSubtask(actionId: string): PendingTaskAction {
	return {
		kind: "create_subtask",
		actionId,
		approvalText: "approve delegation",
		mode: "code",
		message: "do work",
		todos: [],
	}
}

describe("durable recovery (issue 1690)", () => {
	let storagePath: string
	let stores: TaskHistoryStore[]

	beforeEach(async () => {
		storagePath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "task-history-durable-recovery-")))
		stores = []
	})

	afterEach(async () => {
		for (const store of stores) {
			store.dispose()
		}
		await fs.rm(storagePath, { recursive: true, force: true }).catch(() => {})
		vi.restoreAllMocks()
	})

	function createStore(onWrite?: (items: HistoryItem[]) => Promise<void>): TaskHistoryStore {
		const store = new TaskHistoryStore(storagePath, { onWrite })
		stores.push(store)
		return store
	}

	function taskFile(taskId: string): string {
		return path.join(storagePath, "tasks", taskId, GlobalFileNames.historyItem)
	}

	async function readDisk(taskId: string): Promise<HistoryItem> {
		return JSON.parse(await fs.readFile(taskFile(taskId), "utf8")) as HistoryItem
	}

	it("atomicUpdatePair rolls the first write back when the second write fails", async () => {
		const store = createStore()
		await store.initialize()
		const child = makeItem({ id: "pair-child", status: "active", ts: 1000 })
		const parent = makeItem({ id: "pair-parent", status: "delegated", ts: 2000, awaitingChildId: "pair-child" })
		await store.upsert(child)
		await store.upsert(parent)

		let writes = 0
		const internals = store as unknown as {
			writeTaskFile: (item: HistoryItem, delta?: Partial<HistoryItem>) => Promise<HistoryItem>
		}
		const original = internals.writeTaskFile.bind(store)
		vi.spyOn(internals, "writeTaskFile").mockImplementation(async (item, delta) => {
			writes++
			if (writes === 2) {
				throw new Error("second write failed")
			}
			return original(item, delta)
		})

		await expect(
			store.atomicUpdatePair(
				"pair-child",
				"pair-parent",
				(c) => ({ ...c, status: "completed" as const }),
				(p) => ({ ...p, status: "active" as const, awaitingChildId: undefined }),
			),
		).rejects.toThrow("second write failed")

		expect((await readDisk("pair-child")).status).toBe("active")
		expect((await readDisk("pair-parent")).status).toBe("delegated")
		expect(store.get("pair-child")?.status).toBe("active")
		expect(store.get("pair-parent")?.status).toBe("delegated")
	})

	it("atomicUpdatePair keeps the durable first state when the rollback write also fails", async () => {
		const store = createStore()
		await store.initialize()
		const child = makeItem({ id: "rollback-child", status: "active", ts: 1000 })
		const parent = makeItem({
			id: "rollback-parent",
			status: "delegated",
			ts: 2000,
			awaitingChildId: "rollback-child",
		})
		await store.upsert(child)
		await store.upsert(parent)

		let writes = 0
		const internals = store as unknown as {
			writeTaskFile: (item: HistoryItem, delta?: Partial<HistoryItem>) => Promise<HistoryItem>
		}
		const original = internals.writeTaskFile.bind(store)
		vi.spyOn(internals, "writeTaskFile").mockImplementation(async (item, delta) => {
			writes++
			if (writes === 2 || writes === 3) {
				throw new Error(writes === 2 ? "second write failed" : "rollback write failed")
			}
			return original(item, delta)
		})

		await expect(
			store.atomicUpdatePair(
				"rollback-child",
				"rollback-parent",
				(c) => ({ ...c, status: "completed" as const }),
				(p) => ({ ...p, status: "active" as const, awaitingChildId: undefined }),
			),
		).rejects.toThrow("second write failed")

		// The rollback failed, so the cache pins the durable first state.
		expect((await readDisk("rollback-child")).status).toBe("completed")
		expect(store.get("rollback-child")?.status).toBe("completed")
		expect(store.get("rollback-parent")?.status).toBe("delegated")
	})

	it("atomicUpdatePair completes both writes on retry after a partial failure", async () => {
		const store = createStore()
		await store.initialize()
		const child = makeItem({ id: "retry-child", status: "active", ts: 1000 })
		const parent = makeItem({ id: "retry-parent", status: "delegated", ts: 2000, awaitingChildId: "retry-child" })
		await store.upsert(child)
		await store.upsert(parent)

		let writes = 0
		const internals = store as unknown as {
			writeTaskFile: (item: HistoryItem, delta?: Partial<HistoryItem>) => Promise<HistoryItem>
		}
		const original = internals.writeTaskFile.bind(store)
		vi.spyOn(internals, "writeTaskFile").mockImplementation(async (item, delta) => {
			writes++
			if (writes === 2) {
				throw new Error("second write failed")
			}
			return original(item, delta)
		})

		const applyPair = () =>
			store.atomicUpdatePair(
				"retry-child",
				"retry-parent",
				(c) => ({ ...c, status: "completed" as const }),
				(p) => ({ ...p, status: "active" as const, awaitingChildId: undefined }),
			)

		await expect(applyPair()).rejects.toThrow("second write failed")
		await applyPair()

		expect((await readDisk("retry-child")).status).toBe("completed")
		expect((await readDisk("retry-parent")).status).toBe("active")
		expect(store.get("retry-child")?.status).toBe("completed")
		expect(store.get("retry-parent")?.status).toBe("active")
	})

	it("dispose settles only after queued writes finish", async () => {
		let releaseWrite: (() => void) | undefined
		let gateOpen = false
		let writeFinished = false
		const store = createStore(async () => {
			await new Promise<void>((resolve) => {
				releaseWrite = resolve
				if (gateOpen) {
					resolve()
				}
			})
			writeFinished = true
		})
		await store.initialize()
		const upsertPromise = store.upsert(makeItem({ id: "dispose-task", status: "active" }))
		let disposed = false
		const disposePromise = store.dispose().then(() => {
			disposed = true
		})

		// The write is queued. Disposal must wait for the queued write.
		await Promise.resolve()
		await Promise.resolve()
		expect(writeFinished).toBe(false)
		expect(disposed).toBe(false)

		gateOpen = true
		releaseWrite?.()
		await upsertPromise
		await disposePromise
		expect(writeFinished).toBe(true)
		expect(disposed).toBe(true)
		expect((await readDisk("dispose-task")).id).toBe("dispose-task")
	})

	it("delete reports failure and keeps the record when the unlink fails", async () => {
		vi.mocked(deleteJsonFile).mockRejectedValueOnce(
			Object.assign(new Error("permission denied"), { code: "EACCES" }),
		)
		const store = createStore()
		await store.initialize()
		await store.upsert(makeItem({ id: "delete-task", status: "active" }))

		await expect(store.delete("delete-task")).rejects.toThrow("Failed to delete task history")
		expect(store.get("delete-task")).toBeDefined()
		expect((await readDisk("delete-task")).id).toBe("delete-task")
	})

	it("startup reconciliation settles a rejected create_subtask action on an interrupted task", async () => {
		const seed = createStore()
		await seed.initialize()
		await seed.upsert(
			makeItem({
				id: "startup-task",
				status: "interrupted",
				pendingAction: rejectedCreateSubtask("action-startup"),
			}),
		)
		await seed.dispose()

		const restarted = createStore()
		await restarted.initialize()

		const record = restarted.get("startup-task")
		expect(record?.status).toBe("interrupted")
		expect(record?.pendingAction).toBeUndefined()
		expect((await readDisk("startup-task")).pendingAction).toBeUndefined()
	})

	it("settlement write failure keeps the pending action for bounded replay", async () => {
		const store = createStore()
		await store.initialize()
		await store.upsert(
			makeItem({
				id: "settle-task",
				status: "interrupted",
				pendingAction: rejectedCreateSubtask("action-settle"),
			}),
		)

		const internals2 = store as unknown as {
			clearPendingActionLocked: (taskId: string, actionId: string) => Promise<HistoryItem>
		}
		vi.spyOn(internals2, "clearPendingActionLocked").mockRejectedValueOnce(new Error("disk full"))

		await expect(store.settleRejectedPendingActionIfPresent("settle-task")).rejects.toThrow("disk full")

		const record = store.get("settle-task")
		expect(record?.pendingAction?.actionId).toBe("action-settle")
		expect(record?.pendingActionAttempts).toBe(1)
		expect((await readDisk("settle-task")).pendingActionAttempts).toBe(1)

		// The bound stops a second settlement attempt on this record.
		await store.settleRejectedPendingActionIfPresent("settle-task")
		expect(store.get("settle-task")?.pendingAction?.actionId).toBe("action-settle")
		expect(store.get("settle-task")?.pendingActionAttempts).toBe(1)
	})

	it("the settlement bound survives a restart through the canonical schema", async () => {
		const seed = createStore()
		await seed.initialize()
		await seed.upsert(
			makeItem({
				id: "bound-task",
				status: "interrupted",
				pendingAction: rejectedCreateSubtask("action-bound"),
				pendingActionAttempts: 1,
			}),
		)
		await seed.dispose()

		const restarted = createStore()
		await restarted.initialize()

		const record = restarted.get("bound-task")
		expect(record?.pendingAction?.actionId).toBe("action-bound")
		expect(record?.pendingActionAttempts).toBe(1)
	})
})
