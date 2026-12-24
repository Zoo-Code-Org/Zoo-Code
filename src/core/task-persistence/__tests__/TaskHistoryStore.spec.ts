// pnpm --filter roo-cline test core/task-persistence/__tests__/TaskHistoryStore.spec.ts

import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"

import type { HistoryItem } from "@roo-code/types"

import { TaskHistoryStore, assertValidTransition } from "../TaskHistoryStore"
import { GlobalFileNames } from "../../../shared/globalFileNames"
import { ClineProvider } from "../../webview/ClineProvider"

vi.mock("../../../utils/storage", () => ({
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => {
		return defaultPath
	}),
}))

// Mock safeWriteJson to use plain fs writes (avoids proper-lockfile issues) but honor the merge
// callback the way production does, so a stale save exercises the real delta merge instead of a
// full overwrite of the file.
vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi
		.fn()
		.mockImplementation(
			async (
				filePath: string,
				data: unknown,
				options?: { merge?: (existing: unknown, incoming: unknown) => unknown },
			) => {
				await fs.mkdir(path.dirname(filePath), { recursive: true })
				if (options?.merge) {
					let existing: unknown = null
					try {
						const raw = await fs.readFile(filePath, "utf8")
						existing = JSON.parse(raw)
					} catch {
						// File does not exist or is corrupt
					}
					data = options.merge(existing, data)
				}
				await fs.writeFile(filePath, JSON.stringify(data, null, "\t"), "utf8")
			},
		),
}))

