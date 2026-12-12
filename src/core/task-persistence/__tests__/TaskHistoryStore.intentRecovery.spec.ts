// pnpm --filter zoo-code test core/task-persistence/__tests__/TaskHistoryStore.intentRecovery.spec.ts
//
// Issue 2176 persistence-boundary fixtures for the delegation repair intent
// file. All I/O is real: safeWriteJson is not mocked here, so the recovery,
// quarantine, and removal paths run against a live filesystem. Spec:
// docs/architecture/tla/DelegationRepairIntentRecovery.tla.
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { HistoryItem } from "@roo-code/types"

import { GlobalFileNames } from "../../../shared/globalFileNames"
import { TaskHistoryStore } from "../TaskHistoryStore"

function makeItem(overrides: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id: `task-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`,
		number: 1,
		ts: Date.now(),
		task: "Intent recovery test task",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		...overrides,
	}
}

function makeRepairIntent(parent: HistoryItem, child: HistoryItem): object {
	return {
		version: 1,
		operationId: "intent-recovery-test",
		parentTaskId: parent.id,
		childTaskId: child.id,
		expected: {
			parent: {
				status: "delegated",
				awaitingChildId: child.id,
				delegatedToId: parent.delegatedToId,
			},
			child: {
				status: "active",
				parentTaskId: child.parentTaskId,
				rootTaskId: child.rootTaskId,
			},
		},
		target: { childStatus: "interrupted", parentStatus: "active" },
	}
}

