import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { FileContextTracker } from "../FileContextTracker"
import type { FileMetadataEntry, TaskMetadata } from "../FileContextTrackerTypes"
import type { ClineProvider } from "../../webview/ClineProvider"

// Injects one filesystem failure, and one hook that runs while a read is
// pending, without replacing the read-recovery protocol. Only the path in
// `failPath` rejects; every other call reaches the real module.
const fsFault = vi.hoisted(() => ({
	failPath: null as string | null,
	code: "EIO",
	onRead: null as (() => void) | null,
}))

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	return {
		...actual,
		readFile: async (...args: Parameters<typeof actual.readFile>) => {
			fsFault.onRead?.()
			if (fsFault.failPath !== null && String(args[0]) === fsFault.failPath) {
				throw Object.assign(new Error(`${fsFault.code}: injected read failure`), { code: fsFault.code })
			}
			return actual.readFile(...args)
		},
	}
})

vi.mock("vscode", () => ({
	workspace: {
		workspaceFolders: [{ uri: { fsPath: "/workspace" } }],
		createFileSystemWatcher: vi.fn().mockReturnValue({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
	},
	Uri: { file: vi.fn((p: string) => ({ fsPath: p })) },
	RelativePattern: vi.fn(),
}))

// These tests drive the real read-recovery protocol and the real save path on a
// real task directory, so they cover backup discovery against fixture files.
const TASK_ID = "task-1"
const METADATA_FILE = "task_metadata.json"
const BACKUP_PREFIX = `.${METADATA_FILE}.bak_`

function makeEntry(filePath: string): FileMetadataEntry {
	return {
		path: filePath,
		record_state: "active",
		record_source: "read_tool",
		roo_read_date: 1,
		roo_edit_date: null,
		user_edit_date: null,
	}
}

function makeMetadata(paths: string[]): TaskMetadata {
	return { files_in_context: paths.map(makeEntry) }
}

describe("FileContextTracker metadata read recovery", () => {
	let root: string
	let taskDir: string
	let tracker: FileContextTracker
	// Test stand-in: FileContextTracker only reads contextProxy.globalStorageUri.fsPath.
	const globalStorageUri = { fsPath: "" }
	const provider = {
		contextProxy: {
			globalStorageUri,
		},
	} as unknown as ClineProvider

	beforeEach(async () => {
		fsFault.failPath = null
		fsFault.onRead = null
		root = await fs.mkdtemp(path.join(os.tmpdir(), "fct-2177-"))
		taskDir = path.join(root, "tasks", TASK_ID)
		await fs.mkdir(taskDir, { recursive: true })
		globalStorageUri.fsPath = root
		tracker = new FileContextTracker(provider, TASK_ID)
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await fs.rm(root, { recursive: true, force: true })
	})

	it("restores the committed file-context list from an orphaned backup", async () => {
		await fs.writeFile(
			path.join(taskDir, `${BACKUP_PREFIX}1000_aaaa.tmp`),
			JSON.stringify(makeMetadata(["/workspace/committed.ts"])),
		)

		const metadata = await tracker.getTaskMetadata(TASK_ID)

		expect(metadata.files_in_context.map((entry) => entry.path)).toStrictEqual(["/workspace/committed.ts"])
		const restored = JSON.parse(await fs.readFile(path.join(taskDir, METADATA_FILE), "utf8")) as TaskMetadata
		expect(restored.files_in_context.map((entry) => entry.path)).toStrictEqual(["/workspace/committed.ts"])
		expect((await fs.readdir(taskDir)).filter((name) => name.endsWith(".tmp"))).toStrictEqual([])
	})

	it("keeps the existing empty default when no metadata file and no backup exist", async () => {
		const metadata = await tracker.getTaskMetadata(TASK_ID)

		expect(metadata).toStrictEqual({ files_in_context: [] })
		expect(await fs.readdir(taskDir)).toStrictEqual([])
	})

	it("keeps the committed entries when a save follows the recovered read", async () => {
		await fs.writeFile(
			path.join(taskDir, `${BACKUP_PREFIX}1000_bbbb.tmp`),
			JSON.stringify(makeMetadata(["/workspace/committed.ts"])),
		)

		await tracker.addFileToFileContextTracker(TASK_ID, "/workspace/added.ts", "read_tool")

		const saved = JSON.parse(await fs.readFile(path.join(taskDir, METADATA_FILE), "utf8")) as TaskMetadata
		expect(saved.files_in_context.map((entry) => entry.path)).toStrictEqual([
			"/workspace/committed.ts",
			"/workspace/added.ts",
		])
	})

	it("preserves both backups when recovery cannot choose between them", async () => {
		const tied = [
			path.join(taskDir, `${BACKUP_PREFIX}1000_cccc.tmp`),
			path.join(taskDir, `${BACKUP_PREFIX}1001_dddd.tmp`),
		]
		for (const backupPath of tied) {
			await fs.writeFile(backupPath, JSON.stringify(makeMetadata(["/workspace/committed.ts"])))
			await fs.utimes(backupPath, new Date(5000), new Date(5000))
		}
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		const metadata = await tracker.getTaskMetadata(TASK_ID)

		expect(metadata).toStrictEqual({ files_in_context: [] })
		expect(errorSpy).toHaveBeenCalledWith("Failed to read task metadata:", expect.anything())
		for (const backupPath of tied) {
			expect(await fs.readFile(backupPath, "utf8")).toContain("/workspace/committed.ts")
		}
		await expect(fs.access(path.join(taskDir, METADATA_FILE))).rejects.toThrow()
	})

	it("does not save an empty snapshot when the metadata read cannot complete", async () => {
		const metadataPath = path.join(taskDir, METADATA_FILE)
		const torn = '{"files_in_context": [{"path": "/workspace/committed.ts"'
		await fs.writeFile(metadataPath, torn)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		await tracker.addFileToFileContextTracker(TASK_ID, "/workspace/added.ts", "read_tool")

		expect(await fs.readFile(metadataPath, "utf8")).toBe(torn)
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("Failed to read task metadata"),
			expect.anything(),
		)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Skipped task metadata save"))

		// Deliberate: every later save is skipped too, because the file stays
		// unreadable until a human repairs it. Only the bytes are preserved here.
		await tracker.addFileToFileContextTracker(TASK_ID, "/workspace/second.ts", "read_tool")

		expect(await fs.readFile(metadataPath, "utf8")).toBe(torn)
	})

	// Reviewer finding 4840936989: a read that fails with EIO must not be
	// classified as missing, so the committed bytes stay unchanged.
	it.each(["EIO", "EACCES"])("keeps the committed bytes when the metadata read fails with %s", async (code) => {
		const metadataPath = path.join(taskDir, METADATA_FILE)
		const committed = JSON.stringify(makeMetadata(["/workspace/committed.ts"]))
		await fs.writeFile(metadataPath, committed)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		fsFault.failPath = metadataPath
		fsFault.code = code

		await tracker.addFileToFileContextTracker(TASK_ID, "/workspace/added.ts", "read_tool")

		fsFault.failPath = null
		expect(await fs.readFile(metadataPath, "utf8")).toBe(committed)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Skipped task metadata save"))
		expect(await fs.readdir(taskDir)).toStrictEqual([METADATA_FILE])
	})

	// Reviewer finding 4840936999: Roo's write must keep its edit-origin marker
	// even when the metadata read fails, or the watcher reports it as a user edit.
	it("keeps Roo's write out of the user-edit report when the metadata read fails", async () => {
		await fs.writeFile(path.join(taskDir, METADATA_FILE), '{"files_in_context": [')
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const changeHandlers: Array<() => void> = []
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockImplementation(
			() =>
				// Double assertion: the double provides only onDidChange, onDidCreate,
				// onDidDelete and dispose, which is all setupFileWatcher uses.
				({
					onDidChange: (handler: () => void) => {
						changeHandlers.push(handler)
						return { dispose: () => {} }
					},
					onDidCreate: () => ({ dispose: () => {} }),
					onDidDelete: () => ({ dispose: () => {} }),
					dispose: () => {},
				}) as unknown as vscode.FileSystemWatcher,
		)

		const rooPath = "/workspace/roo-write.ts"
		const userPath = "/workspace/user-write.ts"
		await tracker.trackFileContext(rooPath, "roo_edited")
		await tracker.trackFileContext(userPath, "read_tool")
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Skipped task metadata save"))

		// One watcher per tracked file: Roo's write first, then the user's file.
		expect(changeHandlers).toHaveLength(2)
		const [rooChange, userChange] = changeHandlers
		const trackingCalls = vi.spyOn(tracker, "trackFileContext")

		try {
			rooChange()
			expect(tracker.getAndClearRecentlyModifiedFiles()).toStrictEqual([])

			userChange()
			expect(tracker.getAndClearRecentlyModifiedFiles()).toStrictEqual([userPath])
			expect(trackingCalls).toHaveBeenCalledTimes(1)
			expect(trackingCalls).toHaveBeenCalledWith(userPath, "user_edited")
		} finally {
			// The watcher handler starts tracking without awaiting it. Wait for
			// every captured call, even when an assertion above fails, so the
			// tracking never outlives afterEach fixture cleanup.
			await Promise.all(trackingCalls.mock.results.map((result) => result.value))
		}
	})

	// Reviewer finding 4843712799: a watcher event for Roo's own write can arrive
	// while the metadata read is still pending. The edit-origin marker must exist
	// by then, or the event is classified as a user edit.
	it("keeps Roo's write out of the user-edit report when a watcher fires during the read", async () => {
		await fs.writeFile(path.join(taskDir, METADATA_FILE), JSON.stringify(makeMetadata(["/workspace/committed.ts"])))
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const changeHandlers: Array<() => void> = []
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockImplementation(
			() =>
				// Double assertion: the double provides only onDidChange, onDidCreate,
				// onDidDelete and dispose, which is all setupFileWatcher uses.
				({
					onDidChange: (handler: () => void) => {
						changeHandlers.push(handler)
						return { dispose: () => {} }
					},
					onDidCreate: () => ({ dispose: () => {} }),
					onDidDelete: () => ({ dispose: () => {} }),
					dispose: () => {},
				}) as unknown as vscode.FileSystemWatcher,
		)

		const rooPath = "/workspace/roo-write.ts"
		await tracker.setupFileWatcher(rooPath)
		const notify = changeHandlers[0]
		if (!notify) throw new Error("expected a watcher for the tracked file")

		// The watcher event lands in the middle of the metadata read.
		let delivered = false
		fsFault.onRead = () => {
			if (delivered) return
			delivered = true
			notify()
		}

		await tracker.trackFileContext(rooPath, "roo_edited")
		fsFault.onRead = null

		expect(delivered).toBe(true)
		expect(tracker.getAndClearRecentlyModifiedFiles()).toStrictEqual([])
		// readTaskMetadata logs "Failed to read task metadata:" plus the error, so a
		// one-argument negative assertion could not match it. Assert no error at all.
		expect(errorSpy).not.toHaveBeenCalled()
	})

	// Property: over the reachable recovery inputs, the read returns exactly the
	// committed entries and the following save keeps every one of them.
	it.each([
		{ committed: [] as string[], backupName: `${BACKUP_PREFIX}1000_eeee.tmp` },
		{ committed: ["/workspace/a.ts"], backupName: `${BACKUP_PREFIX}1000_ffff.tmp` },
		{
			committed: ["/workspace/a.ts", "/workspace/b.ts", "/workspace/c.ts"],
			backupName: `${BACKUP_PREFIX}2000_gggg.tmp`,
		},
	])("returns and keeps every committed entry recovered from $backupName", async ({ committed, backupName }) => {
		const committedPaths = committed
		await fs.writeFile(path.join(taskDir, backupName), JSON.stringify(makeMetadata(committedPaths)))

		const read = await tracker.getTaskMetadata(TASK_ID)
		expect(read.files_in_context.map((entry) => entry.path)).toStrictEqual(committedPaths)

		await tracker.addFileToFileContextTracker(TASK_ID, "/workspace/added.ts", "read_tool")
		const saved = JSON.parse(await fs.readFile(path.join(taskDir, METADATA_FILE), "utf8")) as TaskMetadata
		const savedPaths = saved.files_in_context.map((entry) => entry.path)
		expect(savedPaths).toContain("/workspace/added.ts")
		for (const committedPath of committedPaths) {
			expect(savedPaths).toContain(committedPath)
		}
	})
})