function makeHistoryItem(overrides: Partial<HistoryItem> = {}): HistoryItem {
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

describe("TaskHistoryStore", () => {
	let tmpDir: string
	let store: TaskHistoryStore

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-test-"))
		store = new TaskHistoryStore(tmpDir)
	})

	afterEach(async () => {
		store.dispose()
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
	})

	it.each(["", ".", "..", "../escape", "nested\\escape"])(
		"keeps an unsafe ID (%j) out of every storage entry point",
		async (id) => {
			await store.initialize()
			const outside = path.join(tmpDir, GlobalFileNames.historyItem)
			const tasksRootRecord = path.join(tmpDir, "tasks", GlobalFileNames.historyItem)
			await fs.writeFile(outside, "outside sentinel")
			await fs.writeFile(tasksRootRecord, "root sentinel")

			await expect(store.upsert(makeHistoryItem({ id }))).rejects.toThrow("Invalid task ID")
			await store.delete(id)
			await store.deleteMany([id])
			await store.invalidate(id)

			expect(await fs.readFile(outside, "utf8")).toBe("outside sentinel")
			expect(await fs.readFile(tasksRootRecord, "utf8")).toBe("root sentinel")
			expect(store.get(id)).toBeUndefined()
		},
	)

	describe("initialize()", () => {
		it("initializes from empty state (no index, no task dirs)", async () => {
			await store.initialize()
			expect(store.getAll()).toEqual([])
		})

		it("initializes from existing per-task files", async () => {
			const tasksDir = path.join(tmpDir, "tasks")
			await fs.mkdir(tasksDir, { recursive: true })

			const item1 = makeHistoryItem({ id: "task-1", ts: 1000 })
			const item2 = makeHistoryItem({ id: "task-2", ts: 2000 })

			await fs.mkdir(path.join(tasksDir, "task-1"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, "task-2"), { recursive: true })

			await fs.writeFile(path.join(tasksDir, "task-1", GlobalFileNames.historyItem), JSON.stringify(item1))
			await fs.writeFile(path.join(tasksDir, "task-2", GlobalFileNames.historyItem), JSON.stringify(item2))

			await store.initialize()

			expect(store.getAll()).toHaveLength(2)
			expect(store.get("task-1")).toBeDefined()
			expect(store.get("task-2")).toBeDefined()
		})
	})

	describe("get()", () => {
		it("returns undefined for non-existent task", async () => {
			await store.initialize()
			expect(store.get("non-existent")).toBeUndefined()
		})

		it("returns the item after upsert", async () => {
			await store.initialize()
			const item = makeHistoryItem({ id: "task-get" })
			await store.upsert(item)
			expect(store.get("task-get")).toMatchObject({ id: "task-get" })
		})
	})

	describe("pending action persistence", () => {
		it("persists set and clear operations across store reinitialization", async () => {
			await store.initialize()
			await store.upsert(makeHistoryItem({ id: "pending-action-task" }))
			const provider = { taskHistoryStore: store, recentTasksCache: undefined } as unknown as ClineProvider
			const pendingAction = {
				kind: "finish_subtask" as const,
				actionId: "finish-action",
				approvalText: JSON.stringify({ tool: "finishTask" }),
				parentTaskId: "parent-1",
				result: "Done",
			}

			await ClineProvider.prototype.setPendingTaskAction.call(provider, "pending-action-task", pendingAction)
			store.dispose()
			store = new TaskHistoryStore(tmpDir)
			await store.initialize()
			expect(store.get("pending-action-task")?.pendingAction).toEqual(pendingAction)

			const reloadedProvider = {
				taskHistoryStore: store,
				recentTasksCache: undefined,
			} as unknown as ClineProvider
			await expect(
				ClineProvider.prototype.clearPendingTaskAction.call(
					reloadedProvider,
					"pending-action-task",
					"finish-action",
				),
			).resolves.toBe(true)
			store.dispose()
			store = new TaskHistoryStore(tmpDir)
			await store.initialize()
			expect(store.get("pending-action-task")?.pendingAction).toBeUndefined()
		})
	})

	describe("getAll()", () => {
		it("returns items sorted by ts descending", async () => {
			await store.initialize()

			await store.upsert(makeHistoryItem({ id: "old", ts: 1000 }))
			await store.upsert(makeHistoryItem({ id: "mid", ts: 2000 }))
			await store.upsert(makeHistoryItem({ id: "new", ts: 3000 }))

			const all = store.getAll()
			expect(all).toHaveLength(3)
			expect(all[0].id).toBe("new")
			expect(all[1].id).toBe("mid")
			expect(all[2].id).toBe("old")
		})
	})

	describe("getByWorkspace()", () => {
		it("filters by workspace path", async () => {
			await store.initialize()

			await store.upsert(makeHistoryItem({ id: "ws-a-1", workspace: "/workspace-a" }))
			await store.upsert(makeHistoryItem({ id: "ws-a-2", workspace: "/workspace-a" }))
			await store.upsert(makeHistoryItem({ id: "ws-b-1", workspace: "/workspace-b" }))

			const wsA = store.getByWorkspace("/workspace-a")
			expect(wsA).toHaveLength(2)
			expect(wsA.every((item) => item.workspace === "/workspace-a")).toBe(true)

			const wsB = store.getByWorkspace("/workspace-b")
			expect(wsB).toHaveLength(1)
			expect(wsB[0].id).toBe("ws-b-1")
		})
	})

	describe("upsert()", () => {
		it("writes per-task file and updates cache", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "upsert-task" })
			const result = await store.upsert(item)

			// Cache should be updated
			expect(store.get("upsert-task")).toBeDefined()
			expect(result.length).toBe(1)

			// Per-task file should exist
			const filePath = path.join(tmpDir, "tasks", "upsert-task", GlobalFileNames.historyItem)
			const raw = await fs.readFile(filePath, "utf8")
			const written = JSON.parse(raw)
			expect(written.id).toBe("upsert-task")
		})

		it("preserves existing metadata on partial updates (delegation fields)", async () => {
			await store.initialize()

			const original = makeHistoryItem({
				id: "delegate-task",
				status: "delegated",
				delegatedToId: "child-1",
				awaitingChildId: "child-1",
				childIds: ["child-1"],
			})
			await store.upsert(original)

			// Partial update that doesn't include delegation fields
			const partialUpdate: HistoryItem = makeHistoryItem({
				id: "delegate-task",
				tokensIn: 500,
				tokensOut: 200,
			})
			await store.upsert(partialUpdate)

			const result = store.get("delegate-task")!
			expect(result.status).toBe("delegated")
			expect(result.delegatedToId).toBe("child-1")
			expect(result.awaitingChildId).toBe("child-1")
			expect(result.childIds).toEqual(["child-1"])
			expect(result.tokensIn).toBe(500)
			expect(result.tokensOut).toBe(200)
		})

		it("returns updated task history array", async () => {
			await store.initialize()

			const item1 = makeHistoryItem({ id: "item-1", ts: 1000 })
			const item2 = makeHistoryItem({ id: "item-2", ts: 2000 })

			await store.upsert(item1)
			const result = await store.upsert(item2)

			expect(result).toHaveLength(2)
			// Should be sorted by ts descending
			expect(result[0].id).toBe("item-2")
			expect(result[1].id).toBe("item-1")
		})
	})

	describe("delete()", () => {
		it("removes per-task file and updates cache", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "del-task" })
			await store.upsert(item)
			expect(store.get("del-task")).toBeDefined()

			await store.delete("del-task")
			expect(store.get("del-task")).toBeUndefined()
			expect(store.getAll()).toHaveLength(0)
		})

		it("handles deleting non-existent task gracefully", async () => {
			await store.initialize()
			await expect(store.delete("non-existent")).resolves.not.toThrow()
		})
	})

	describe("deleteMany()", () => {
		it("removes multiple tasks in batch", async () => {
			await store.initialize()

			await store.upsert(makeHistoryItem({ id: "batch-1" }))
			await store.upsert(makeHistoryItem({ id: "batch-2" }))
			await store.upsert(makeHistoryItem({ id: "batch-3" }))
			expect(store.getAll()).toHaveLength(3)

			await store.deleteMany(["batch-1", "batch-3"])
			expect(store.getAll()).toHaveLength(1)
			expect(store.get("batch-2")).toBeDefined()
		})
	})

	describe("reconcile()", () => {
		it("detects tasks on disk missing from index", async () => {
			await store.initialize()

			// Manually create a task directory with history_item.json
			const tasksDir = path.join(tmpDir, "tasks")
			const taskDir = path.join(tasksDir, "orphan-task")
			await fs.mkdir(taskDir, { recursive: true })

			const item = makeHistoryItem({ id: "orphan-task" })
			await fs.writeFile(path.join(taskDir, GlobalFileNames.historyItem), JSON.stringify(item))

			// Reconcile should pick it up
			await store.reconcile()

			expect(store.get("orphan-task")).toBeDefined()
			expect(store.get("orphan-task")!.id).toBe("orphan-task")
		})

		it("removes tasks from cache that no longer exist on disk", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "removed-task" })
			await store.upsert(item)
			expect(store.get("removed-task")).toBeDefined()

			// Remove the task directory from disk
			const taskDir = path.join(tmpDir, "tasks", "removed-task")
			await fs.rm(taskDir, { recursive: true, force: true })

			// Reconcile should remove it from cache
			await store.reconcile()

			expect(store.get("removed-task")).toBeUndefined()
		})

		it("publishes a peer record to the readers after a scan without re-basing the save baseline", async () => {
			await store.initialize()
			const peerUpdated = makeHistoryItem({ id: "peer-updated", ts: 5000, status: "active", tokensOut: 10 })
			const peerSecond = makeHistoryItem({ id: "peer-second", ts: 4000, status: "active", tokensOut: 20 })
			const unchanged = makeHistoryItem({ id: "unchanged", ts: 3000, status: "active", tokensOut: 30 })
			const otherWs = makeHistoryItem({ id: "other-ws", ts: 2000, workspace: "/other/workspace", tokensOut: 40 })
			await store.upsert(peerUpdated)
			await store.upsert(peerSecond)
			await store.upsert(unchanged)
			await store.upsert(otherWs)

			// Two second-host tasks are rewritten on disk; a third task and another workspace's task
			// stay at this host's records, so a complete-array assertion catches an omitted task.
			const updatedFile = path.join(tmpDir, "tasks", "peer-updated", GlobalFileNames.historyItem)
			const peerUpdatedView = { ...peerUpdated, status: "completed", completionResultSummary: "done over there" }
			await fs.writeFile(updatedFile, JSON.stringify(peerUpdatedView))
			const secondFile = path.join(tmpDir, "tasks", "peer-second", GlobalFileNames.historyItem)
			const peerSecondView = { ...peerSecond, mode: "architect" }
			await fs.writeFile(secondFile, JSON.stringify(peerSecondView))

			await store.reconcile()

			// The readers ClineProvider uses get the complete ordered arrays: every task is present,
			// both peer records are reported as the scan read them, and the order is ts descending.
			expect(store.getAll()).toEqual([peerUpdatedView, peerSecondView, unchanged, otherWs])
			expect(store.getByWorkspace("/test/workspace")).toEqual([peerUpdatedView, peerSecondView, unchanged])

			// The save baselines are a separate view: they still hold this host's own records, which is
			// what a save from a snapshot taken before the peer writes diffs against.
			expect(store["cache"].get("peer-updated")?.status).toBe("active")
			expect(store["cache"].get("peer-second")?.mode).toBeUndefined()

			// A write by this host is not shadowed by the peer view either: its delta carries only
			// tokensOut, so the merge keeps the peer's completion on disk.
			await store.upsert({ ...peerUpdated, tokensOut: 999 })
			expect(store.get("peer-updated")?.tokensOut).toBe(999)
			expect(store["cache"].get("peer-updated")?.tokensOut).toBe(999)
			const disk = JSON.parse(await fs.readFile(updatedFile, "utf8")) as HistoryItem
			expect(disk.status).toBe("completed")
			expect(disk.completionResultSummary).toBe("done over there")
			expect(disk.tokensOut).toBe(999)
		})

		it("drops the published record when a later scan finds the file equal to the baseline", async () => {
			await store.initialize()
			const peerReverted = makeHistoryItem({ id: "peer-reverted", ts: 5000, status: "active", tokensOut: 10 })
			const peerSecond = makeHistoryItem({ id: "peer-second", ts: 4000, status: "active", tokensOut: 20 })
			const otherWs = makeHistoryItem({ id: "other-ws", ts: 2000, workspace: "/other/workspace", tokensOut: 30 })
			await store.upsert(peerReverted)
			await store.upsert(peerSecond)
			await store.upsert(otherWs)

			const revertedFile = path.join(tmpDir, "tasks", "peer-reverted", GlobalFileNames.historyItem)
			const peerRecord = { ...peerReverted, status: "completed", completionResultSummary: "done over there" }
			await fs.writeFile(revertedFile, JSON.stringify(peerRecord))
			const secondFile = path.join(tmpDir, "tasks", "peer-second", GlobalFileNames.historyItem)
			await fs.writeFile(secondFile, JSON.stringify({ ...peerSecond, mode: "architect" }))
			await store.reconcile()
			expect(store.get("peer-reverted")?.status).toBe("completed")
			expect(store.get("peer-second")?.mode).toBe("architect")

			// The peer host rewrites one file back to this host's record. The next scan finds that file
			// equal to the baseline and retires its published view, while the second peer record stays
			// published. The revert carries an explicit timestamp so the scan is not skipped by the
			// per-file mtime guard.
			const stamp = new Date(Date.now() + 5000)
			await fs.writeFile(revertedFile, JSON.stringify(store["cache"].get("peer-reverted")))
			await fs.utimes(revertedFile, stamp, stamp)
			await store.reconcile()

			// Complete arrays again: the reverted task falls back to this host's record, the second peer
			// record is still the published one, and the other workspace's task never moved.
			const peerSecondView = { ...peerSecond, mode: "architect" }
			expect(store.getAll()).toEqual([peerReverted, peerSecondView, otherWs])
			expect(store.getByWorkspace("/test/workspace")).toEqual([peerReverted, peerSecondView])
			expect(store.get("peer-reverted")?.completionResultSummary).toBeUndefined()
		})

		it("lets a forced refresh re-base the record a plain scan had only published", async () => {
			await store.initialize()
			const mine = makeHistoryItem({ id: "peer-forced", status: "active", tokensOut: 10 })
			await store.upsert(mine)

			const taskFile = path.join(tmpDir, "tasks", "peer-forced", GlobalFileNames.historyItem)
			const peerRecord = { ...mine, status: "completed", completionResultSummary: "done over there" }
			await fs.writeFile(taskFile, JSON.stringify(peerRecord))

			await store.reconcile()
			expect(store.get("peer-forced")?.status).toBe("completed")
			expect(store["cache"].get("peer-forced")?.status).toBe("active")

			// A forced refresh is the caller asking for disk to become this host's view, so the
			// divergent record goes to the baseline instead of joining the published view.
			await store.reconcile({ forceRefresh: true })

			expect(store.get("peer-forced")?.status).toBe("completed")
			expect(store["cache"].get("peer-forced")?.status).toBe("completed")
			expect(store["cache"].get("peer-forced")?.completionResultSummary).toBe("done over there")
			expect(store.getAll().find((item) => item.id === "peer-forced")?.status).toBe("completed")
		})

		it("stops applying a published record to the list once this host writes its own", async () => {
			await store.initialize()
			const mine = makeHistoryItem({ id: "peer-list", status: "active", tokensOut: 10 })
			await store.upsert(mine)

			const taskFile = path.join(tmpDir, "tasks", "peer-list", GlobalFileNames.historyItem)
			const peerRecord = { ...mine, status: "completed", completionResultSummary: "done over there" }
			await fs.writeFile(taskFile, JSON.stringify(peerRecord))
			await store.reconcile()
			expect(store.getAll().find((item) => item.id === "peer-list")?.status).toBe("completed")

			// The published entry names this host's earlier record as its baseline. Once this host
			// writes, that entry must not put the peer record back over the list. The save's delta
			// omits status - the cache baseline still holds the value the caller sent - so the merge
			// keeps the disk value and the readers fall back to the written record.
			await store.upsert({ ...mine, status: "active", tokensOut: 42 })

			const listed = store.getAll().find((item) => item.id === "peer-list")
			expect(listed?.status).toBe("completed")
			expect(listed?.tokensOut).toBe(42)
			expect(listed?.completionResultSummary).toBe("done over there")
			const disk = JSON.parse(await fs.readFile(taskFile, "utf8")) as HistoryItem
			expect(disk.status).toBe("completed")
			expect(disk.tokensOut).toBe(42)
			expect(store["cache"].get("peer-list")?.tokensOut).toBe(42)
		})

		it("stops answering a single read from a published record once this host writes its own", async () => {
			await store.initialize()
			const mine = makeHistoryItem({ id: "peer-read", status: "active", tokensOut: 10 })
			await store.upsert(mine)

			const taskFile = path.join(tmpDir, "tasks", "peer-read", GlobalFileNames.historyItem)
			const peerRecord = { ...mine, status: "completed", completionResultSummary: "done over there" }
			await fs.writeFile(taskFile, JSON.stringify(peerRecord))
			await store.reconcile()
			expect(store.get("peer-read")?.status).toBe("completed")

			// Same rule as the list: the published entry applies only while its baseline is still the
			// record this host holds. The save's delta omits status - the cache baseline still holds
			// the value the caller sent - so the merge keeps the disk value and the readers fall back
			// to the written record.
			await store.upsert({ ...mine, status: "active", tokensOut: 42 })

			expect(store.get("peer-read")?.status).toBe("completed")
			expect(store.get("peer-read")?.tokensOut).toBe(42)
			const disk = JSON.parse(await fs.readFile(taskFile, "utf8")) as HistoryItem
			expect(disk.status).toBe("completed")
			expect(disk.tokensOut).toBe(42)
		})

		it("keeps a newer peer field when a save spreads the published record", async () => {
			await store.initialize()
			const actionA: NonNullable<HistoryItem["pendingAction"]> = {
				kind: "create_subtask",
				actionId: "action-a",
				approvalText: "{}",
				mode: "code",
				message: "action A",
				todos: [],
			}
			const actionB = { ...actionA, actionId: "action-b", message: "action B" }
			const actionC = { ...actionA, actionId: "action-c", message: "action C" }
			const mine = makeHistoryItem({
				id: "published-save",
				status: "active",
				pendingAction: actionA,
				tokensOut: 10,
			})
			await store.upsert(mine)

			// A scan publishes a record whose pending action the peer replaced.
			const taskFile = path.join(tmpDir, "tasks", "published-save", GlobalFileNames.historyItem)
			await fs.writeFile(taskFile, JSON.stringify({ ...mine, pendingAction: actionB }))
			await store.reconcile()
			expect(store.get("published-save")?.pendingAction).toEqual(actionB)

			// The peer writes a newer action after the scan published its record.
			await fs.writeFile(taskFile, JSON.stringify({ ...mine, pendingAction: actionC }))

			// The caller reads the published record, changes one unrelated field, and saves. The save
			// diffs the record it read, so pendingAction B must not ride the delta over C.
			const read = store.get("published-save")!
			await store.upsert({ ...read, tokensOut: 999 })

			const disk = JSON.parse(await fs.readFile(taskFile, "utf8")) as HistoryItem
			expect(disk.pendingAction).toEqual(actionC)
			expect(disk.tokensOut).toBe(999)
			expect(store.get("published-save")?.pendingAction).toEqual(actionC)
		})

		it("diffs a first save against the existing disk record", async () => {
			await store.initialize()
			const taskFile = path.join(tmpDir, "tasks", "first-save-disk", GlobalFileNames.historyItem)
			await fs.mkdir(path.dirname(taskFile), { recursive: true })
			await fs.writeFile(
				taskFile,
				JSON.stringify(makeHistoryItem({ id: "first-save-disk", status: "active", tokensOut: 7 })),
			)

			// A second instance with an empty cache has no baseline: its first save carries the
			// incoming fields as the delta, so a record already on disk must end up with the
			// caller's tokensOut instead of the old one. An empty delta would leave the old
			// record untouched and fail this row.
			const fresh = new TaskHistoryStore(tmpDir)
			await fresh.upsert(makeHistoryItem({ id: "first-save-disk", status: "active", tokensOut: 42 }))

			const disk = JSON.parse(await fs.readFile(taskFile, "utf8")) as HistoryItem
			expect(disk.tokensOut).toBe(42)
		})
	})

	describe("save against the reader view (lost-update defense)", () => {
		it("keeps a peer's post-scan fields when the caller saves one disputed change from get()", async () => {
			await store.initialize()
			const mine = makeHistoryItem({ id: "view-save", ts: 5000, status: "active", tokensOut: 10 })
			await store.upsert(mine)
			const taskFile = path.join(tmpDir, "tasks", "view-save", GlobalFileNames.historyItem)
			const peerView = { ...mine, tokensOut: 77, completionResultSummary: "peer summary" }
			await fs.writeFile(taskFile, JSON.stringify(peerView))
			await store.reconcile()
			expect(store.get("view-save")?.tokensOut).toBe(77)

			// The peer moves the record again after the scan: a save spread from get() must not
			// carry the scan-time peer values back over them.
			const peerAfter = { ...peerView, tokensOut: 88, completionResultSummary: "peer summary 2" }
			await fs.writeFile(taskFile, JSON.stringify(peerAfter))

			const held = store.get("view-save")!
			await store.upsert({ ...held, tokensOut: 12 })

			const disk = JSON.parse(await fs.readFile(taskFile, "utf-8"))
			expect(disk.tokensOut).toBe(12)
			expect(disk.completionResultSummary).toBe("peer summary 2")
		})

		it("keeps a peer's post-scan fields when the caller saves from getAll()", async () => {
			await store.initialize()
			const mine = makeHistoryItem({ id: "view-save-all", ts: 5000, status: "active", tokensOut: 10 })
			await store.upsert(mine)
			const taskFile = path.join(tmpDir, "tasks", "view-save-all", GlobalFileNames.historyItem)
			const peerView = { ...mine, tokensOut: 77, completionResultSummary: "peer summary" }
			await fs.writeFile(taskFile, JSON.stringify(peerView))
			await store.reconcile()
			expect(store.getAll()[0]?.tokensOut).toBe(77)

			const peerAfter = { ...peerView, tokensOut: 88, completionResultSummary: "peer summary 2" }
			await fs.writeFile(taskFile, JSON.stringify(peerAfter))

			const held = store.getAll().find((item) => item.id === "view-save-all")!
			await store.upsert({ ...held, tokensOut: 12 })

			const disk = JSON.parse(await fs.readFile(taskFile, "utf-8"))
			expect(disk.tokensOut).toBe(12)
			expect(disk.completionResultSummary).toBe("peer summary 2")
		})

		it("keeps the published record when a stale pre-publish snapshot saves a disputed key", async () => {
			await store.initialize()
			const mine = makeHistoryItem({ id: "stale-save", ts: 5000, status: "active", tokensOut: 10 })
			await store.upsert(mine)
			const stale = { ...mine, tokensOut: 12 }
			const taskFile = path.join(tmpDir, "tasks", "stale-save", GlobalFileNames.historyItem)
			const peerView = { ...mine, tokensOut: 77, completionResultSummary: "peer summary" }
			await fs.writeFile(taskFile, JSON.stringify(peerView))
			await store.reconcile()

			await store.upsert(stale)

			const disk = JSON.parse(await fs.readFile(taskFile, "utf-8"))
			expect(disk.tokensOut).toBe(12)
			expect(disk.completionResultSummary).toBe("peer summary")
		})
	})

	describe("refreshedRecords bookkeeping", () => {
		async function publishEntry(id: string, ts: number): Promise<void> {
			const mine = makeHistoryItem({ id, ts, status: "active", tokensOut: 10 })
			await store.upsert(mine)
			const taskFile = path.join(tmpDir, "tasks", id, GlobalFileNames.historyItem)
			await fs.writeFile(taskFile, JSON.stringify({ ...mine, tokensOut: 77 }))
			await store.reconcile()
			expect(store["refreshedRecords"].has(id)).toBe(true)
			expect(store.get(id)?.tokensOut).toBe(77)
		}

		it("drops the entry when the task is deleted", async () => {
			await store.initialize()
			await publishEntry("bk-delete", 5000)
			await store.delete("bk-delete")
			expect(store["refreshedRecords"].has("bk-delete")).toBe(false)
			expect(store.get("bk-delete")).toBeUndefined()
		})

		it("drops the entries when tasks are deleted in a batch", async () => {
			await store.initialize()
			await publishEntry("bk-batch-1", 5000)
			await publishEntry("bk-batch-2", 4000)
			await store.deleteMany(["bk-batch-1", "bk-batch-2"])
			expect(store["refreshedRecords"].has("bk-batch-1")).toBe(false)
			expect(store["refreshedRecords"].has("bk-batch-2")).toBe(false)
		})

		it("drops the entry when invalidate() retires the published record", async () => {
			await store.initialize()
			await publishEntry("bk-invalidate", 5000)
			await store.invalidate("bk-invalidate")
			expect(store["refreshedRecords"].has("bk-invalidate")).toBe(false)
			expect(store.get("bk-invalidate")?.tokensOut).toBe(77)
		})

		it("clears the map in invalidateAll()", async () => {
			await store.initialize()
			await publishEntry("bk-all-1", 5000)
			await publishEntry("bk-all-2", 4000)
			await store.invalidateAll()
			expect(store["refreshedRecords"].size).toBe(0)
		})

		it("drops the entry when a reconcile evicts the task from disk", async () => {
			await store.initialize()
			await publishEntry("bk-evict", 5000)
			await fs.rm(path.join(tmpDir, "tasks", "bk-evict"), { recursive: true, force: true })
			await store.reconcile()
			expect(store["refreshedRecords"].has("bk-evict")).toBe(false)
			expect(store.get("bk-evict")).toBeUndefined()
		})

		it("drops the entry when the auto-title settle finds the record missing", async () => {
			await store.initialize()
			await publishEntry("bk-settle", 5000)
			await fs.rm(path.join(tmpDir, "tasks", "bk-settle"), { recursive: true, force: true })
			const result = await store.setAutoTitleIfAbsent("bk-settle", "Title")
			expect(result.applied).toBe(false)
			expect(store["refreshedRecords"].has("bk-settle")).toBe(false)
			expect(store.get("bk-settle")).toBeUndefined()
		})
	})

	describe("concurrent upsert() calls are serialized", () => {
		it("serializes concurrent writes so no entries are lost", async () => {
			await store.initialize()

			// Fire 5 concurrent upserts
			const promises = Array.from({ length: 5 }, (_, i) =>
				store.upsert(makeHistoryItem({ id: `concurrent-${i}`, ts: 1000 + i })),
			)

			await Promise.all(promises)

			const all = store.getAll()
			expect(all).toHaveLength(5)
			const ids = all.map((h) => h.id)
			for (let i = 0; i < 5; i++) {
				expect(ids).toContain(`concurrent-${i}`)
			}
		})

		it("serializes interleaved upsert and delete", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "interleave-test", ts: 1000 })
			await store.upsert(item)

			// Concurrent update and delete of different items
			const promise1 = store.upsert(makeHistoryItem({ id: "survivor", ts: 2000 }))
			const promise2 = store.delete("interleave-test")

			await Promise.all([promise1, promise2])

			expect(store.get("interleave-test")).toBeUndefined()
			expect(store.get("survivor")).toBeDefined()
		})
	})

	describe("migrateFromGlobalState()", () => {
		it("migrates only safe IDs with existing task directories", async () => {
			await store.initialize()

			const tasksDir = path.join(tmpDir, "tasks")

			// Create task directories (simulating existing tasks)
			await fs.mkdir(path.join(tasksDir, "legacy-1"), { recursive: true })
			await fs.mkdir(path.join(tasksDir, "legacy-2"), { recursive: true })

			const items = [
				makeHistoryItem({ id: "legacy-1", task: "Legacy task 1" }),
				makeHistoryItem({ id: "legacy-2", task: "Legacy task 2" }),
				makeHistoryItem({ id: "legacy-orphan", task: "Orphaned task" }), // No directory
				makeHistoryItem({ id: "." }), // The storage root is not a task directory
			]

			await store.migrateFromGlobalState(items)

			// Should have migrated 2 items (skipping orphan)
			expect(store.get("legacy-1")).toBeDefined()
			expect(store.get("legacy-2")).toBeDefined()
			expect(store.get("legacy-orphan")).toBeUndefined()
			expect(store.get(".")).toBeUndefined()
			await expect(fs.stat(path.join(tasksDir, GlobalFileNames.historyItem))).rejects.toMatchObject({
				code: "ENOENT",
			})
		})

		it("does not overwrite existing per-task files", async () => {
			await store.initialize()

			const tasksDir = path.join(tmpDir, "tasks")
			const taskDir = path.join(tasksDir, "existing-task")
			await fs.mkdir(taskDir, { recursive: true })

			// Write an existing history_item.json with specific data
			const existingItem = makeHistoryItem({
				id: "existing-task",
				task: "Original task text",
				tokensIn: 999,
			})
			await fs.writeFile(path.join(taskDir, GlobalFileNames.historyItem), JSON.stringify(existingItem))

			// Try to migrate with different data
			const migratedItem = makeHistoryItem({
				id: "existing-task",
				task: "Different task text",
				tokensIn: 1,
			})
			await store.migrateFromGlobalState([migratedItem])

			// Existing file should not be overwritten
			const raw = await fs.readFile(path.join(taskDir, GlobalFileNames.historyItem), "utf8")
			const persisted = JSON.parse(raw)
			expect(persisted.task).toBe("Original task text")
			expect(persisted.tokensIn).toBe(999)
		})

		it("is idempotent (can be called multiple times safely)", async () => {
			await store.initialize()

			const tasksDir = path.join(tmpDir, "tasks")
			await fs.mkdir(path.join(tasksDir, "idem-task"), { recursive: true })

			const item = makeHistoryItem({ id: "idem-task" })

			await store.migrateFromGlobalState([item])
			await store.migrateFromGlobalState([item]) // Second call

			expect(store.get("idem-task")).toBeDefined()
		})

		it("serializes migration cache updates behind the store lock", async () => {
			const tasksDir = path.join(tmpDir, "tasks")
			const migrated = makeHistoryItem({ id: "migration-locked" })
			const concurrent = makeHistoryItem({ id: "migration-concurrent" })
			const migratedFile = path.join(tasksDir, migrated.id, GlobalFileNames.historyItem)
			await fs.mkdir(path.dirname(migratedFile), { recursive: true })

			let releaseMigrationWrite!: () => void
			const migrationWriteCanFinish = new Promise<void>((resolve) => {
				releaseMigrationWrite = resolve
			})
			let signalMigrationWriteStarted!: () => void
			const migrationWriteStarted = new Promise<void>((resolve) => {
				signalMigrationWriteStarted = resolve
			})

			const { safeWriteJson: mockSafeWriteJson } = await import("../../../utils/safeWriteJson")
			const originalImpl = vi.mocked(mockSafeWriteJson).getMockImplementation()!
			let firstCall = true
			vi.mocked(mockSafeWriteJson).mockImplementation(async (...args) => {
				if (firstCall) {
					firstCall = false
					signalMigrationWriteStarted()
					await migrationWriteCanFinish
				}
				return originalImpl(...args)
			})

			const migration = store.migrateFromGlobalState([migrated])
			await migrationWriteStarted
			const concurrentUpsert = store.upsert(concurrent)

			expect(store.get(concurrent.id)).toBeUndefined()
			releaseMigrationWrite()
			await Promise.all([migration, concurrentUpsert])

			expect(store.get(migrated.id)).toEqual(migrated)
			expect(store.get(concurrent.id)).toEqual(concurrent)
		})
	})

	describe("invalidate()", () => {
		it("rejects a history record whose ID differs from its directory", async () => {
			await store.initialize()
			const item = makeHistoryItem({ id: "directory-id" })
			await store.upsert(item)
			const filePath = path.join(tmpDir, "tasks", item.id, GlobalFileNames.historyItem)
			await fs.writeFile(filePath, JSON.stringify({ ...item, id: "record-id" }))

			await store.invalidate(item.id)

			expect(store.get("directory-id")).toBeUndefined()
			expect(store.get("record-id")).toBeUndefined()
		})

		it("re-reads a task from disk", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "invalidate-task", tokensIn: 100 })
			await store.upsert(item)

			// Manually update the file on disk
			const filePath = path.join(tmpDir, "tasks", "invalidate-task", GlobalFileNames.historyItem)
			const updated = { ...item, tokensIn: 999 }
			await fs.writeFile(filePath, JSON.stringify(updated))

			await store.invalidate("invalidate-task")

			expect(store.get("invalidate-task")!.tokensIn).toBe(999)
		})

		it("removes item from cache if file no longer exists", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "gone-task" })
			await store.upsert(item)

			// Delete the file
			const filePath = path.join(tmpDir, "tasks", "gone-task", GlobalFileNames.historyItem)
			await fs.unlink(filePath)

			await store.invalidate("gone-task")

			expect(store.get("gone-task")).toBeUndefined()
		})

		it("waits for an in-flight write before refreshing the cache", async () => {
			await store.initialize()

			const item = makeHistoryItem({ id: "invalidate-locked", tokensIn: 100 })
			await store.upsert(item)

			let signalWriteStarted!: () => void
			const writeStarted = new Promise<void>((resolve) => {
				signalWriteStarted = resolve
			})
			let releaseWrite!: () => void
			const writeCanFinish = new Promise<void>((resolve) => {
				releaseWrite = resolve
			})
			let releaseStaleRead!: () => void
			const staleReadCanFinish = new Promise<void>((resolve) => {
				releaseStaleRead = resolve
			})
			let writeReleased = false

			const storeAny = store as any
			const originalWriteTaskFile = storeAny.writeTaskFile.bind(store)
			const originalReadTaskFile = storeAny.readTaskFile.bind(store)
			vi.spyOn(storeAny, "writeTaskFile").mockImplementation(async (...args: unknown[]) => {
				const next = args[0] as HistoryItem
				if (next.id === item.id && next.tokensIn === 999) {
					signalWriteStarted()
					await writeCanFinish
				}
				return originalWriteTaskFile(...args)
			})
			vi.spyOn(storeAny, "readTaskFile").mockImplementation(async (...args: unknown[]) => {
				if (args[0] === item.id && !writeReleased) {
					await staleReadCanFinish
					return item
				}
				return originalReadTaskFile(...args)
			})

			const write = store.upsert({ ...item, tokensIn: 999 })
			await writeStarted
			const invalidation = store.invalidate(item.id)

			writeReleased = true
			releaseWrite()
			await write
			releaseStaleRead()
			await invalidation

			expect(store.get(item.id)?.tokensIn).toBe(999)
		})
	})

	describe("invalidateAll()", () => {
		it("waits for an in-flight write before clearing the cache", async () => {
			const onWrite = vi.fn().mockResolvedValue(undefined)
			store = new TaskHistoryStore(tmpDir, { onWrite })
			await store.initialize()

			const first = makeHistoryItem({ id: "invalidate-all-first", ts: 1000, tokensIn: 100 })
			const second = makeHistoryItem({ id: "invalidate-all-second", ts: 2000 })
			await store.upsert(first)
			await store.upsert(second)
			onWrite.mockClear()

			let signalWriteStarted!: () => void
			const writeStarted = new Promise<void>((resolve) => {
				signalWriteStarted = resolve
			})
			let releaseWrite!: () => void
			const writeCanFinish = new Promise<void>((resolve) => {
				releaseWrite = resolve
			})

			const storeAny = store as any
			const originalWriteTaskFile = storeAny.writeTaskFile.bind(store)
			vi.spyOn(storeAny, "writeTaskFile").mockImplementation(async (...args: unknown[]) => {
				const item = args[0] as HistoryItem
				if (item.id === first.id && item.tokensIn === 999) {
					signalWriteStarted()
					await writeCanFinish
				}
				return originalWriteTaskFile(...args)
			})

			const write = store.upsert({ ...first, tokensIn: 999 })
			await writeStarted
			const invalidation = store.invalidateAll()

			releaseWrite()
			await write
			await invalidation

			expect(onWrite).toHaveBeenCalledTimes(1)
			expect(onWrite.mock.calls[0][0].map((item: HistoryItem) => item.id).sort()).toEqual([
				"invalidate-all-first",
				"invalidate-all-second",
			])
			expect(store.getAll()).toEqual([])
		})
	})

	describe("atomicUpdatePair()", () => {
		it("updates both records and both files are written before lock releases", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-pair", status: "active", ts: 1000 })
			const parent = makeHistoryItem({ id: "parent-pair", status: "delegated", ts: 2000 })
			await store.upsert(child)
			await store.upsert(parent)

			await store.atomicUpdatePair(
				"child-pair",
				"parent-pair",
				(c) => ({ ...c, status: "completed" as const }),
				(p) => ({ ...p, status: "active" as const, awaitingChildId: undefined }),
			)

			expect(store.get("child-pair")?.status).toBe("completed")
			expect(store.get("parent-pair")?.status).toBe("active")
			expect(store.get("parent-pair")?.awaitingChildId).toBeUndefined()

			// Both per-task files must be persisted
			const childFile = path.join(tmpDir, "tasks", "child-pair", GlobalFileNames.historyItem)
			const parentFile = path.join(tmpDir, "tasks", "parent-pair", GlobalFileNames.historyItem)
			const childDisk = JSON.parse(await fs.readFile(childFile, "utf8"))
			const parentDisk = JSON.parse(await fs.readFile(parentFile, "utf8"))
			expect(childDisk.status).toBe("completed")
			expect(parentDisk.status).toBe("active")
		})

		it("a concurrent upsert queued during the pair write sees completed state of both records", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-concurrent", status: "active", ts: 1000 })
			const parent = makeHistoryItem({ id: "parent-concurrent", status: "delegated", ts: 2000 })
			await store.upsert(child)
			await store.upsert(parent)

			// Queue atomicUpdatePair and a follow-up upsert concurrently
			const pairPromise = store.atomicUpdatePair(
				"child-concurrent",
				"parent-concurrent",
				(c) => ({ ...c, status: "completed" as const }),
				(p) => ({ ...p, status: "active" as const }),
			)

			// This upsert is queued while the pair lock is held — it must see the final state
			const followUp = store.upsert({ ...parent, status: "active" as const, tokensOut: 999 })

			await pairPromise
			await followUp

			// Both pair updates landed; follow-up should have merged on top
			expect(store.get("child-concurrent")?.status).toBe("completed")
			expect(store.get("parent-concurrent")?.status).toBe("active")
			expect(store.get("parent-concurrent")?.tokensOut).toBe(999)
		})

		it("throws when first updater returns a different id", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-id-check" })
			const parent = makeHistoryItem({ id: "parent-id-check" })
			await store.upsert(child)
			await store.upsert(parent)

			await expect(
				store.atomicUpdatePair(
					"child-id-check",
					"parent-id-check",
					(c) => ({ ...c, id: "wrong-id" }),
					(p) => p,
				),
			).rejects.toThrow(
				"[TaskHistoryStore] atomicUpdatePair: first updater changed id from child-id-check to wrong-id",
			)
		})

		it("throws when second updater returns a different id", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-id-check2" })
			const parent = makeHistoryItem({ id: "parent-id-check2" })
			await store.upsert(child)
			await store.upsert(parent)

			await expect(
				store.atomicUpdatePair(
					"child-id-check2",
					"parent-id-check2",
					(c) => c,
					(p) => ({ ...p, id: "wrong-id" }),
				),
			).rejects.toThrow(
				"[TaskHistoryStore] atomicUpdatePair: second updater changed id from parent-id-check2 to wrong-id",
			)
		})

		it("throws when first task ID is not in cache", async () => {
			await store.initialize()

			const parent = makeHistoryItem({ id: "parent-missing-child" })
			await store.upsert(parent)

			await expect(
				store.atomicUpdatePair(
					"nonexistent-child",
					"parent-missing-child",
					(c) => c,
					(p) => p,
				),
			).rejects.toThrow("[TaskHistoryStore] atomicUpdatePair: nonexistent-child not found")
		})

		it("throws when second task ID is not in cache", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-missing-parent" })
			await store.upsert(child)

			await expect(
				store.atomicUpdatePair(
					"child-missing-parent",
					"nonexistent-parent",
					(c) => c,
					(p) => p,
				),
			).rejects.toThrow("[TaskHistoryStore] atomicUpdatePair: nonexistent-parent not found")
		})

		it("partial failure: first file write lands, second throws — error surfaces; cache unchanged (known disk/cache divergence)", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-partial", status: "active", ts: 1000 })
			const parent = makeHistoryItem({ id: "parent-partial", status: "delegated", ts: 2000 })
			await store.upsert(child)
			await store.upsert(parent)

			let writeCallCount = 0
			const storeAny = store as any
			const originalWriteTaskFile = storeAny.writeTaskFile.bind(store)
			vi.spyOn(storeAny, "writeTaskFile").mockImplementation(async (...args: unknown[]) => {
				writeCallCount++
				if (writeCallCount === 2) throw new Error("second writeTaskFile failed")
				return originalWriteTaskFile(...args)
			})

			await expect(
				store.atomicUpdatePair(
					"child-partial",
					"parent-partial",
					(c) => ({ ...c, status: "completed" as const }),
					(p) => ({ ...p, status: "active" as const }),
				),
			).rejects.toThrow("second writeTaskFile failed")

			// First file write landed on disk (known limitation — no rollback)
			const childFile = path.join(tmpDir, "tasks", "child-partial", GlobalFileNames.historyItem)
			const childDisk = JSON.parse(await fs.readFile(childFile, "utf8"))
			expect(childDisk.status).toBe("completed")

			// Second file write did not land
			const parentFile = path.join(tmpDir, "tasks", "parent-partial", GlobalFileNames.historyItem)
			const parentDisk = JSON.parse(await fs.readFile(parentFile, "utf8"))
			expect(parentDisk.status).toBe("delegated")

			// First record's cache IS updated (it was committed to disk).
			// Second record's cache is unchanged (write never completed).
			expect(store.get("child-partial")?.status).toBe("completed")
			expect(store.get("parent-partial")?.status).toBe("delegated")
		})

		it("invokes onWrite callback once with both records updated", async () => {
			const onWrite = vi.fn().mockResolvedValue(undefined)
			const storeWithCallback = new TaskHistoryStore(tmpDir, { onWrite })
			await storeWithCallback.initialize()

			const child = makeHistoryItem({ id: "child-onwrite", status: "active" })
			const parent = makeHistoryItem({ id: "parent-onwrite", status: "delegated" })
			await storeWithCallback.upsert(child)
			await storeWithCallback.upsert(parent)

			onWrite.mockClear()

			await storeWithCallback.atomicUpdatePair(
				"child-onwrite",
				"parent-onwrite",
				(c) => ({ ...c, status: "completed" as const }),
				(p) => ({ ...p, status: "active" as const }),
			)

			// onWrite called exactly once (not once per record)
			expect(onWrite).toHaveBeenCalledTimes(1)
			const writtenItems = onWrite.mock.calls[0][0] as HistoryItem[]
			const childWritten = writtenItems.find((i) => i.id === "child-onwrite")
			const parentWritten = writtenItems.find((i) => i.id === "parent-onwrite")
			expect(childWritten?.status).toBe("completed")
			expect(parentWritten?.status).toBe("active")

			storeWithCallback.dispose()
		})

		it("propagates throw from first updater — neither record is written", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-updater-throw", status: "active" })
			const parent = makeHistoryItem({ id: "parent-updater-throw", status: "delegated" })
			await store.upsert(child)
			await store.upsert(parent)

			await expect(
				store.atomicUpdatePair(
					"child-updater-throw",
					"parent-updater-throw",
					(_c) => {
						throw new Error("updater exploded")
					},
					(p) => p,
				),
			).rejects.toThrow("updater exploded")

			// Neither record should have been modified
			expect(store.get("child-updater-throw")?.status).toBe("active")
			expect(store.get("parent-updater-throw")?.status).toBe("delegated")
		})

		it("transition guard in first updater: delegated → completed throws assertValidTransition", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-guard-pair", status: "delegated" })
			const parent = makeHistoryItem({ id: "parent-guard-pair", status: "active" })
			await store.upsert(child)
			await store.upsert(parent)

			await expect(
				store.atomicUpdatePair(
					"child-guard-pair",
					"parent-guard-pair",
					(c) => {
						assertValidTransition(c.status, "completed")
						return { ...c, status: "completed" as const }
					},
					(p) => p,
				),
			).rejects.toThrow("Invalid task status transition: delegated → completed")

			// Original statuses preserved
			expect(store.get("child-guard-pair")?.status).toBe("delegated")
			expect(store.get("parent-guard-pair")?.status).toBe("active")
		})

		it("store-level guard in atomicUpdatePair rejects invalid transition even without explicit updater assertion", async () => {
			await store.initialize()

			const child = makeHistoryItem({ id: "child-store-guard", status: "delegated" })
			const parent = makeHistoryItem({ id: "parent-store-guard", status: "active" })
			await store.upsert(child)
			await store.upsert(parent)

			// Updater returns delegated → completed without calling assertValidTransition.
			// The store's internal guard must still catch this.
			await expect(
				store.atomicUpdatePair(
					"child-store-guard",
					"parent-store-guard",
					(c) => ({ ...c, status: "completed" as const }),
					(p) => p,
				),
			).rejects.toThrow("Invalid task status transition: delegated → completed")

			// Neither record modified
			expect(store.get("child-store-guard")?.status).toBe("delegated")
			expect(store.get("parent-store-guard")?.status).toBe("active")
		})
	})
})