describe("TaskHistoryStore delegation repair intent recovery", () => {
	let tmpDir: string
	let tasksDir: string
	let intentPath: string
	const disposables = new Set<TaskHistoryStore>()
	let warnSpy: ReturnType<typeof vi.spyOn>

	function registerStore(nextStore: TaskHistoryStore): TaskHistoryStore {
		disposables.add(nextStore)
		return nextStore
	}

	async function seedItems(items: HistoryItem[]): Promise<void> {
		await fs.mkdir(tasksDir, { recursive: true })
		for (const item of items) {
			const taskDir = path.join(tasksDir, item.id)
			await fs.mkdir(taskDir, { recursive: true })
			await fs.writeFile(path.join(taskDir, "history_item.json"), JSON.stringify(item))
		}
	}

	function backupPath(suffix: string): string {
		return path.join(tasksDir, `.${GlobalFileNames.delegationRepairIntent}.bak_${suffix}.tmp`)
	}

	async function pathExists(target: string): Promise<boolean> {
		return fs
			.access(target)
			.then(() => true)
			.catch(() => false)
	}

	async function leftoverBackups(): Promise<string[]> {
		const entries = await fs.readdir(tasksDir)
		return entries.filter(
			(entry) => entry.endsWith(".tmp") && entry.includes(`.${GlobalFileNames.delegationRepairIntent}.bak_`),
		)
	}

	async function ambiguousBackups(intentBody: string): Promise<void> {
		// Two backups sharing one mtime give recovery no readable newest
		// copy, so it must refuse and preserve both.
		for (const suffix of ["1", "2"]) {
			await fs.writeFile(backupPath(suffix), intentBody)
			const stamp = new Date("2026-12-10T00:00:00Z")
			await fs.utimes(backupPath(suffix), stamp, stamp)
		}
	}

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "intent-recovery-"))
		tasksDir = path.join(tmpDir, "tasks")
		intentPath = path.join(tasksDir, GlobalFileNames.delegationRepairIntent)
		warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		for (const disposable of disposables) disposable.dispose()
		disposables.clear()
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
	})

	it.each([
		{
			name: "orphaned in a backup with the canonical path absent",
			orphan: true,
			ambiguous: false,
			expectRepaired: true,
		},
		{
			name: "committed at the canonical path",
			orphan: false,
			ambiguous: false,
			expectRepaired: true,
		},
		{
			name: "absent with an ambiguous backup pair recovery refuses",
			orphan: true,
			ambiguous: true,
			expectRepaired: false,
		},
	])("settles a repair intent $name", async ({ orphan, ambiguous, expectRepaired }) => {
		const child = makeItem({ id: "matrix-child", status: "active", parentTaskId: "matrix-parent" })
		const parent = makeItem({
			id: "matrix-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		const intentBody = JSON.stringify(makeRepairIntent(parent, child))

		if (ambiguous) {
			await ambiguousBackups(intentBody)
		} else if (orphan) {
			await fs.writeFile(intentPath, intentBody)
			await fs.rename(intentPath, backupPath("orphan"))
		} else if (expectRepaired) {
			await fs.writeFile(intentPath, intentBody)
		}

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		const childStatus = store.get(child.id)?.status
		const parentStatus = store.get(parent.id)?.status
		if (expectRepaired) {
			expect(childStatus).toBe("interrupted")
			expect(parentStatus).toBe("active")
			expect(await pathExists(intentPath)).toBe(false)
		} else {
			expect(childStatus).toBe("active")
			expect(parentStatus).toBe("delegated")
		}
		// A settled intent leaves no leftover backup behind; a refused
		// recovery preserves both committed copies.
		if (ambiguous) {
			expect(await leftoverBackups()).toHaveLength(2)
		} else {
			expect(await leftoverBackups()).toStrictEqual([])
		}
	})

	it("recovers and consumes a valid orphaned intent before treating it as absent", async () => {
		// The child starts at the intent target, so ordinary reconciliation
		// leaves the delegated parent unchanged: only replay can activate
		// the parent. An active child would let reconciliation mask a
		// recovered intent that is read but never applied (PR #2916).
		const child = makeItem({ id: "orphan-child", status: "interrupted", parentTaskId: "orphan-parent" })
		const parent = makeItem({
			id: "orphan-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		await fs.writeFile(intentPath, JSON.stringify(makeRepairIntent(parent, child)))
		await fs.rename(intentPath, backupPath("committed"))

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		expect(store.get(child.id)?.status).toBe("interrupted")
		expect(store.get(parent.id)?.status).toBe("active")
		const persistedChild = JSON.parse(
			await fs.readFile(path.join(tasksDir, child.id, "history_item.json"), "utf8"),
		) as HistoryItem
		const persistedParent = JSON.parse(
			await fs.readFile(path.join(tasksDir, parent.id, "history_item.json"), "utf8"),
		) as HistoryItem
		expect(persistedChild).toMatchObject({ id: child.id, status: "interrupted" })
		expect(persistedParent).toMatchObject({ id: parent.id, status: "active" })
		expect(persistedParent.awaitingChildId).toBeUndefined()
		expect(persistedParent.delegatedToId).toBeUndefined()
		expect(await pathExists(intentPath)).toBe(false)
		expect(await leftoverBackups()).toStrictEqual([])
	})

	it("keeps a genuine absence when no intent or backup exists", async () => {
		const item = makeItem({ id: "absent-child", status: "active" })
		await seedItems([item])

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		expect(store.get(item.id)?.status).toBe("active")
		expect(await pathExists(intentPath)).toBe(false)
		expect(await leftoverBackups()).toStrictEqual([])
		expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("delegation repair intent"))
	})

	it("fails closed when intent recovery is unavailable and preserves the backup", async () => {
		const child = makeItem({ id: "closed-child", status: "active", parentTaskId: "closed-parent" })
		const parent = makeItem({
			id: "closed-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		await ambiguousBackups(JSON.stringify(makeRepairIntent(parent, child)))

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		// Fail closed: the intent is neither consumed nor quarantined as
		// malformed, and both committed copies stay on disk for a later
		// startup once recovery becomes possible again.
		expect(store.get(child.id)?.status).toBe("active")
		expect(store.get(parent.id)?.status).toBe("delegated")
		expect(await pathExists(intentPath)).toBe(false)
		expect(await leftoverBackups()).toHaveLength(2)
		const quarantineEntries = (await fs.readdir(tasksDir)).filter((entry) => entry.includes(".quarantine-"))
		expect(quarantineEntries).toStrictEqual([])
		expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("Ignored malformed delegation repair intent"))
	})

	it("removes leftover backups when it quarantines a stale intent", async () => {
		// The live child is completed, so reconciliation repairs only the
		// parent and never writes a fresh intent: any leftover the
		// quarantine leaves behind survives on disk.
		const child = makeItem({ id: "stale-child", status: "completed" })
		const parent = makeItem({
			id: "stale-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		const ghostChild = makeItem({ id: "ghost-child", status: "active" })
		await seedItems([parent, child])
		// The canonical intent references a child whose record is gone, so
		// startup quarantines it; the leftover backup is an older committed
		// copy of a valid intent for the live pair.
		await fs.writeFile(intentPath, JSON.stringify(makeRepairIntent(parent, ghostChild)))
		await fs.writeFile(backupPath("older"), JSON.stringify(makeRepairIntent(parent, child)))

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		const entries = await fs.readdir(tasksDir)
		expect(entries.some((entry) => entry.includes(".quarantine-"))).toBe(true)
		expect(await pathExists(intentPath)).toBe(false)
		expect(await leftoverBackups()).toStrictEqual([])
	})

	it("defers a live writer's fresh lock and fails closed without consuming the intent", async () => {
		const child = makeItem({ id: "defer-child", status: "active", parentTaskId: "defer-parent" })
		const parent = makeItem({
			id: "defer-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		await fs.writeFile(intentPath, JSON.stringify(makeRepairIntent(parent, child)))
		await fs.rename(intentPath, backupPath("deferred"))
		// A live writer's lock has a fresh mtime: the startup scan defers
		// instead of waiting or stealing it.
		await fs.mkdir(`${intentPath}.lock`, { recursive: true })

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		expect(store.get(child.id)?.status).toBe("active")
		expect(store.get(parent.id)?.status).toBe("delegated")
		expect(await pathExists(intentPath)).toBe(false)
		expect(await leftoverBackups()).toHaveLength(1)
		const quarantineEntries = (await fs.readdir(tasksDir)).filter((entry) => entry.includes(".quarantine-"))
		expect(quarantineEntries).toStrictEqual([])
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("recovery unavailable"), expect.anything())
	})

	it("follows the shared lock policy and recovers under a stolen stale lock", async () => {
		const child = makeItem({ id: "lock-child", status: "active", parentTaskId: "lock-parent" })
		const parent = makeItem({
			id: "lock-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		await fs.writeFile(intentPath, JSON.stringify(makeRepairIntent(parent, child)))
		await fs.rename(intentPath, backupPath("stale-lock"))
		// A crashed writer's lock must age out and be stolen, not block
		// recovery forever.
		const staleLock = `${intentPath}.lock`
		await fs.mkdir(staleLock, { recursive: true })
		const old = new Date(Date.now() - 60_000)
		await fs.utimes(staleLock, old, old)

		const store = registerStore(new TaskHistoryStore(tmpDir))
		await store.initialize()

		expect(store.get(child.id)?.status).toBe("interrupted")
		expect(store.get(parent.id)?.status).toBe("active")
		expect(await leftoverBackups()).toStrictEqual([])
	})

	it("preserves a quarantined intent across restarts without replaying it", async () => {
		// The live child is completed, so reconciliation repairs only the
		// parent and never writes a fresh intent of its own.
		const child = makeItem({ id: "restart-child", status: "completed" })
		const parent = makeItem({
			id: "restart-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		const ghostChild = makeItem({ id: "restart-ghost-child", status: "active" })
		await seedItems([parent, child])
		// The canonical intent is malformed, so the first startup quarantines
		// it. The leftover backup holds a schema-valid intent for a child
		// whose record is gone: restoring it would re-enter replay and
		// quarantine it a second time.
		await fs.writeFile(intentPath, JSON.stringify({ malformed: true }))
		await fs.writeFile(backupPath("kept"), JSON.stringify(makeRepairIntent(parent, ghostChild)))

		const firstStore = registerStore(new TaskHistoryStore(tmpDir))
		await firstStore.initialize()
		firstStore.dispose()

		// A second startup must not restore or replay the settled intent.
		const secondStore = registerStore(new TaskHistoryStore(tmpDir))
		await secondStore.initialize()

		const quarantineEntries = (await fs.readdir(tasksDir)).filter((entry) => entry.includes(".quarantine-"))
		expect(quarantineEntries).toHaveLength(1)
		expect(await pathExists(intentPath)).toBe(false)
		expect(await leftoverBackups()).toStrictEqual([])
		secondStore.dispose()
	})

	it("preserves a peer intent that lands during a malformed-intent quarantine (PR #2916)", async () => {
		// The startup read observes malformed intent X. Before quarantine,
		// a peer commits valid intent Y at the canonical path. Quarantine
		// must recheck under the lock and preserve Y instead of deleting
		// or moving the differing intent. The backup beside Y also stays.
		const peerChild = makeItem({ id: "peer-child", status: "interrupted", parentTaskId: "peer-parent" })
		const peerParent = makeItem({
			id: "peer-parent",
			status: "delegated",
			awaitingChildId: peerChild.id,
			delegatedToId: peerChild.id,
		})
		await seedItems([peerParent, peerChild])
		const malformedRaw = JSON.stringify({ malformed: true })
		await fs.writeFile(intentPath, JSON.stringify(makeRepairIntent(peerParent, peerChild)))
		await fs.writeFile(backupPath("peer"), JSON.stringify(makeRepairIntent(peerParent, peerChild)))

		const store = registerStore(new TaskHistoryStore(tmpDir))
		type ReadInternals = {
			readDelegationRepairIntent: () => Promise<unknown>
		}
		type QuarantineInternals = {
			quarantineDelegationRepairIntent: (
				intent: ReturnType<typeof makeRepairIntent> | null,
				reason: string,
				observedRaw?: string | null,
			) => Promise<void>
		}
		await (store as unknown as QuarantineInternals).quarantineDelegationRepairIntent(
			null,
			"malformed JSON",
			malformedRaw,
		)

		// The differing peer intent and its backup stay untouched.
		expect(await pathExists(intentPath)).toBe(true)
		expect(await leftoverBackups()).toHaveLength(1)
		const entries = await fs.readdir(tasksDir)
		expect(entries.filter((entry) => entry.includes(".quarantine-"))).toStrictEqual([])
		// The preserved peer intent still reads back as a valid intent.
		const recovered = await (store as unknown as ReadInternals).readDelegationRepairIntent()
		expect(recovered).toMatchObject({ parentTaskId: "peer-parent", childTaskId: "peer-child" })
	})

	it("keeps the canonical intent when a live lock blocks backup cleanup (PR #2916)", async () => {
		// A live writer holds a fresh lock. Quarantine cannot take the
		// lock, so it retains the canonical malformed intent and the
		// backup for a later retry instead of stranding the backup.
		const child = makeItem({ id: "blocked-child", status: "completed" })
		const parent = makeItem({
			id: "blocked-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		await fs.writeFile(intentPath, JSON.stringify({ malformed: true }))
		await fs.writeFile(backupPath("blocked"), JSON.stringify(makeRepairIntent(parent, child)))
		await fs.mkdir(`${intentPath}.lock`, { recursive: true })

		const store = registerStore(new TaskHistoryStore(tmpDir))
		type QuarantineInternals = {
			quarantineDelegationRepairIntent: (
				intent: ReturnType<typeof makeRepairIntent> | null,
				reason: string,
			) => Promise<void>
		}
		await (store as unknown as QuarantineInternals).quarantineDelegationRepairIntent(null, "malformed JSON")

		expect(await pathExists(intentPath)).toBe(true)
		expect(await leftoverBackups()).toHaveLength(1)
		const entries = await fs.readdir(tasksDir)
		expect(entries.filter((entry) => entry.includes(".quarantine-"))).toStrictEqual([])
	})

	it("preserves a peer intent beside a restored malformed backup (PR #2916)", async () => {
		// Startup restores a malformed backup to the canonical path. The
		// parsed raw bytes are the observation for the recheck, so a
		// differing peer intent at the canonical path survives with its
		// backup. The null-observation shortcut must not settle it.
		const peerChild = makeItem({
			id: "restore-peer-child",
			status: "interrupted",
			parentTaskId: "restore-peer-parent",
		})
		const peerParent = makeItem({
			id: "restore-peer-parent",
			status: "delegated",
			awaitingChildId: peerChild.id,
			delegatedToId: peerChild.id,
		})
		await seedItems([peerParent, peerChild])
		const malformedRaw = JSON.stringify({ malformed: true })
		await fs.writeFile(intentPath, JSON.stringify(makeRepairIntent(peerParent, peerChild)))
		await fs.writeFile(backupPath("peer"), JSON.stringify(makeRepairIntent(peerParent, peerChild)))

		const store = registerStore(new TaskHistoryStore(tmpDir))
		type QuarantineInternals = {
			quarantineDelegationRepairIntent: (
				intent: ReturnType<typeof makeRepairIntent> | null,
				reason: string,
				observedRaw?: string | null,
			) => Promise<void>
		}
		await (store as unknown as QuarantineInternals).quarantineDelegationRepairIntent(
			null,
			"malformed JSON",
			malformedRaw,
		)

		expect(await pathExists(intentPath)).toBe(true)
		expect(await leftoverBackups()).toHaveLength(1)
		const entries = await fs.readdir(tasksDir)
		expect(entries.filter((entry) => entry.includes(".quarantine-"))).toStrictEqual([])
	})

	it("defers a live writer lock without a long wait in quarantine (PR #2916)", async () => {
		// The immediate startup policy fails at once on a live lock. The
		// retry policy waits about 2.5 seconds under the store mutex.
		// A bound well under the stale-lock threshold proves the defer.
		const child = makeItem({ id: "latency-child", status: "completed" })
		const parent = makeItem({
			id: "latency-parent",
			status: "delegated",
			awaitingChildId: child.id,
			delegatedToId: child.id,
		})
		await seedItems([parent, child])
		await fs.writeFile(intentPath, JSON.stringify({ malformed: true }))
		await fs.writeFile(backupPath("latency"), JSON.stringify(makeRepairIntent(parent, child)))
		await fs.mkdir(`${intentPath}.lock`, { recursive: true })

		const store = registerStore(new TaskHistoryStore(tmpDir))
		type QuarantineInternals = {
			quarantineDelegationRepairIntent: (
				intent: ReturnType<typeof makeRepairIntent> | null,
				reason: string,
			) => Promise<void>
		}
		const startedAt = Date.now()
		await (store as unknown as QuarantineInternals).quarantineDelegationRepairIntent(null, "malformed JSON")
		const elapsedMs = Date.now() - startedAt

		expect(elapsedMs).toBeLessThan(1500)
		expect(await pathExists(intentPath)).toBe(true)
		expect(await leftoverBackups()).toHaveLength(1)
	})
})
