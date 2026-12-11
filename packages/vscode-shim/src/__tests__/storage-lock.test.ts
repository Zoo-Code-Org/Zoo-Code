import * as fs from "fs"
import * as path from "path"
import { tmpdir } from "os"
import { fileURLToPath } from "url"

// pnpm --filter @roo-code/vscode-shim test src/__tests__/storage-lock.test.ts

import { FileMemento } from "../storage/Memento.js"
import { acquireFileLock } from "../storage/fileLock.js"

// The fs module is mocked with a pass-through write so a test can fail one
// write; ESM module namespaces cannot be spied on directly. The original
// writeFileSync is stashed so afterEach can re-arm the pass-through after a
// mockReset, keeping an injected failure from leaking into the next test.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>()
	;(globalThis as { __mementoRealWriteFileSync?: typeof fs.writeFileSync }).__mementoRealWriteFileSync =
		actual.writeFileSync
	return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) }
})

describe("FileMemento locking", () => {
	let tempDir: string
	let mementoPath: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(tmpdir(), "memento-lock-test-"))
		mementoPath = path.join(tempDir, "global-state.json")
	})

	afterEach(() => {
		// Drop a queued failure injection and re-arm the pass-through, so an
		// unconsumed mockImplementationOnce can never hit the next test.
		const real = (globalThis as { __mementoRealWriteFileSync?: typeof fs.writeFileSync }).__mementoRealWriteFileSync
		vi.mocked(fs.writeFileSync).mockReset()
		if (real) {
			vi.mocked(fs.writeFileSync).mockImplementation(real)
		}
		if (fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true })
		}
	})

	it("waits for a writer that holds the lock and then merges its save", async () => {
		fs.writeFileSync(mementoPath, JSON.stringify({ autoApprovalEnabled: false }))
		const memento = new FileMemento(mementoPath)

		// The concurrent writer reads the file while it holds the lock, then
		// saves after the listing host's update has started, so the host's
		// save can only survive through the lock.
		let writerDone = false
		let resolveHold: () => void = () => undefined
		const lockHeld = new Promise<void>((resolve) => {
			resolveHold = resolve
		})
		let releaseWriter: () => void = () => undefined
		const releaseRequested = new Promise<void>((resolve) => {
			releaseWriter = resolve
		})

		const writer = (async () => {
			const release = await acquireFileLock(mementoPath)
			try {
				// The writer's read happens while it holds the lock.
				const disk = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
				resolveHold()
				// The blind overwrite carries the value from the earlier
				// read; without the lock it would revert the host's key.
				await releaseRequested
				disk.autoApprovalEnabled = true
				fs.writeFileSync(mementoPath, JSON.stringify(disk))
				writerDone = true
			} finally {
				await release()
			}
		})()

		// The listing host's update starts while the writer holds the lock.
		await lockHeld
		const updateDone = memento.update("customModes", [])
		releaseWriter()
		await Promise.all([updateDone, writer])

		expect(writerDone).toBe(true)
		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.autoApprovalEnabled).toBe(true)
		expect(after.customModes).toEqual([])
	})

	it("lands both keys when two updates run at the same time", async () => {
		const memento = new FileMemento(mementoPath)

		// Concurrent callers must each land their key. The in-process
		// sequence is synchronous, so this pins the caller contract rather
		// than the lock; the lock itself is pinned by the writer test above.
		await Promise.all([memento.update("first", "one"), memento.update("second", "two")])

		expect(memento.get("first")).toBe("one")
		expect(memento.get("second")).toBe("two")
		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.first).toBe("one")
		expect(after.second).toBe("two")
	})

	it("releases the lock when the save throws", async () => {
		const memento = new FileMemento(mementoPath)
		await memento.update("before", "value")

		// Fail one filesystem write instead of replacing private methods.
		vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
			throw new Error("ENOSPC: no space left on device")
		})
		await expect(memento.update("broken", "value")).rejects.toThrow("ENOSPC")
		// Pin the failure to the data write: the lock protocol is mkdir-based
		// (fileLock.ts), so the update's first writeFileSync call is this save.
		expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(mementoPath, expect.any(String))
		vi.mocked(fs.writeFileSync).mockClear()

		expect(fs.existsSync(`${mementoPath}.lock`)).toBe(false)
		await memento.update("after", "value")
		expect(memento.get("after")).toBe("value")
	})

	it("retains a pending change across a failed save", async () => {
		fs.writeFileSync(mementoPath, JSON.stringify({ unrelated: "kept" }))
		const memento = new FileMemento(mementoPath)

		// The first save fails on the filesystem.
		vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
			throw new Error("ENOSPC: no space left on device")
		})
		await expect(memento.update("autoApprovalEnabled", false)).rejects.toThrow("ENOSPC")
		// Pin the failure to the data write, not a lock-protocol write.
		expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(mementoPath, expect.any(String))
		vi.mocked(fs.writeFileSync).mockClear()

		// The next update succeeds and carries the pending change with it.
		await memento.update("customModes", [])

		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.autoApprovalEnabled).toBe(false)
		expect(after.unrelated).toBe("kept")
		expect(after.customModes).toEqual([])
	})

	it("retains a pending deletion across a failed save", async () => {
		fs.writeFileSync(mementoPath, JSON.stringify({ doomed: "value", unrelated: "kept" }))
		const memento = new FileMemento(mementoPath)

		// The deletion's save fails on the filesystem.
		vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
			throw new Error("ENOSPC: no space left on device")
		})
		await expect(memento.update("doomed", undefined)).rejects.toThrow("ENOSPC")
		// Pin the failure to the data write, not a lock-protocol write.
		expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(mementoPath, expect.any(String))
		vi.mocked(fs.writeFileSync).mockClear()

		// The next update succeeds and the deletion lands with it.
		await memento.update("customModes", [])

		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.doomed).toBeUndefined()
		expect(after.unrelated).toBe("kept")
		expect(after.customModes).toEqual([])
	})

	it("still writes when the lock cannot be acquired", async () => {
		fs.writeFileSync(mementoPath, JSON.stringify({ keepMe: "value" }))
		const memento = new FileMemento(mementoPath)

		// A crashed writer holds the lock past the retry window; the update
		// degrades to the unlocked merged save instead of rejecting.
		const release = await acquireFileLock(mementoPath)
		const updateDone = memento.update("customModes", [])
		await expect(updateDone).resolves.toBeUndefined()
		await release()

		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.keepMe).toBe("value")
		expect(after.customModes).toEqual([])
	})

	it("does not re-delete keys another writer saved after a successful clear", async () => {
		const memento = new FileMemento(mementoPath)
		await memento.update("wiped", "value")
		await memento.clear()

		// Another CLI process writes a fresh key after the clear landed.
		const disk = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		disk.fresh = "from another writer"
		fs.writeFileSync(mementoPath, JSON.stringify(disk))

		await memento.update("customModes", [])

		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.fresh).toBe("from another writer")
		expect(after.customModes).toEqual([])
	})

	it("re-deletes the wiped keys when the clear's save fails", async () => {
		const memento = new FileMemento(mementoPath)
		await memento.update("wiped", "value")

		vi.mocked(fs.writeFileSync).mockImplementationOnce(() => {
			throw new Error("ENOSPC: no space left on device")
		})
		expect(() => memento.clear()).toThrow("ENOSPC")
		// Pin the failure to the data write, not a lock-protocol write.
		expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(mementoPath, expect.any(String))
		vi.mocked(fs.writeFileSync).mockClear()

		// The next update re-deletes the wiped key from the stale disk copy.
		await memento.update("customModes", [])

		const after = JSON.parse(fs.readFileSync(mementoPath, "utf-8") as string)
		expect(after.wiped).toBeUndefined()
		expect(after.customModes).toEqual([])
	})

	it("keeps the lock protocol in sync with src/utils/fileLock.ts", () => {
		// The shim lock serializes with safeWriteJson writers only while
		// this copy matches the src protocol. Both files must carry the
		// same staleness window and lock options. The paths anchor to this
		// test file, so the check runs from any working directory.
		const here = path.dirname(fileURLToPath(import.meta.url))
		const shim = fs.readFileSync(path.join(here, "../storage/fileLock.ts"), "utf-8")
		const srcCopy = fs.readFileSync(path.join(here, "../../../../src/utils/fileLock.ts"), "utf-8")

		const staleOf = (content: string) => content.match(/LOCK_STALE_MS = (\d[\d_]*)/)?.[1]
		expect(staleOf(shim)).toBeDefined()
		expect(staleOf(shim)).toBe(staleOf(srcCopy))

		for (const marker of [
			"stale: LOCK_STALE_MS",
			"update: 10000",
			"realpath: false",
			"retries: 5",
			"factor: 2",
			"minTimeout: 100",
			"maxTimeout: 1000",
			"onCompromised",
		]) {
			expect(shim).toContain(marker)
			expect(srcCopy).toContain(marker)
		}
	})
})
