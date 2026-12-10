import * as fs from "fs"
import * as path from "path"
import { tmpdir } from "os"
import { fileURLToPath } from "url"

// pnpm --filter @roo-code/vscode-shim test src/__tests__/storage-lock.test.ts

import { FileMemento } from "../storage/Memento.js"
import { acquireFileLock } from "../storage/fileLock.js"

describe("FileMemento locking", () => {
	let tempDir: string
	let mementoPath: string

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(tmpdir(), "memento-lock-test-"))
		mementoPath = path.join(tempDir, "global-state.json")
	})

	afterEach(() => {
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

		// Force the save to throw so the rejection path runs.
		const mementoSlots = memento as unknown as Record<string, unknown>
		const originalSave = mementoSlots.saveToFile
		mementoSlots.saveToFile = () => {
			throw new Error("save failed")
		}

		await expect(memento.update("broken", "value")).rejects.toThrow("save failed")

		mementoSlots.saveToFile = originalSave

		// The lock was released: the lock dir is gone and the next update
		// acquires without contention.
		expect(fs.existsSync(`${mementoPath}.lock`)).toBe(false)
		await memento.update("after", "value")
		expect(memento.get("after")).toBe("value")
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
