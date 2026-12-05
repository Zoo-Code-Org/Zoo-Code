import * as fs from "fs/promises"
import type { BigIntStats } from "fs"
import * as fsSync from "fs"
import { execFile } from "child_process"
import type { ChildProcess } from "child_process"
import * as path from "path"

import {
	PostCommitDurabilityError,
	resolveLockKey,
	safeWriteText,
	StagingPathError,
	TargetExistsError,
	UnsupportedFilesystemError,
	TargetMovedError,
	AncestorReplacedError,
	OrphanedBackupError,
	OrphanedPublishedBackupError,
} from "../safeWriteText"

// Full mock for fs/promises — all methods are vi.fn() stubs
vi.mock("fs/promises", () => ({
	mkdir: vi.fn(),
	access: vi.fn(),
	rename: vi.fn(),
	link: vi.fn(),
	copyFile: vi.fn(),
	chmod: vi.fn(),
	unlink: vi.fn(),
	rmdir: vi.fn(),
	realpath: vi.fn(),
	stat: vi.fn(),
	lstat: vi.fn(),
	readlink: vi.fn(),
}))

// Full mock for fs — all sync methods are vi.fn() stubs. Stats is a bare
// class stub so tests can build minimal Stats stand-ins via its prototype.
vi.mock("fs", () => ({
	// Mirrors Node's value; the no-replace fallback passes it to copyFile.
	constants: { COPYFILE_EXCL: 1 },
	openSync: vi.fn(),
	writeSync: vi.fn(),
	closeSync: vi.fn(),
	mkdirSync: vi.fn(),
	fsyncSync: vi.fn(),
	chmodSync: vi.fn(),
	fchmodSync: vi.fn(),
	statSync: vi.fn(),
	Stats: class Stats {},
}))

// Mock child_process.execFile (callback-based — must invoke callback to resolve)
vi.mock("child_process", () => ({
	execFile: vi.fn((cmd, args, opts, cb) => {
		if (typeof cb === "function") cb(null)
	}),
}))

// Minimal stand-in for the ChildProcess that callback-form execFile returns.
const fakeChild = { kill: () => true } as unknown as ChildProcess

// Helper that mirrors safeWriteText's path resolution exactly
function _resolvedTarget(filePath: string): string {
	return path.resolve(filePath)
}
function _dirPath(filePath: string): string {
	return path.dirname(_resolvedTarget(filePath))
}
// Minimal Stats stand-in: the SUT only reads `.mode` from it.
// Async lstat stand-in: the SUT only asks whether the path is a link or a file.
// Built on the Stats prototype so the mock value still satisfies fsSync.Stats.
function _fileStats(isLink: boolean): fsSync.Stats {
	const s = Object.create(fsSync.Stats.prototype) as fsSync.Stats
	s.isSymbolicLink = () => isLink
	s.isFile = () => !isLink
	return s
}

function mockDefaults(): void {
	vi.resetAllMocks()
	// After resetAllMocks, vi.fn() returns undefined — restore promise defaults.
	vi.mocked(fs.mkdir).mockResolvedValue(undefined)
	vi.mocked(fs.access).mockResolvedValue(undefined)
	vi.mocked(fs.rename).mockResolvedValue(undefined)
	vi.mocked(fs.link).mockResolvedValue(undefined)
	vi.mocked(fs.unlink).mockResolvedValue(undefined)
	vi.mocked(fs.rmdir).mockResolvedValue(undefined)
	// Existing-target default: a regular 0o644 file.
	vi.mocked(fsSync.statSync).mockReturnValue(_stats(0o644))
	// Staged-file default: a regular file, not a link, so a caller-supplied
	// tempPath passes the location and file-type check by default.
	vi.mocked(fs.lstat).mockResolvedValue(_fileStats(false))
	// Ancestor-identity pin: default to one stable directory identity so the pin
	// passes unless a test overrides it.
	vi.mocked(fs.stat).mockResolvedValue(_dirIdentity(100n))
}

// BigIntStats stand-in for the ancestor pin: the SUT reads only dev/ino off it.
// BigIntStats is class-backed with no public constructor, so this is a
// last-resort double assertion (test-local, per AGENTS.md).
function _dirIdentity(ino: bigint): BigIntStats {
	return { dev: 1n, ino } as unknown as BigIntStats
}
function _stats(mode: number): fsSync.Stats {
	const s = Object.create(fsSync.Stats.prototype) as fsSync.Stats
	Object.assign(s, { mode })
	return s
}

// ── Test 1: staging file created then cleaned after success ────────────────

describe("safeWriteText", () => {
	beforeEach(() => {
		mockDefaults()
		// Default sync-write behaviour: report that all requested bytes were
		// written. The Buffer overload passes (fd, buffer, offset, length),
		// so the fourth argument is the requested length.
		vi.mocked(fsSync.writeSync).mockImplementation((...args: unknown[]) =>
			typeof args[3] === "number" ? args[3] : 0,
		)
	})

	describe("staging and cleanup", () => {
		it("creates a temp file in the staging dir, fsyncs it, renames to target, and cleans up on success", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1) // fd=1
			vi.mocked(fsSync.closeSync).mockReturnValue(undefined)

			await safeWriteText(targetPath, "hello world", { platform: "linux" })

			// staging dir was created with private permissions — use
			// stringContaining to handle Windows path resolution
			expect(fsSync.mkdirSync).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"), {
				recursive: true,
				mode: 0o700,
			})
			// a pre-existing staging dir is repaired to private permissions too
			expect(fsSync.chmodSync).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"), 0o700)

			// temp file was opened for writing with the existing target's mode
			// (default 0o644 from the statSync default mock)
			expect(fsSync.openSync).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), "w", 0o644)

			// content was written as a buffer (partial-write loop, full write)
			expect(fsSync.writeSync).toHaveBeenCalledWith(1, Buffer.from("hello world", "utf8"), 0, 11)

			// fsync (sync form) was called on the fd
			expect(fsSync.fsyncSync).toHaveBeenCalledWith(1)

			// file was closed
			expect(fsSync.closeSync).toHaveBeenCalledWith(1)

			// atomic rename happened — realpath mock returns targetPath, so that's the dest
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)

			// no unlink of temp (it's now the committed file; DACL skipped via platform:linux)
			expect(fs.unlink).not.toHaveBeenCalled()
		})

		it("removes the now-empty staging directory after a successful self-staged commit", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "hello", { platform: "linux" })

			// the staging subdir is removed best-effort after the commit rename
			// (stringContaining: the SUT and the test helper resolve Windows
			// drive-relative paths differently, as in the existing staging tests)
			expect(fs.rmdir).toHaveBeenCalledTimes(1)
			expect(fs.rmdir).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"))
			// the win32 DACL restore gate must stay closed on other platforms:
			// no icacls save or restore is attempted
			expect(execFile).not.toHaveBeenCalled()
		})

		it("still removes the staging directory when no options are supplied at all", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			// options is undefined: the self-staged check and the optional-chained
			// DACL runner lookup must not dereference it
			await expect(safeWriteText(targetPath, "hello")).resolves.toBeUndefined()

			expect(fs.rmdir).toHaveBeenCalledTimes(1)
			expect(fs.rmdir).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"))
			if (process.platform === "win32") {
				// default platform is win32: the DACL save + restore still ran
				// through the default icacls path (options?.execFileRunner must
				// not throw when options is undefined)
				expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2)
				expect(vi.mocked(fs.unlink)).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.acl"))
			}
		})

		it("does not remove the staging directory when the caller supplies its own tempPath", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const callerTemp = "/tmp/test-dir/caller-staged.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "hello", { platform: "linux", tempPath: callerTemp })

			// the caller owns its temp file's directory; safeWriteText must not
			// rmdir a directory it did not create
			expect(fs.rmdir).not.toHaveBeenCalled()
		})

		it("a failed staging-dir removal never fails the committed write", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fs.rmdir).mockRejectedValue(Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" }))

			await expect(safeWriteText(targetPath, "hello", { platform: "linux" })).resolves.toBeUndefined()

			// the commit rename still happened and the rmdir error was swallowed
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"), targetPath)
			expect(fs.rmdir).toHaveBeenCalledTimes(1)
			expect(fs.rmdir).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"))
		})

		it("gives each self-staged write its own staging directory so a concurrent write cannot remove it", async () => {
			const targetA = "/tmp/test-dir/target-a.txt"
			const targetB = "/tmp/test-dir/target-b.txt"
			vi.mocked(fs.realpath).mockImplementation((p) => Promise.resolve(p as string))
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetA, "a", { platform: "linux" })
			await safeWriteText(targetB, "b", { platform: "linux" })

			// Two self-staged writes in the same directory must not share one staging
			// directory: the first write's best-effort rmdir would otherwise delete the
			// directory the second write had created but not yet opened (ENOENT on openSync).
			const created = vi.mocked(fsSync.mkdirSync).mock.calls.map((c) => String(c[0]))
			const staging = created.filter((p) => p.includes(".file-safety-staging_"))
			expect(staging).toHaveLength(2)
			expect(staging[0]).not.toBe(staging[1])
			// Uniqueness comes from the documented name shape
			// <dir>/.file-safety-staging_<timestamp>_<random>: pinning the shape
			// keeps the separator and the random suffix meaningful, not just the prefix.
			for (const dir of staging) {
				expect(dir).toMatch(/\.file-safety-staging_\d+_[a-z0-9]+$/)
			}
			const removed = vi.mocked(fs.rmdir).mock.calls.map((c) => String(c[0]))
			expect(removed).toEqual([staging[0], staging[1]])
		})

		it("removes its own staging directory when a self-staged write fails", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fs.rename).mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }))

			await expect(safeWriteText(targetPath, "hello", { platform: "linux" })).rejects.toThrow("EACCES")

			// The failed write's temp file is unlinked, then the directory it
			// created is removed — a failed write must not leave an empty
			// .file-safety-staging directory behind.
			// mkdirSync created this write's staging directory; the temp file lives
			// inside it, so the unlink targets a path under that directory.
			const staging = vi.mocked(fsSync.mkdirSync).mock.calls.map((c) => String(c[0]))
			expect(staging).toHaveLength(1)
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining(staging[0]))
			expect(fs.rmdir).toHaveBeenCalledWith(staging[0])
			// The directory is only empty after its temp file is gone, so the
			// unlink must happen before the rmdir.
			expect(vi.mocked(fs.unlink).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(fs.rmdir).mock.invocationCallOrder[0],
			)
		})

		it("does not remove a staging directory it did not create when a caller-staged write fails", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const callerTemp = "/tmp/test-dir/caller-staged.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fs.rename).mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }))

			await expect(
				safeWriteText(targetPath, "hello", { platform: "linux", tempPath: callerTemp }),
			).rejects.toThrow("EACCES")

			// The caller owns that directory: only the caller's temp file is cleaned,
			// never a rmdir of a directory safeWriteText never created.
			expect(fs.unlink).toHaveBeenCalledWith(callerTemp)
			expect(fs.rmdir).not.toHaveBeenCalled()
		})

		it("rejects a supplied staging path that names the publish target", async () => {
			// resolvePublishTarget realpaths the target (identity here) and compares
			// the supplied staging path against that resolved target, so both sides
			// must use this platform's path module rather than a posix literal.
			vi.mocked(fs.realpath).mockImplementation(async (p) => p.toString())
			const targetPath = path.resolve("/tmp/test-dir/target.txt")
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await expect(
				safeWriteText(targetPath, "hello", { platform: "linux", tempPath: targetPath }),
			).rejects.toThrow(StagingPathError)

			// Rejected before staging touches anything: the target file stays the
			// target's own, never a staging candidate that could rename onto itself.
			expect(fsSync.openSync).not.toHaveBeenCalled()
			expect(fs.rename).not.toHaveBeenCalled()
		})
	})

	// ── Test 2: fsync ordering ───────────────────────────────────────────────

	describe("fsync ordering", () => {
		it("calls fsync on the fd before close, and rename after close", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// Verify call order: openSync(temp) → writeSync → fsyncSync(temp)
			// → closeSync(temp) → rename. On POSIX the target directory and then
			// the directory above it are opened and fsynced after the commit rename,
			// so openSync/fsyncSync/closeSync each have three calls.
			expect(vi.mocked(fsSync.openSync).mock.calls.length).toBe(3)
			expect(vi.mocked(fsSync.writeSync).mock.calls.length).toBe(1)
			expect(vi.mocked(fsSync.fsyncSync).mock.calls.length).toBe(3)
			expect(vi.mocked(fsSync.closeSync).mock.calls.length).toBe(3)

			// the temp file was fully closed before the commit rename
			expect(vi.mocked(fsSync.closeSync).mock.calls[0][0]).toBe(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
			// The title promises the order, so compare the invocations rather than
			// only count them: a rename before closeSync, or a close before fsync,
			// would not be a durable commit.
			const fsyncOrder = vi.mocked(fsSync.fsyncSync).mock.invocationCallOrder[0]
			const closeOrder = vi.mocked(fsSync.closeSync).mock.invocationCallOrder[0]
			const renameOrder = vi.mocked(fs.rename).mock.invocationCallOrder[0]
			expect(fsyncOrder).toBeLessThan(closeOrder)
			expect(closeOrder).toBeLessThan(renameOrder)
		})
	})

	// ── Test 3: simulated failure between write and rename leaves target intact ──

	describe("crash/torn-write safety", () => {
		it("simulated failure between fsync and rename leaves the target byte-identical and no temp left behind", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fs.rename).mockRejectedValue(new Error("ENOSPC"))

			await expect(safeWriteText(targetPath, "new data", { platform: "linux" })).rejects.toThrow("ENOSPC")

			// rename was attempted (the failure point)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)

			// temp file was cleaned up on failure
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))

			// backup was NOT created (backup:false by default), so target is untouched
			// The only rename call was temp→target, not a rollback rename
			expect(fs.rename).toHaveBeenCalledTimes(1)
		})

		it("a post-commit backup cleanup failure is retried: the target stays committed and the retry clears", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			const backupUnlinks: string[] = []
			// The post-commit backup unlink (SUT step 6) fails on its first attempt. What makes
			// the write still succeed is that step 6 retries once, so the retry is asserted here
			// instead of being described as a swallow - the swallow is the success path at the
			// failure-path unlink, which the failure-path describe pins separately.
			vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
				const asString = String(candidate)
				if (asString.includes("safeWriteText.bak_")) {
					backupUnlinks.push(asString)
					if (backupUnlinks.length === 1) {
						throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
					}
				}
			})

			await safeWriteText(targetPath, "data", { backup: true, platform: "linux" })

			// the commit rename (temp -> target) still happened; it is the only rename
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)

			// the failing cleanup was the post-commit backup unlink, attempted twice: attempt
			// one hit EPERM and attempt two is the retry that cleared it
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
			expect(backupUnlinks).toHaveLength(2)

			// the staging temp was already committed by the rename; nothing
			// temp-shaped is unlinked afterwards
			expect(fs.unlink).not.toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		})
	})

	// ── Ancestor-directory durability: the chain step 4b leaves above the target directory ──

	describe("ancestor durability", () => {
		it("fsyncs the directory above the target directory after the commit, and stops below the volume root", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const dirPath = path.dirname(targetPath)
			const ancestor = path.dirname(dirPath)
			const aboveAncestor = path.dirname(ancestor)
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// The commit rename dirties two directory entries: the one inside dirPath that
			// points at the target, and the one inside dirPath's parent that points at
			// dirPath. The row above pins the first; this row pins the second, opened after
			// the commit under its own descriptor, synced and closed again. The directory
			// above that one is not opened: an entry written before this write existed cannot
			// be made durable by this write, and its own fsync is the volume's cost to carry.
			const opened = vi.mocked(fsSync.openSync).mock.calls.map((call: unknown[]) => String(call[0]))
			expect(opened).toContain(ancestor)
			expect(opened).not.toContain(aboveAncestor)
			expect(vi.mocked(fsSync.fsyncSync).mock.calls.length).toBe(3)
			expect(vi.mocked(fsSync.closeSync).mock.calls.length).toBe(3)
			const ancestorOpenOrder = vi.mocked(fsSync.openSync).mock.invocationCallOrder[opened.indexOf(ancestor)]
			expect(ancestorOpenOrder).toBeGreaterThan(vi.mocked(fs.rename).mock.invocationCallOrder[0])
		})

		it("reports an ancestor that cannot be opened as a durability failure, with the content still published", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const ancestor = path.dirname(path.dirname(targetPath))
			const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			// The staging file and the target directory open normally; only the walk above
			// them fails. Today that ancestor is never opened, so this is a failure mode the
			// new step introduces, and it is the price of claiming durability for a nested
			// path: the promise is not granted by a chain with a hole in it.
			vi.mocked(fsSync.openSync).mockImplementation((candidate) => {
				if (String(candidate) === ancestor) {
					throw eacces
				}
				return 1
			})

			let failure: unknown = null
			try {
				await safeWriteText(targetPath, "data", { platform: "linux" })
			} catch (error: unknown) {
				failure = error
			}

			expect(failure).toBeInstanceOf(PostCommitDurabilityError)
			if (failure instanceof PostCommitDurabilityError) {
				// The content is at the target and the contract is unchanged: the error names
				// the target it can still be found at, and carries the ancestor failure as its
				// cause rather than replacing it.
				expect(failure.targetPath).toBe(targetPath)
				expect(failure.cause).toBe(eacces)
			}
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
			// Nothing after the commit removes the published name or its staging name.
			expect(fs.unlink).not.toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
			expect(fs.unlink).not.toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
		})

		it("leaves the ancestor chain alone on Windows, where a directory cannot be opened for fsync", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const ancestor = path.dirname(path.dirname(targetPath))
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "win32" })

			// Windows keeps today's behaviour exactly: the target directory itself is not
			// opened after the commit either, because opening a directory for fsync fails
			// there, so the step that walks above it must stay closed on that platform.
			const opened = vi.mocked(fsSync.openSync).mock.calls.map((call: unknown[]) => String(call[0]))
			expect(opened).not.toContain(path.dirname(targetPath))
			expect(opened).not.toContain(ancestor)
			expect(vi.mocked(fsSync.fsyncSync).mock.calls.length).toBe(1)
		})
	})

	// ── Test 4: backup:true keeps old safeWriteJson semantics incl. rollback ──

	describe("backup:true", () => {
		it("copies target -> backup before commit without moving the target, deletes the copy on success", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "new data", { backup: true })

			// target was accessed (exists check)
			expect(fs.access).toHaveBeenCalledWith(targetPath)

			// The backup is a copy: the canonical target is never moved away, so readers
			// never see a missing file and no later step can clobber a concurrent publish.
			expect(fs.copyFile).toHaveBeenCalledWith(targetPath, expect.stringContaining("safeWriteText.bak_"))
			expect(fs.rename).not.toHaveBeenCalledWith(targetPath, expect.stringContaining("safeWriteText.bak_"))

			// the only rename is the atomic commit temp -> target
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)

			// backup copy was deleted on success
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
		})

		it("a failed commit does not move the target, so nothing has to be rolled back", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// The commit rename is the only rename in the flow and it fails.
			vi.mocked(fs.rename).mockRejectedValue(new Error("ENOSPC"))

			await expect(safeWriteText(targetPath, "new data", { backup: true })).rejects.toThrow("ENOSPC")

			// The target never left its path, so there is no restore rename and the
			// pre-write content is still what a reader sees at targetPath.
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(fs.copyFile).toHaveBeenCalledWith(targetPath, expect.stringContaining("safeWriteText.bak_"))

			// Both the backup copy and the staging temp are cleaned up on failure.
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		})

		it("retries the post-commit backup removal and succeeds when the retry clears", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			const backupUnlinks: string[] = []
			vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
				const asString = String(candidate)
				if (asString.includes("safeWriteText.bak_")) {
					backupUnlinks.push(asString)
					// The first attempt hits a transient Windows handle; the retry succeeds.
					if (backupUnlinks.length === 1) {
						throw Object.assign(new Error("EBUSY"), { code: "EBUSY" })
					}
				}
			})

			await safeWriteText(targetPath, "new data", { backup: true })

			expect(backupUnlinks).toHaveLength(2)
		})

		it("surfaces an orphaned pre-write copy instead of returning success", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
				if (String(candidate).includes("safeWriteText.bak_")) {
					throw Object.assign(new Error("EPERM"), { code: "EPERM" })
				}
			})

			const error = await safeWriteText(targetPath, "new data", { backup: true }).catch(
				(caught: unknown) => caught,
			)

			expect(error).toBeInstanceOf(OrphanedPublishedBackupError)
			const orphan = error as OrphanedPublishedBackupError
			expect(orphan.orphanedBackupPath).toContain("safeWriteText.bak_")
			expect(orphan.publishedPath).toBe(targetPath)
			// Two attempts, then the failure is reported instead of swallowed.
			expect(
				vi.mocked(fs.unlink).mock.calls.filter((call) => String(call[0]).includes("safeWriteText.bak_")),
			).toHaveLength(2)
		})

		it("creates the backup privately before its content exists, then fsyncs it", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "new data", { backup: true })

			// The destination must exist with a private mode before copyFile writes anything
			// into it: copyFile chooses the destination mode itself, so a restrictive target
			// could otherwise leave a group/world-readable copy that a later chmod cannot
			// undo. "wx" also means a pre-existing path is never silently reused.
			const seedOpen = vi.mocked(fsSync.openSync).mock.calls.find(function (call) {
				return String(call[0]).includes("safeWriteText.bak_") && call[1] === "wx"
			})
			expect(seedOpen).toBeDefined()
			expect(seedOpen?.[2]).toBe(0o600)
			const seedOrder = vi.mocked(fsSync.openSync).mock.invocationCallOrder[
				vi.mocked(fsSync.openSync).mock.calls.indexOf(seedOpen!)
			]
			expect(seedOrder).toBeLessThan(vi.mocked(fs.copyFile).mock.invocationCallOrder[0])

			// The chmod keeps a copied read-only attribute (Windows) from breaking the fsync
			// open, and keeps a backup of a permissive file private.
			expect(fs.copyFile).toHaveBeenCalledWith(targetPath, expect.stringContaining("safeWriteText.bak_"))
			expect(fs.chmod).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"), 0o600)
			expect(vi.mocked(fs.chmod).mock.invocationCallOrder[0]).toBeGreaterThan(
				vi.mocked(fs.copyFile).mock.invocationCallOrder[0],
			)

			// The copy is then opened for fsync with the writable flag.
			const backupOpen = vi.mocked(fsSync.openSync).mock.calls.find(function (call) {
				return String(call[0]).includes("safeWriteText.bak_") && call[1] === "r+"
			})
			expect(backupOpen).toBeDefined()
		})

		it("a failed backup flush is reported and leaves no partial backup behind", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// The copy lands, but the fsync of the copy fails: the retained content is not
			// known to be durable, so the write must not proceed on a half-written backup.
			// The staged temp is fsynced earlier with a different handle, so target the
			// backup's fd specifically.
			vi.mocked(fsSync.openSync).mockImplementation((p: unknown) =>
				String(p).includes("safeWriteText.bak_") ? 7 : 1,
			)
			vi.mocked(fsSync.fsyncSync).mockImplementation((fd: unknown) => {
				if (fd === 7) {
					throw new Error("EIO")
				}
			})

			await expect(safeWriteText(targetPath, "new data", { backup: true, platform: "linux" })).rejects.toThrow(
				"EIO",
			)

			// Nothing was published, and the incomplete copy is removed rather than left
			// next to the target looking like a usable backup.
			expect(fs.rename).not.toHaveBeenCalled()
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		})

		it("carries the leftover path when the partial backup cannot be removed either", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockImplementation((p: unknown) =>
				String(p).includes("safeWriteText.bak_") ? 7 : 1,
			)
			vi.mocked(fsSync.fsyncSync).mockImplementation((fd: unknown) => {
				if (fd === 7) {
					throw new Error("EIO")
				}
			})
			let unlinkAttempts = 0
			vi.mocked(fs.unlink).mockImplementation(async (p: unknown) => {
				if (String(p).includes("safeWriteText.bak_")) {
					unlinkAttempts++
				}
				throw Object.assign(new Error("EPERM"), { code: "EPERM" })
			})

			// The copy failed and the locked leftover could not be unlinked even after the
			// retry. Dropping the path would leave a partial copy of the previous content on
			// disk with no reference to it anywhere, so the error carries it.
			const error = await safeWriteText(targetPath, "new data", {
				backup: true,
				platform: "linux",
			}).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(OrphanedBackupError)
			const orphan = error as OrphanedBackupError
			expect(orphan.orphanedBackupPath).toContain("safeWriteText.bak_")
			expect(orphan.message).toContain("safeWriteText.bak_")
			expect(orphan.message).toContain("EPERM")
			expect(orphan.originalError).toBeInstanceOf(Error)
			expect((orphan.originalError as Error).message).toBe("EIO")
			expect(orphan.cause).toBe(orphan.originalError)
			expect(unlinkAttempts).toBe(2)
			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("a backup copy that fails part-way is removed, not left as a usable-looking backup", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// The destination is seeded with openSync("wx") BEFORE any content exists at it,
			// and the copy then fails part-way: the name is there, holding a partial copy of
			// nothing usable. Cleanup has to key off the attempt, not off a copy that
			// succeeded, or this file outlives the failed write beside the target.
			vi.mocked(fs.copyFile).mockRejectedValue(Object.assign(new Error("EIO"), { code: "EIO" }))

			await expect(safeWriteText(targetPath, "new data", { backup: true, platform: "linux" })).rejects.toThrow(
				"EIO",
			)

			// Nothing was published, and the half-written copy is removed rather than left
			// next to the target looking like a backup someone could restore.
			expect(fs.rename).not.toHaveBeenCalled()
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		})

		it("backup:true when target does not exist: no backup created, just commit", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// fs.access resolves for dirPath check, but rejects for target check (backup path)
			vi.mocked(fs.access).mockImplementation(async (p) => {
				if (typeof p === "string" && p.endsWith("target.txt")) throw { code: "ENOENT" }
			})

			await safeWriteText(targetPath, "new data", { backup: true, platform: "linux" })

			// no backup rename (target didn't exist)
			expect(fs.access).toHaveBeenCalledWith(targetPath)

			// only one rename: temp -> target
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)

			// no unlink (no backup to delete; DACL skipped via platform:linux)
			expect(fs.unlink).not.toHaveBeenCalled()
		})
	})

	// ── Test 5: win32 DACL path ──────────────────────────────────────────────

	describe("win32 DACL", () => {
		it.skipIf(process.platform !== "win32")(
			"copies target DACL onto staging file via icacls before rename on Windows",
			async () => {
				const targetPath = "/tmp/test-dir/target.txt"
				vi.mocked(fs.realpath).mockResolvedValue(targetPath)
				await safeWriteText(targetPath, "data", { platform: "win32" })

				// icacls dump + restore were called (execFile is callback-based mock)
				expect(execFile).toHaveBeenCalledTimes(2)
			},
		)

		it("non-win32: DACL path is unreachable when platform is not win32", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// icacls was NOT called on non-win32
			expect(execFile).not.toHaveBeenCalled()
		})

		it("win32 DACL failure falls back to plain rename (never fails the write)", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// icacls dump fails — the callback-based mock must invoke cb with an error.
			vi.mocked(execFile).mockImplementation((_cmd, _args, _opts, cb) => {
				if (typeof cb === "function") cb(new Error("icacls error"), "", "")
				return fakeChild
			})

			await safeWriteText(targetPath, "data", { platform: "win32" })

			// write succeeded despite icacls failure (fallback to plain rename)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining(".file-safety-staging"), targetPath)
			// one icacls attempt only: a failed DACL apply must not try to restore
			expect(execFile).toHaveBeenCalledTimes(1)
		})

		it("win32 DACL: a partial dump left by a failed save is removed and never restored", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// icacls save fails — a real icacls may have written a partial dump
			// before erroring, so the dump path must be cleaned up and must never
			// be used for a restore.
			vi.mocked(execFile).mockImplementation((_cmd, _args, _opts, cb) => {
				if (typeof cb === "function") cb(new Error("icacls save error"), "", "")
				return fakeChild
			})

			await safeWriteText(targetPath, "data", { platform: "win32" })

			// write committed; only the save was attempted (no restore from a failed dump)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(execFile).toHaveBeenCalledTimes(1)
			const saveArgs = vi.mocked(execFile).mock.calls[0]?.[1]
			expect(saveArgs?.[1]).toBe("/save")
			// the dump path (possibly partially created by icacls) was unlinked
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.acl"))
		})

		it("win32 DACL save args are [targetPath, /save, dumpPath, /T] before backup rename", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { backup: true, platform: "win32" })

			// icacls was called twice (save + restore)
			expect(execFile).toHaveBeenCalledTimes(2)

			// First call: save DACL from target before backup rename
			const firstCall = vi.mocked(execFile).mock.calls[0]
			expect(firstCall[0]).toBe("icacls")
			expect(firstCall[1]).toEqual([targetPath, "/save", expect.stringContaining("safeWriteText.acl"), "/T"])

			// Second call: restore DACL onto directory after commit rename
			const secondCall = vi.mocked(execFile).mock.calls[1]
			expect(secondCall[0]).toBe("icacls")
			expect(secondCall[1]).toEqual([
				expect.stringContaining("/tmp/test-dir"),
				"/restore",
				expect.stringContaining("safeWriteText.acl"),
			])

			// dump file was unlinked after restore
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.acl"))
		})

		it("win32 DACL: dump is unlinked even when restore fails", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			// icacls save succeeds, restore fails
			let callCount = 0
			vi.mocked(execFile).mockImplementation((_cmd, _args, _opts, cb) => {
				callCount++
				if (typeof cb === "function") {
					cb(callCount === 1 ? null : new Error("icacls restore error"), "", "")
				}
				return fakeChild
			})

			await safeWriteText(targetPath, "data", { platform: "win32" })

			// write succeeded despite restore failure (best-effort)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
			expect(fs.rename).toHaveBeenCalledTimes(1)

			// dump file was still unlinked in finally
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.acl"))
		})

		it("win32 DACL: when target does not exist, no save/restore/dump", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			// fs.access rejects for targetPath (ENOENT), but resolves for dirPath
			vi.mocked(fs.access).mockImplementation(async (p) => {
				if (typeof p === "string" && p.endsWith("target.txt")) throw { code: "ENOENT" }
				return undefined
			})

			await safeWriteText(targetPath, "data", { platform: "win32" })

			// icacls was NOT called (target absent → skip DACL entirely)
			expect(execFile).not.toHaveBeenCalled()

			// no dump file created or unlinked
			expect(fs.unlink).not.toHaveBeenCalled()
		})
	})

	// ── Test 6: pre-written temp path (tempPath option) ──────────────────────

	describe("pre-written temp path", () => {
		it("uses the provided tempPath, fsyncs it, and renames to target", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			const customTempPath = "/tmp/test-dir/custom-temp.tmp"

			// platform:linux skips DACL entirely so this test focuses on tempPath only
			await safeWriteText(targetPath, "", { tempPath: customTempPath, platform: "linux" })

			// openSync was called on the custom temp path (r+ mode for fsync)
			expect(fsSync.openSync).toHaveBeenCalledWith(customTempPath, "r+")

			// fsync was called
			expect(fsSync.fsyncSync).toHaveBeenCalledWith(1)

			// rename happened — realpath mock returns targetPath
			expect(fs.rename).toHaveBeenCalledWith(customTempPath, targetPath)

			// no unlink of custom temp (caller's concern; DACL skipped via platform:linux)
			expect(fs.unlink).not.toHaveBeenCalled()

			// a caller-supplied tempPath must not create the staging directory
			expect(fsSync.mkdirSync).not.toHaveBeenCalled()
		})

		it("publishes a caller-supplied staging name spelled as a Windows 8.3 short path", async () => {
			// The publish target is canonical: resolvePublishTarget obtains it through fs.realpath, and on
			// Windows that call expands an 8.3 short name. A caller whose temp-directory name is longer than
			// eight characters gets the short spelling from os.tmpdir() - RUNNER~1 is the alias of the
			// runneradmin account directory on a CI runner - so one directory reaches this write in two
			// spellings. The double below is not "every path is the same path": it rewrites only paths that
			// carry the short prefix, which is the behaviour measured on a Windows host with an alias, where
			// fs.realpath expands the short form and fs.realpathSync does not.
			const canonicalDir = path.resolve("/tmp/test-dir")
			const shortDir = path.resolve("/tmp/TEST-D~1")
			const targetPath = path.join(canonicalDir, "target.txt")
			const shortTempPath = path.join(shortDir, "custom-temp.tmp")
			vi.mocked(fs.realpath).mockImplementation(async (p) => {
				const s = String(p)
				return s.startsWith(shortDir) ? canonicalDir + s.slice(shortDir.length) : s
			})
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "", { tempPath: shortTempPath, platform: "linux" })

			// One directory, two spellings: the guard may not read the short form as a second location, and
			// the name the caller staged under is the name that gets published.
			expect(fs.rename).toHaveBeenCalledWith(shortTempPath, targetPath)
			expect(fsSync.openSync).toHaveBeenCalledWith(shortTempPath, "r+")
			expect(fsSync.mkdirSync).not.toHaveBeenCalled()
		})

		it("refuses a staging name that names the target even in its short spelling", async () => {
			// "Naming the target is not staging it" has to survive the same spelling difference, and it
			// comes out of the same realpath result as the location check above: a caller that hands over
			// the target 8.3 short name is naming the target, and comparing it against the canonical target
			// in literal form would let the publish rename a file onto itself.
			const canonicalDir = path.resolve("/tmp/test-dir")
			const shortDir = path.resolve("/tmp/TEST-D~1")
			const targetPath = path.join(canonicalDir, "target.txt")
			const shortTargetSpelling = path.join(shortDir, "target.txt")
			vi.mocked(fs.realpath).mockImplementation(async (p) => {
				const s = String(p)
				return s.startsWith(shortDir) ? canonicalDir + s.slice(shortDir.length) : s
			})
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await expect(
				safeWriteText(targetPath, "", { tempPath: shortTargetSpelling, platform: "linux" }),
			).rejects.toThrow(StagingPathError)

			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("propagates a non-ENOENT realpath failure on the staging name instead of relabelling it", async () => {
			// Canonicalising the staging name can fail for reasons that say nothing about spelling: an
			// ancestor that cannot be read, a symlink loop in the middle of the path. Swallowing those and
			// falling back to the literal compare would turn a real failure into a location error the caller
			// cannot act on, so the guard catch accepts ENOENT and nothing else.
			const canonicalDir = path.resolve("/tmp/test-dir")
			const shortDir = path.resolve("/tmp/TEST-D~1")
			const targetPath = path.join(canonicalDir, "target.txt")
			const shortTempPath = path.join(shortDir, "custom-temp.tmp")
			const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
			vi.mocked(fs.realpath).mockImplementation(async (p) =>
				String(p) === shortTempPath ? Promise.reject(eacces) : Promise.resolve(String(p)),
			)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			const error = await safeWriteText(targetPath, "", {
				tempPath: shortTempPath,
				platform: "linux",
			}).catch((reason: unknown) => reason)

			// The failure the filesystem reported, not StagingPathError in disguise.
			expect(error).not.toBeInstanceOf(StagingPathError)
			expect(error).toMatchObject({ message: "EACCES: permission denied" })
			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("keeps the location refusal when the staging name is not there yet (ENOENT)", async () => {
			// ENOENT is the one realpath failure the guard may swallow, and swallowing it must not become a
			// new failure mode: a caller that has not created its staging file yet still gets today's
			// refusal, in the same words, rather than a realpath error dressed up as a path problem.
			// The refusal is also what a swallowed ENOENT falls back to, so this row is what pins the
			// swallow to one error code.
			const canonicalDir = path.resolve("/tmp/test-dir")
			const shortDir = path.resolve("/tmp/TEST-D~1")
			const targetPath = path.join(canonicalDir, "target.txt")
			const shortTempPath = path.join(shortDir, "custom-temp.tmp")
			const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
			vi.mocked(fs.realpath).mockImplementation(async (p) =>
				String(p) === shortTempPath ? Promise.reject(enoent) : Promise.resolve(String(p)),
			)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await expect(safeWriteText(targetPath, "", { tempPath: shortTempPath, platform: "linux" })).rejects.toThrow(
				/must sit in the target's directory/,
			)

			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("applies the existing target's mode to a caller-supplied tempPath before publishing", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.statSync).mockReturnValue(_stats(0o600))
			vi.mocked(fsSync.openSync).mockReturnValue(2)

			const customTempPath = "/tmp/test-dir/custom-temp.tmp"

			await safeWriteText(targetPath, "", { tempPath: customTempPath, platform: "linux" })

			// the caller-staged temp is fchmod'd to the restrictive target mode so
			// the atomic rename cannot widen a 0o600 target (CWE-732 regression)
			expect(fsSync.fchmodSync).toHaveBeenCalledWith(2, 0o600)
			expect(fsSync.openSync).toHaveBeenCalledWith(customTempPath, "r+")
			expect(fs.rename).toHaveBeenCalledWith(customTempPath, targetPath)
		})

		it("keeps the temp's default mode when the target does not exist yet (ENOENT)", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
			vi.mocked(fsSync.statSync).mockImplementation(() => {
				throw enoent
			})
			vi.mocked(fsSync.openSync).mockReturnValue(2)

			const customTempPath = "/tmp/test-dir/custom-temp.tmp"

			await safeWriteText(targetPath, "", { tempPath: customTempPath, platform: "linux" })

			// no existing target, so nothing to preserve and no fchmod on the temp
			expect(fsSync.fchmodSync).not.toHaveBeenCalled()
			expect(fs.rename).toHaveBeenCalledWith(customTempPath, targetPath)
		})

		it("propagates a non-ENOENT stat failure rather than defaulting the mode (caller-staged)", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
			vi.mocked(fsSync.statSync).mockImplementation(() => {
				throw eacces
			})
			vi.mocked(fsSync.openSync).mockReturnValue(2)

			const customTempPath = "/tmp/test-dir/custom-temp.tmp"

			// A target that cannot be stat'd is not a fresh target: publishing with
			// the default mode would widen a restrictive target through the rename.
			await expect(
				safeWriteText(targetPath, "", { tempPath: customTempPath, platform: "linux" }),
			).rejects.toThrow("EACCES")
			expect(fsSync.fchmodSync).not.toHaveBeenCalled()
			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("propagates a non-ENOENT stat failure rather than defaulting the mode (self-staged)", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			const eio = Object.assign(new Error("EIO: i/o error"), { code: "EIO" })
			vi.mocked(fsSync.statSync).mockImplementation(() => {
				throw eio
			})

			// The mode is read before the temp is opened, so a real I/O failure stops
			// the write before anything is staged.
			await expect(safeWriteText(targetPath, "hello world", { platform: "linux" })).rejects.toThrow("EIO")
			expect(fsSync.openSync).not.toHaveBeenCalled()
			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("opens the temp before applying a read-only target's mode (0o444 does not block the open)", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.statSync).mockReturnValue(_stats(0o444))
			vi.mocked(fsSync.openSync).mockReturnValue(3)

			const customTempPath = "/tmp/test-dir/custom-temp.tmp"

			await safeWriteText(targetPath, "", { tempPath: customTempPath, platform: "linux" })

			// a 0o444 target must not make openSync(tempPath, "r+") fail: the mode
			// is applied with fchmodSync on the already-open fd, after the open
			expect(fsSync.openSync).toHaveBeenCalledWith(customTempPath, "r+")
			expect(fsSync.fchmodSync).toHaveBeenCalledWith(3, 0o444)
			const openIdx = vi.mocked(fsSync.openSync).mock.invocationCallOrder[0]
			const fchmodIdx = vi.mocked(fsSync.fchmodSync).mock.invocationCallOrder[0]
			expect(openIdx).toBeLessThan(fchmodIdx)
			expect(fs.rename).toHaveBeenCalledWith(customTempPath, targetPath)
		})

		it("applies the existing target's exact mode to the self-staged temp (umask must not narrow it)", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.statSync).mockReturnValue(_stats(0o664))
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// openSync's creation mode is narrowed by the process umask (0o664 -> 0o644 with
			// the common 0o022), and the rename publishes the temp's mode onto the target,
			// so the existing target's mode must be applied on the fd before the commit.
			expect(fsSync.fchmodSync).toHaveBeenCalledWith(1, 0o664)
			const openIdx = vi.mocked(fsSync.openSync).mock.invocationCallOrder[0]
			const fchmodIdx = vi.mocked(fsSync.fchmodSync).mock.invocationCallOrder[0]
			expect(openIdx).toBeLessThan(fchmodIdx)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
		})

		it("a failed post-commit directory fsync does not roll the backup back over the published content", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const dirPath = path.dirname(targetPath)
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			// The file fd opens normally; the parent-directory open after the commit
			// rename fails, which is the post-commit durability failure.
			vi.mocked(fsSync.openSync).mockImplementation((target) => {
				if (String(target) === dirPath) throw new Error("EBADF")
				return 1
			})

			await expect(safeWriteText(targetPath, "new data", { backup: true, platform: "linux" })).rejects.toThrow(
				PostCommitDurabilityError,
			)

			// The commit rename already published the new content, and the backup was only
			// ever a copy: the target was never moved, so there is nothing to rename back.
			expect(fs.copyFile).toHaveBeenCalledWith(targetPath, expect.stringContaining("safeWriteText.bak_"))
			expect(fs.rename).toHaveBeenCalledTimes(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)

			// The durability failure is reported, not swallowed - and the backup copy is not
			// left beside the target where no caller could find it.
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
		})

		it("does not fchmod the self-staged temp for a fresh target", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
			vi.mocked(fsSync.statSync).mockImplementation(() => {
				throw enoent
			})
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// Nothing exists to preserve: the default creation mode is the intended one.
			expect(fsSync.fchmodSync).not.toHaveBeenCalled()
		})
		// Minimal lstat stand-in carrying an identity, for the checks that compare the staging name
		// across awaits. Built on the Stats prototype so the value still satisfies fsSync.Stats.
		function _identityStats(dev: number, ino: number): fsSync.Stats {
			const s = Object.create(fsSync.Stats.prototype) as fsSync.Stats
			s.isSymbolicLink = () => false
			s.isFile = () => true
			Object.assign(s, { dev, ino })
			return s
		}

		it("rejects a caller-supplied staging name that became a link before the mode pass", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			// Validation sees a regular file at the supplied name. By the time the mode pass opens
			// it, the name is a symlink: chmod would touch somebody else's inode and the rename
			// would publish somebody else's bytes.
			vi.mocked(fs.lstat).mockResolvedValueOnce(_identityStats(1, 100)).mockResolvedValueOnce(_fileStats(true))
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await expect(
				safeWriteText(targetPath, "data", { tempPath: "/tmp/test-dir/caller.tmp", platform: "linux" }),
			).rejects.toThrow(StagingPathError)

			expect(fsSync.openSync).not.toHaveBeenCalled()
			expect(fs.chmod).not.toHaveBeenCalled()
			expect(fs.rename).not.toHaveBeenCalled()
		})
	})

	// ── Test 7: symlink handling (Finding 4 regression test) ─────────────────

	describe("symlink handling", () => {
		it("a write through a symlink commits onto the resolved referent, never the link path", async () => {
			const linkPath = "/tmp/links/link.txt"
			const referentPath = "/tmp/targets/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(referentPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(linkPath, "new-content", { platform: "linux" })

			// The commit rename must target the realpath result (the referent), never the link itself —
			// that is what guarantees a write through a symlink replaces the referent's content
			// and preserves the link.
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), referentPath)
			expect(fs.rename).not.toHaveBeenCalledWith(expect.anything(), linkPath)
		})

		it("when realpath reports ENOENT (target absent), uses the given path as-is", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
			// lstat reports the path itself as absent, so this is a new target and
			// the fallback is allowed.
			vi.mocked(fs.lstat).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// rename still happened with the fallback path (path.resolve on /tmp → C:\tmp)
			const resolvedFallback = _resolvedTarget(targetPath)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), resolvedFallback)
		})

		it("propagates a dangling symlink instead of writing through the link path", async () => {
			// realpath resolves the referent, so a link whose target is missing reports
			// ENOENT. Falling back to the link path would replace the symlink with a
			// regular file, so the error must propagate and nothing may be committed.
			const linkPath = "/tmp/test-dir/dangling-link.txt"
			vi.mocked(fs.realpath).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
			const linkStats = Object.create(fsSync.Stats.prototype) as fsSync.Stats
			linkStats.isSymbolicLink = () => true
			vi.mocked(fs.lstat).mockResolvedValue(linkStats)
			vi.mocked(fsSync.openSync).mockReturnValue(1)

			await expect(safeWriteText(linkPath, "data", { platform: "linux" })).rejects.toThrow("ENOENT")

			expect(fs.rename).not.toHaveBeenCalled()
		})
	})

	// ── Test 8: review fixes (permissions, partial writes, resolution, durability) ──

	describe("review fixes", () => {
		it("preserves the target's restrictive mode and tolerates a failed staging-dir permission repair", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fsSync.statSync).mockReturnValue(_stats(0o600))
			// a pre-existing staging dir may fail its best-effort permission repair
			vi.mocked(fsSync.chmodSync).mockImplementationOnce(() => {
				throw new Error("EACCES")
			})

			await safeWriteText(targetPath, "secret", { platform: "linux" })

			// the staging file inherits the target's 0o600 mode and the write commits
			expect(fsSync.openSync).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), "w", 0o600)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
		})

		it("falls back to the 0o644 default when the target does not exist yet", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			vi.mocked(fsSync.statSync).mockImplementation(() => {
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})

			await safeWriteText(targetPath, "fresh", { platform: "linux" })

			expect(fsSync.openSync).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), "w", 0o644)
		})

		it("loops on short writes until the full content is durable before fsync", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const content = "0123456789" // 10 bytes
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			const buffer = Buffer.from(content, "utf8")
			// first write (offset 0) reports 4 bytes (short write); the loop continues
			vi.mocked(fsSync.writeSync).mockImplementation((...args: unknown[]) =>
				args[2] === 0 ? 4 : typeof args[3] === "number" ? args[3] : 0,
			)

			await safeWriteText(targetPath, content, { platform: "linux" })

			// [0,10) reports 4 bytes, then [4,10) writes the remaining 6
			expect(fsSync.writeSync).toHaveBeenCalledTimes(2)
			expect(fsSync.writeSync).toHaveBeenNthCalledWith(1, 1, buffer, 0, 10)
			expect(fsSync.writeSync).toHaveBeenNthCalledWith(2, 1, buffer, 4, 6)
			expect(fsSync.fsyncSync).toHaveBeenCalledWith(1)
			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
		})

		it("fails the write outright when a staging write makes no progress", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// A zero-byte result means the filesystem stopped accepting progress;
			// the loop must fail instead of spinning, so cleanup can run.
			vi.mocked(fsSync.writeSync).mockImplementation(() => 0)

			await expect(safeWriteText(targetPath, "0123456789", { platform: "linux" })).rejects.toThrow(
				/made no progress/,
			)

			// One attempt only: no fsync, no publish, and the staged file is torn down.
			expect(fsSync.writeSync).toHaveBeenCalledTimes(1)
			expect(fsSync.fsyncSync).not.toHaveBeenCalled()
			expect(fs.rename).not.toHaveBeenCalled()
			expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		})

		it("fsyncs the parent directory after the commit rename on POSIX", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			// temp fd=1 then parent-dir fd=2 - distinct fds prove the ordering
			vi.mocked(fsSync.openSync).mockReturnValueOnce(1).mockReturnValue(2)

			await safeWriteText(targetPath, "data", { platform: "linux" })

			// the directory fsync (fd 2) happens only after the file fsync (fd 1);
			// the dir path assertion is path-agnostic (stringContaining) because
			// path.dirname renders the same input differently on Windows
			expect(fsSync.openSync).toHaveBeenCalledWith(expect.stringContaining("test-dir"), "r")
			expect(fsSync.fsyncSync).toHaveBeenNthCalledWith(1, 1)
			expect(fsSync.fsyncSync).toHaveBeenNthCalledWith(2, 2)
			expect(fsSync.closeSync).toHaveBeenCalledWith(2)
		})

		it("reports a failed parent-directory fsync instead of claiming a durable write", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync)
				.mockReturnValueOnce(1)
				.mockImplementationOnce(() => {
					throw new Error("EBADF")
				})

			// The content rename committed, so the caller can still find the data at
			// the target; what the write cannot claim is that the directory entry
			// reached the disk. Returning success here would claim durability the
			// filesystem did not grant.
			await expect(safeWriteText(targetPath, "data", { platform: "linux" })).rejects.toThrow(
				PostCommitDurabilityError,
			)

			expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), targetPath)
		})

		it("propagates realpath errors (EACCES and code-less) instead of the fallback path", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
			vi.mocked(fs.realpath).mockRejectedValueOnce(eacces)
			await expect(safeWriteText(targetPath, "data", { platform: "linux" })).rejects.toBe(eacces)
			expect(fs.rename).not.toHaveBeenCalled()

			const plain = new Error("resolution failed")
			vi.mocked(fs.realpath).mockRejectedValueOnce(plain)
			await expect(safeWriteText(targetPath, "data", { platform: "linux" })).rejects.toBe(plain)
			expect(fs.rename).not.toHaveBeenCalled()
		})

		it("backup:true propagates access errors (EACCES and code-less) instead of skipping the backup", async () => {
			const targetPath = "/tmp/test-dir/target.txt"
			const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" })
			const plain = new Error("access failed")
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
			// each write accesses dirPath then target; only the target access rejects
			const rejectTarget = (error: Error) => async (p: unknown) => {
				if (typeof p === "string" && p.endsWith("target.txt")) throw error
			}
			vi.mocked(fs.access)
				.mockImplementationOnce(rejectTarget(eacces))
				.mockImplementationOnce(rejectTarget(eacces))
				.mockImplementationOnce(rejectTarget(plain))
				.mockImplementationOnce(rejectTarget(plain))

			await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toEqual(
				expect.objectContaining({ code: "EACCES" }),
			)
			await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toThrow(
				"access failed",
			)
			expect(fs.rename).not.toHaveBeenCalled()
		})
	})

	it("a failed post-commit directory fsync never unlinks the committed target", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		const dirPath = path.dirname(targetPath)
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fsSync.openSync).mockImplementation((target) => {
			if (String(target) === dirPath) throw new Error("EBADF")
			return 1
		})

		await expect(safeWriteText(targetPath, "new data", { backup: true, platform: "linux" })).rejects.toThrow(
			PostCommitDurabilityError,
		)

		// The commit state is what cleanup is allowed to act on: the staging file may be
		// unlinked only while it is still the staging file. Once the rename has committed,
		// the only path this write owns at the target is the published content itself, and
		// removing it would turn a durability warning into data loss.
		expect(fs.unlink).not.toHaveBeenCalledWith(targetPath)
	})

	it("a failed post-commit directory fsync does not unlink the staging path this write no longer owns", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		const dirPath = path.dirname(targetPath)
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		// A caller-supplied staging file: the name is the caller's, not one this write made
		// up, so after the commit it is a path another writer may already be using again.
		// The caller's staging file sits beside the target, as this contract requires.
		const suppliedTemp = path.join(dirPath, "caller.new_data.json")
		vi.mocked(fsSync.openSync).mockImplementation((target) => {
			if (String(target) === dirPath) throw new Error("EBADF")
			return 1
		})

		await expect(
			safeWriteText(targetPath, "new data", { backup: true, platform: "linux", tempPath: suppliedTemp }),
		).rejects.toThrow(PostCommitDurabilityError)

		// The rename consumed the staging file; the commit is what says so. Unlinking the
		// staging NAME afterwards is an unlink of whatever now answers to that name.
		expect(fs.unlink).not.toHaveBeenCalledWith(suppliedTemp)
		expect(fs.unlink).not.toHaveBeenCalledWith(targetPath)
	})

	describe("content bytes", () => {
		const targetPath = "/tmp/enc-dir/target.txt"

		beforeEach(() => {
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fsSync.openSync).mockReturnValue(1)
		})

		it("stages UTF-8 bytes for string content", async () => {
			await safeWriteText(targetPath, "héllo", { platform: "linux" })
			expect(fsSync.writeSync).toHaveBeenCalledWith(1, Buffer.from("héllo", "utf8"), 0, 6)
		})

		it("publishes caller-supplied bytes unchanged instead of re-encoding them", async () => {
			// The extension host encodes a document with VS Code's own codec, which
			// covers the legacy code pages and BOMs Node cannot represent, and hands
			// the result over: those bytes must reach the commit rename exactly as
			// they were given.
			const bytes = Buffer.from([0x00, 0x68, 0x00, 0x69])
			await safeWriteText(targetPath, bytes, { platform: "linux" })
			expect(fsSync.writeSync).toHaveBeenCalledWith(1, bytes, 0, 4)
		})
	})
	it("a no-replace commit links the staged file into place when the target is absent", async () => {
		// Isolate the commit-phase counters from any async cleanup a previous
		// test left in flight.
		vi.mocked(fs.rename).mockClear()
		vi.mocked(fs.unlink).mockClear()
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)

		await safeWriteText(targetPath, "new data", { failIfExist: true, platform: "linux" })

		// link(2) is the only atomic no-replace publish: a rename would displace a
		// target that appeared after the caller's absence check.
		expect(fs.link).toHaveBeenCalledWith(expect.stringContaining("safeWriteText"), targetPath)
		expect(fs.rename).not.toHaveBeenCalled()
		// The staged copy is dropped once the name points at it.
		expect(
			vi.mocked(fs.unlink).mock.calls.some(function (call) {
				return String(call[0]).includes("safeWriteText")
			}),
		).toBe(true)
	})

	it("a no-replace commit refuses a target that appeared after the caller checked", async () => {
		// Isolate the commit-phase counters from any async cleanup a previous
		// test left in flight.
		vi.mocked(fs.rename).mockClear()
		vi.mocked(fs.unlink).mockClear()
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error("EEXIST"), { code: "EEXIST" }))
		// The failure path still cleans up its staging file and directory; keep those
		// promises real so the cleanup does not mask the rejection under test.
		vi.mocked(fs.unlink).mockResolvedValue(undefined)
		vi.mocked(fs.rmdir).mockResolvedValue(undefined)

		const error = await safeWriteText(targetPath, "new data", {
			failIfExist: true,
			platform: "linux",
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(TargetExistsError)
		expect((error as TargetExistsError).targetPath).toBe(targetPath)
		// Nothing replaced the newer file, and the staged copy is not left behind.
		expect(fs.rename).not.toHaveBeenCalled()
		expect(
			vi.mocked(fs.unlink).mock.calls.some(function (call) {
				return String(call[0]).includes("safeWriteText")
			}),
		).toBe(true)
	})

	it("resolves an absent target through a symlinked ancestor to the canonical path", async () => {
		// The guard pins the publish to the canonical nearest-ancestor path. An absent
		// target has to resolve to that same path, or a create through a symlinked
		// ancestor aborts with TargetMovedError although nothing moved.
		const linkDir = path.resolve("/tmp/link-dir")
		const canonicalDir = path.resolve("/real/dir")
		const canonical = path.join(canonicalDir, "target.txt")
		vi.mocked(fs.realpath).mockImplementation(async (p: unknown) => {
			if (String(p) === path.join(linkDir, "target.txt")) {
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			}
			if (String(p) === linkDir) return canonicalDir
			return String(p)
		})
		vi.mocked(fs.lstat).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))

		await safeWriteText(path.join(linkDir, "target.txt"), "new data", {
			expectedResolvedPath: canonical,
			platform: "linux",
		})

		expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText"), canonical)
	})

	it("fails closed when the filesystem has no atomic no-replace primitive", async () => {
		// FAT32/exFAT and some SMB mounts reject link(2). Publishing by an exclusive
		// copy would put bytes at the final name that readers can observe mid-copy,
		// and a crash or an EIO mid-copy leaves damaged bytes there with the
		// 'already exists' verdict on retry. No atomic no-replace primitive exists
		// on those volumes, so the guarded create refuses to publish at all.
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }))

		await expect(
			safeWriteText(targetPath, "new data", { failIfExist: true, platform: "linux" }),
		).rejects.toBeInstanceOf(UnsupportedFilesystemError)

		// Nothing was published: no copy at the final name, no rename - the name
		// stays absent for a retry on a capable volume.
		// Every "no hard links here" code takes the same fail-closed path.
		for (const code of ["EPERM", "ENOTSUP", "ENOSYS"]) {
			vi.mocked(fs.realpath).mockResolvedValue(targetPath)
			vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error(code), { code }))

			await expect(
				safeWriteText(targetPath, "new data", { failIfExist: true, platform: "linux" }),
			).rejects.toBeInstanceOf(UnsupportedFilesystemError)
		}
		expect(fs.copyFile).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
		// Every code reached the link path (the first call plus the three codes
		// below), so the loop above really exercised all four refusals.
		expect(fs.link).toHaveBeenCalledTimes(4)
		// The refusal must not leave its staging file or directory beside the
		// target: a regression here would drop a .file-safety-staging_* directory
		// on FAT32/exFAT/SMB volumes after every refused create.
		expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		const stagedDirs = vi.mocked(fsSync.mkdirSync).mock.calls.map((call) => String(call[0]))
		expect(vi.mocked(fs.rmdir).mock.calls.map((call) => String(call[0]))).toEqual(stagedDirs)
	})
	it("still reports success when the staged copy cannot be unlinked after the link", async () => {
		// An antivirus handle on Windows can make unlink fail with EBUSY after link(2)
		// published the name. The content is readable at the target, so the write must
		// not be reported as a failure the model then retries into an 'already exists'.
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fs.unlink).mockRejectedValue(Object.assign(new Error("EBUSY"), { code: "EBUSY" }))

		await expect(
			safeWriteText(targetPath, "new data", { failIfExist: true, platform: "linux" }),
		).resolves.toBeUndefined()
		expect(fs.link).toHaveBeenCalledWith(expect.stringContaining("safeWriteText"), targetPath)
	})

	it("refuses to publish when the path no longer resolves to the authorized target", async () => {
		// Isolate the commit-phase counters from any async cleanup a previous test left
		// in flight.
		vi.mocked(fs.rename).mockClear()
		vi.mocked(fs.link).mockClear()
		const authorized = "/tmp/test-dir/target.txt"
		// The caller authorized this path while it was a real file in the workspace; by the
		// time the publish resolves it, a local process has swapped in a link to somewhere
		// else. The decision was never made about that other file, so nothing is published.
		vi.mocked(fs.realpath).mockResolvedValue("/outside/the-victim.txt")

		const error = await safeWriteText(authorized, "new data", {
			expectedResolvedPath: authorized,
			platform: "linux",
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(TargetMovedError)
		const moved = error as TargetMovedError
		expect(moved.authorizedPath).toBe(authorized)
		expect(moved.resolvedPath).toBe("/outside/the-victim.txt")
		expect(moved.message).toContain("/outside/the-victim.txt")
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.link).not.toHaveBeenCalled()
		// Nothing was staged either: the check runs before the staging directory is made.
		expect(fs.mkdir).not.toHaveBeenCalled()
	})

	it("refuses to publish when an authorized parent directory was replaced after the check", async () => {
		// expectedResolvedPath pins the NAME being published, so it cannot notice the
		// directory the name lives in being swapped for another one (a link to outside the
		// workspace looks exactly like this). The recorded ancestor identities are what
		// catch it, and the commit is aborted before anything is moved into place.
		const dir = path.resolve("/tmp/test-dir")
		const targetPath = path.join(dir, "target.txt")
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fs.rename).mockClear()
		vi.mocked(fs.link).mockClear()
		vi.mocked(fs.stat).mockResolvedValue(_dirIdentity(999n)) // was 100n when authorized

		const error = await safeWriteText(targetPath, "new data", {
			expectedResolvedPath: targetPath,
			expectedAncestorIdentities: [{ dir, dev: 1n, ino: 100n }],
			platform: "linux",
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(AncestorReplacedError)
		expect((error as AncestorReplacedError).directory).toBe(dir)
		expect((error as AncestorReplacedError).message).toContain("no longer the directory that was authorized")
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.link).not.toHaveBeenCalled()
		// The staged copy is cleaned up rather than left beside the target.
		expect(vi.mocked(fs.unlink).mock.calls.some((call) => String(call[0]).includes("safeWriteText"))).toBe(true)
	})

	it("refuses to publish when an authorized ancestor name was moved and replaced by a link", async () => {
		// Moving a directory preserves (dev, ino), and replacing the old name with a
		// symlink to the moved location keeps the identity check matching - stat
		// follows the link. The commit takes path strings and would follow it too,
		// publishing at the moved location outside the chain the caller walked, so
		// the authorized name must still RESOLVE to the authorized location.
		const dir = path.resolve("/tmp/test-dir")
		const movedDir = path.resolve("/outside/workspace")
		const targetPath = path.join(dir, "target.txt")
		vi.mocked(fs.realpath).mockImplementation(async (p) =>
			path.resolve(String(p)) === dir ? movedDir : targetPath,
		)
		vi.mocked(fs.rename).mockClear()
		vi.mocked(fs.link).mockClear()
		vi.mocked(fs.stat).mockResolvedValue(_dirIdentity(100n)) // SAME identity as authorized

		const error = await safeWriteText(targetPath, "new data", {
			expectedResolvedPath: targetPath,
			expectedAncestorIdentities: [{ dir, dev: 1n, ino: 100n }],
			platform: "linux",
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(AncestorReplacedError)
		expect((error as AncestorReplacedError).message).toContain("no longer resolves to the authorized location")
		// Nothing was published at either location.
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.link).not.toHaveBeenCalled()
	})

	it("propagates a transient realpath failure instead of reporting a replaced ancestor", async () => {
		// EACCES/EIO while re-validating the authorized ancestry is not a containment
		// violation: reporting AncestorReplacedError would point the user (and the
		// model) at a security problem that is not there.
		const dir = path.resolve("/tmp/test-dir")
		const targetPath = path.join(dir, "target.txt")
		const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
		vi.mocked(fs.realpath).mockImplementation(async (p) => {
			if (path.resolve(String(p)) === dir) throw denied
			return targetPath
		})
		vi.mocked(fs.stat).mockResolvedValue(_dirIdentity(100n))

		const error = await safeWriteText(targetPath, "new data", {
			expectedResolvedPath: targetPath,
			expectedAncestorIdentities: [{ dir, dev: 1n, ino: 100n }],
			platform: "linux",
		}).catch((caught: unknown) => caught)

		expect(error).toBe(denied)
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.link).not.toHaveBeenCalled()
	})

	it("publishes when the recorded ancestor identities are unchanged", async () => {
		// The pin must not turn every guarded write into a false rejection: an unchanged
		// directory chain publishes normally.
		const dir = path.resolve("/tmp/test-dir")
		const targetPath = path.join(dir, "target.txt")
		// The unchanged chain resolves where it names: the ancestor realpath check
		// sees the authorized directory itself, not a moved location.
		vi.mocked(fs.realpath).mockImplementation(async (p) => (path.resolve(String(p)) === dir ? dir : targetPath))
		vi.mocked(fs.stat).mockResolvedValue(_dirIdentity(100n))

		await safeWriteText(targetPath, "new data", {
			expectedResolvedPath: targetPath,
			expectedAncestorIdentities: [{ dir, dev: 1n, ino: 100n }],
			platform: "linux",
		})

		expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText"), targetPath)
	})

	it("refuses the publish when an authorized ancestor disappears before the commit", async () => {
		const dir = path.resolve("/tmp/test-dir")
		const targetPath = path.join(dir, "target.txt")
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fs.stat).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))

		const error = await safeWriteText(targetPath, "new data", {
			expectedResolvedPath: targetPath,
			expectedAncestorIdentities: [{ dir, dev: 1n, ino: 100n }],
			platform: "linux",
		}).catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(AncestorReplacedError)
		expect((error as AncestorReplacedError).message).toContain("no longer exists")
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.link).not.toHaveBeenCalled()
	})
})

// ── Test 12: lock key, staging path, and post-commit durability ─────────────

describe("resolveLockKey", () => {
	beforeEach(() => mockDefaults())

	it("canonicalizes the parent directory, not just the file", async () => {
		vi.mocked(fs.realpath).mockImplementation(async (target) => {
			const key = String(target)
			if (key === "/tmp/linkdir/file.json") return "/real/dir/file.json"
			if (key === "/real/dir") return "/real/dir"
			return key
		})

		// The key is the canonical directory plus the basename, so a symlinked
		// ancestor and its referent share one lock.
		await expect(resolveLockKey("/tmp/linkdir/file.json")).resolves.toBe(path.join("/real/dir", "file.json"))
	})

	it("computes a key for a dangling link, which resolvePublishTarget refuses", async () => {
		const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
		vi.mocked(fs.realpath).mockRejectedValue(enoent)
		vi.mocked(fs.lstat).mockResolvedValue(_fileStats(true))
		// The walk ends when readlink throws, because a plain file is not a link.
		// Answering every call with the same value would let a walk that never
		// stopped return the same key, so the mock has to distinguish the link from
		// the referent and the test has to check that the walk stopped.
		const notALink = Object.assign(new Error("EINVAL: not a link"), { code: "EINVAL" })
		vi.mocked(fs.readlink).mockImplementation(async (target) => {
			if (String(target) === "/tmp/linkdir/file.json") return "referent.json"
			throw notALink
		})

		// Mid-commit a peer writer renames the referent away and back, so the key
		// must still be computable while the link dangles.
		await expect(resolveLockKey("/tmp/linkdir/file.json")).resolves.toBe(
			path.resolve(path.join("/tmp/linkdir", "referent.json")),
		)
		// Two calls means the walk stopped at the referent: the link, then one more
		// on the referent that reports it is not a link. A walk that never stopped
		// would run the full 8 steps.
		expect(fs.readlink).toHaveBeenCalledTimes(2)
	})

	it("terminates on a two-link cycle instead of walking forever", async () => {
		const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
		vi.mocked(fs.realpath).mockRejectedValue(enoent)
		vi.mocked(fs.lstat).mockResolvedValue(_fileStats(true))
		// Every readlink answers with the same link, so an unbounded walk would
		// never end; the bounded walk returns the key it actually reached.
		vi.mocked(fs.readlink).mockImplementation(async () => "a.json")

		await expect(resolveLockKey("/tmp/linkdir/a.json")).resolves.toBe(
			path.resolve(path.join("/tmp/linkdir", "a.json")),
		)
		expect(fs.readlink).toHaveBeenCalledTimes(8)
	})
})

describe("caller-supplied staging path", () => {
	beforeEach(() => mockDefaults())

	it("rejects a staging file outside the target's directory before writing anything", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)

		// A rename across filesystems fails with EXDEV, and a path elsewhere lets
		// a caller publish an unrelated file onto the target.
		await expect(
			safeWriteText(targetPath, "data", { tempPath: "/tmp/other-dir/x.tmp", platform: "linux" }),
		).rejects.toThrow(StagingPathError)
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("rejects a staging path that is a symlink", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fs.lstat).mockResolvedValue(_fileStats(true))

		// Renaming a link over the target publishes whatever the link points at.
		await expect(
			safeWriteText(targetPath, "data", { tempPath: "/tmp/test-dir/x.tmp", platform: "linux" }),
		).rejects.toThrow(StagingPathError)
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})
})

describe("cleanup before a rollback failure is reported", () => {
	beforeEach(() => mockDefaults())

	it("releases the staged file, its copy and its own staging directory before throwing", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		vi.mocked(fsSync.openSync).mockReturnValue(1)
		// The commit rename is the only rename in this flow and it fails.
		vi.mocked(fs.rename).mockRejectedValue(new Error("ENOSPC"))

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toThrow("ENOSPC")

		// The staging file and this write's own directory must not leak, and neither may
		// the backup copy: the target still holds the pre-write content on disk.
		expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"))
		expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"))
		const stagingDirs = vi.mocked(fsSync.mkdirSync).mock.calls.map((call) => String(call[0]))
		expect(stagingDirs.length).toBe(1)
		expect(fs.rmdir).toHaveBeenCalledWith(stagingDirs[0])

		const failingRenameOrder = vi.mocked(fs.rename).mock.invocationCallOrder[0]
		const unlinkOrder = vi.mocked(fs.unlink).mock.invocationCallOrder[0]
		const rmdirOrder = vi.mocked(fs.rmdir).mock.invocationCallOrder[0]
		expect(unlinkOrder).toBeGreaterThan(failingRenameOrder)
		expect(rmdirOrder).toBeGreaterThan(failingRenameOrder)
	})
})

describe("backup removal on the failure path", () => {
	beforeEach(() => mockDefaults())
	// Thread 4525471043 on the CodeRabbit review of PR 2383 pinned what the failure path did
	// then: one unlink whose error was swallowed, while step 6 on the success path made two
	// attempts and reported a leftover as OrphanedPublishedBackupError. It named the gap
	// instead of fixing it, on the ground that reporting the leftover would change which
	// error the caller sees. Thread 4505599198 closed the attempt half of that gap in leg 515:
	// the failure path now makes the same two attempts as step 6, so the count below is 2 and
	// not 1, and the reporting half is unchanged - the caller still gets the error this write
	// earned, not a cleanup error.
	it("makes two unlink attempts and reports the durability failure, not the leftover backup path", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		const dirPath = path.dirname(targetPath)
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		// The file fd opens normally; the parent-directory open after the commit rename
		// fails, which is the post-commit durability failure that routes here.
		vi.mocked(fsSync.openSync).mockImplementation((target) => {
			if (String(target) === dirPath) {
				throw new Error("EBADF")
			}
			return 1
		})
		const backupUnlinks: string[] = []
		vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
			const asString = String(candidate)
			if (asString.includes("safeWriteText.bak_")) {
				backupUnlinks.push(asString)
				throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
			}
		})

		const error = await safeWriteText(targetPath, "data", { backup: true, platform: "linux" }).catch(
			(thrown: unknown) => thrown,
		)
		expect(error).toBeInstanceOf(PostCommitDurabilityError)
		// The durability failure is what the caller learns, and nothing in it names the copy
		// this path failed to remove.
		expect((error as Error).message).not.toContain("safeWriteText.bak_")
		expect(backupUnlinks).toHaveLength(2)
		expect(backupUnlinks[0]).toContain("safeWriteText.bak_")
		expect(backupUnlinks[1]).toContain("safeWriteText.bak_")
	})

	it("names the leftover backup copy when the failure-path removal fails", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		// The backup copy is seeded, the commit rename then fails outright - before anything
		// was published - and the teardown's removal of the copy fails too, so the copy stays
		// on disk beside the target.
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		vi.mocked(fs.unlink).mockImplementation(async (p: unknown) => {
			if (String(p).includes(".bak_")) {
				throw Object.assign(new Error("EPERM: backup removal failed"), { code: "EPERM" })
			}
		})

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toBe(commitError)

		const backupUnlinks = vi
			.mocked(fs.unlink)
			.mock.calls.filter((call: unknown[]) => String(call[0]).includes(".bak_"))
		// 2 and not 1 since leg 515 (thread 4505599198): the removal is retried, and a leftover
		// is named only when both attempts fail.
		expect(backupUnlinks.length).toBe(2)
		// The commit error stays the error the caller sees; what changes is that the copy this
		// call left on disk is named where a person can go and remove it.
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining("safeWriteText.bak_"),
			"EPERM: backup removal failed",
		)
		consoleErrorSpy.mockRestore()
	})

	it("retries the failure-path backup removal when the first attempt is blocked, and clears on the retry", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		// Thread 4505599198. A transient handle - an antivirus scanner or an indexer holding
		// the just-renamed copy - blocks the first unlink on Windows and clears on the second,
		// which is why step 6 on the success path makes two attempts. One attempt here reported a
		// copy as left behind when a retry would have removed it, so the failure path now makes
		// the same two attempts and stays silent when the second one succeeds.
		const backupAttempts: string[] = []
		vi.mocked(fs.unlink).mockImplementation(async (p: unknown) => {
			const asString = String(p)
			if (asString.includes(".bak_")) {
				backupAttempts.push(asString)
				if (backupAttempts.length === 1) {
					throw Object.assign(new Error("EPERM: backup removal failed"), { code: "EPERM" })
				}
			}
		})

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toBe(commitError)

		expect(backupAttempts.length).toBe(2)
		expect(consoleErrorSpy).not.toHaveBeenCalled()
		consoleErrorSpy.mockRestore()
	})

	it("stops the failure-path retry when the first attempt reports the copy as already gone", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		// ENOENT is the outcome the removal wanted: the copy is not there, so there is nothing
		// to retry and nothing to report. Step 6 treats it the same way.
		const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
		const backupAttempts: string[] = []
		vi.mocked(fs.unlink).mockImplementation(async (p: unknown) => {
			if (String(p).includes(".bak_")) {
				backupAttempts.push(String(p))
				throw enoent
			}
		})

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toBe(commitError)

		expect(backupAttempts.length).toBe(1)
		expect(consoleErrorSpy).not.toHaveBeenCalled()
		consoleErrorSpy.mockRestore()
	})

	it("names the leftover copy from the last failed attempt even when the blocker carries no code", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		// Both attempts fail with a value that is not an Error, which is what a non-Node
		// blocker can throw: the path still has to be named, with whatever the last attempt
		// reported, and the commit error stays the error the caller receives.
		let attempts = 0
		vi.mocked(fs.unlink).mockImplementation(async (p: unknown) => {
			if (String(p).includes(".bak_")) {
				attempts++
				throw "scanner said no"
			}
		})

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toBe(commitError)

		expect(attempts).toBe(2)
		expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("safeWriteText.bak_"), "scanner said no")
		consoleErrorSpy.mockRestore()
	})
})

describe("staged temp removal on the failure path", () => {
	beforeEach(() => mockDefaults())
	// Thread 4505599198 on the CodeRabbit review of PR 2383 anchored on the removal of this
	// write's own staged temp in the landed bytes: its error was swallowed whole, while the
	// superseded backup copy a few lines above is named with the reason its removal gave. The
	// staged name is the one nobody else can pick up - jsonFileRecovery.ts:13-18 recognises a
	// .tmp lying beside the target whose name starts with that target's own new_ or bak_
	// prefix, and a self-staged temp sits inside a per-write .file-safety-staging directory
	// instead. The reporting half is what these three tests pin: the removal is still one
	// best-effort attempt, and the caller still gets the error this write earned.
	it("names the abandoned staged temp when the failure-path removal fails", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const reportedTexts: string[] = []
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			reportedTexts.push(String(args[0]))
		})
		// The commit rename fails outright - nothing was published - so the teardown reaches
		// this write's staged temp still sitting in its own staging directory, and removing
		// that file fails too.
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		const stagedTempUnlinks: string[] = []
		vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
			const asString = String(candidate)
			if (asString.includes(".file-safety-staging_")) {
				stagedTempUnlinks.push(asString)
				throw Object.assign(new Error("EPERM: staged temp removal failed"), { code: "EPERM" })
			}
		})

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toBe(commitError)

		// One attempt and not two: the finding is that the abandoned name is unfindable, not
		// that the removal did not try, so the removal stays the single best-effort call.
		expect(stagedTempUnlinks.length).toBe(1)
		expect(stagedTempUnlinks[0]).toContain(".file-safety-staging_")
		// The abandoned file is named with the reason the removal gave, and it is the only
		// thing named: the backup copy in the same teardown came off cleanly.
		expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining(".file-safety-staging_"),
			"EPERM: staged temp removal failed",
		)
		// The name reported is the name the removal tried and lost, not merely the directory
		// around it - the file inside the staging directory is the leak nobody else can find.
		expect(reportedTexts[0]).toContain(stagedTempUnlinks[0])
		consoleErrorSpy.mockRestore()
	})

	it("stays silent when the staged temp is already gone", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		// ENOENT on the staged temp is the outcome the removal wanted - something else already
		// took the file - so nothing is left behind and there is nothing to name.
		vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
			if (String(candidate).includes(".file-safety-staging_")) {
				throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
			}
		})

		await expect(safeWriteText(targetPath, "data", { backup: true, platform: "linux" })).rejects.toBe(commitError)

		expect(consoleErrorSpy).not.toHaveBeenCalled()
		consoleErrorSpy.mockRestore()
	})

	it("adds no report for a staging name the caller supplied", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		const callerTempPath = "/tmp/test-dir/custom-temp.tmp"
		vi.mocked(fs.realpath).mockResolvedValue(targetPath)
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		const commitError = Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		vi.mocked(fs.rename).mockRejectedValue(commitError)
		const callerTempUnlinks: string[] = []
		vi.mocked(fs.unlink).mockImplementation(async (candidate: unknown) => {
			if (String(candidate) === callerTempPath) {
				callerTempUnlinks.push(String(candidate))
				throw Object.assign(new Error("EPERM: caller temp removal failed"), { code: "EPERM" })
			}
		})

		await expect(safeWriteText(targetPath, "data", { tempPath: callerTempPath, platform: "linux" })).rejects.toBe(
			commitError,
		)

		// The removal still runs - the failure path still tries to take the file back - but the
		// caller named this path itself, so the leak the thread is about is not this case.
		expect(callerTempUnlinks).toEqual([callerTempPath])
		expect(consoleErrorSpy).not.toHaveBeenCalled()
		consoleErrorSpy.mockRestore()
	})
})

describe("resolvePublishTarget", () => {
	beforeEach(() => mockDefaults())

	it("propagates an lstat failure that is not ENOENT instead of falling back to the link path", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
		const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
		vi.mocked(fs.realpath).mockRejectedValue(enoent)
		vi.mocked(fs.lstat).mockRejectedValue(eacces)

		// A failed lstat says nothing about whether the path is a link, so the
		// fallback would publish through a link we were not allowed to inspect.
		await expect(safeWriteText(targetPath, "data", { platform: "linux" })).rejects.toBe(eacces)
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("still falls back to the given path when lstat also reports the path as absent", async () => {
		const targetPath = "/tmp/test-dir/target.txt"
		const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
		vi.mocked(fs.realpath).mockRejectedValue(enoent)
		vi.mocked(fs.lstat).mockRejectedValue(enoent)
		vi.mocked(fsSync.openSync).mockReturnValue(1)

		await safeWriteText(targetPath, "data", { platform: "linux" })

		// The fallback is the resolved path, not the string that was handed in.
		expect(fs.rename).toHaveBeenCalledWith(expect.stringContaining("safeWriteText_"), path.resolve(targetPath))
	})
})

describe("resolveLockKey when the parent directory does not exist yet", () => {
	beforeEach(() => mockDefaults())

	it("canonicalizes through the nearest existing ancestor instead of the literal parent", async () => {
		// Two writers must take ONE lock: the one whose parent directory is already there,
		// and the one racing to create it. Resolving only the immediate parent and falling
		// back to its literal spelling on ENOENT gave them different keys whenever an
		// ancestor was a symlink or a Windows short name, so a read-modify-write under the
		// advisory lock lost one side.
		const aliasDir = path.resolve("/tmp/alias-parent")
		const canonicalDir = path.resolve("/tmp/real-parent")
		const nested = path.join(aliasDir, "nested")
		const target = path.join(nested, "history_item.json")
		vi.mocked(fs.lstat).mockResolvedValue(_fileStats(false))
		vi.mocked(fs.realpath).mockImplementation(async (p) => {
			const s = String(p)
			if (s === target || s === nested) {
				throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
			}
			if (s === aliasDir) {
				return canonicalDir
			}
			return s
		})

		expect(await resolveLockKey(target)).toBe(path.join(canonicalDir, "nested", "history_item.json"))
	})

	it("propagates a realpath failure that is not ENOENT instead of guessing a key", async () => {
		// A realpath that fails for another reason says nothing about the canonical form;
		// returning a literal key would silently put this writer on a different lock.
		const target = path.join(path.resolve("/tmp/test-dir"), "history_item.json")
		vi.mocked(fs.lstat).mockResolvedValue(_fileStats(false))
		// Not a link: the walk must reach the canonicalization step, which is where the
		// non-ENOENT failure has to surface.
		vi.mocked(fs.readlink).mockRejectedValue(
			Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
		)
		vi.mocked(fs.realpath).mockImplementation(async (p) => {
			if (String(p) === target) return target
			throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
		})

		await expect(resolveLockKey(target)).rejects.toThrow("EACCES")
	})
})

// The two re-checks of a caller-supplied staging name sit between a name that passed
// validation and an inode nobody authorized: the permission pass and the commit each act on
// whatever that name denotes at their own moment. These rows isolate one clause of the
// discriminator at a time - link-ness, file type, dev, ino, size, mtime - so every field of the recorded
// identity has to earn the refusal on its own rather than ride along behind a field that
// differs anyway, and they name the stage in the message because an operator triaging a
// refused publish needs to know which look failed, not merely that one did. The vanished-name
// rows drive the arm nothing else in this file reaches: the name is gone under a write that
// is still holding it, and the typed refusal is the only thing that tells a caller so.
function _identity(over: {
	dev?: number
	ino?: number
	size?: number
	mtimeMs?: number
	isLink?: boolean
	isFile?: boolean
}): fsSync.Stats {
	const s = Object.create(fsSync.Stats.prototype) as fsSync.Stats
	Object.assign(s, {
		dev: over.dev ?? 1,
		ino: over.ino ?? 1,
		size: over.size ?? 12,
		mtimeMs: over.mtimeMs ?? 1_000,
		isSymbolicLink: () => over.isLink === true,
		isFile: () => over.isFile !== false,
	})
	return s
}

// Answers fs.lstat for the staging name in the order the SUT asks for it - the validation look
// first, then the re-checks - and leaves every other lookup (the publish target, the ancestor
// walk) on the ordinary default double, so the sequence cannot be shifted by an unrelated call.
// An Error entry throws instead of answering.
function _stagingLooks(stagingPath: string, looks: (fsSync.Stats | Error)[]): void {
	// The validation look is answered for the canonical spelling of the name and the re-checks for
	// the spelling the caller handed us, which on win32 are not the same string, so both are
	// resolved before they are compared.
	const wanted = path.resolve(stagingPath)
	let call = 0
	vi.mocked(fs.lstat).mockImplementation(async (p) => {
		if (path.resolve(String(p)) !== wanted) {
			return _fileStats(false)
		}
		const next = looks[Math.min(call, looks.length - 1)]
		call++
		if (next instanceof Error) {
			throw next
		}
		return next
	})
}

const RECHECK_TARGET = "/tmp/test-dir/target.txt"
const RECHECK_TEMP = "/tmp/test-dir/custom-temp.tmp"

describe("safeWriteText staging identity re-checks", () => {
	beforeEach(() => {
		mockDefaults()
		vi.mocked(fsSync.writeSync).mockImplementation((...args: unknown[]) =>
			typeof args[3] === "number" ? args[3] : 0,
		)
		vi.mocked(fs.realpath).mockResolvedValue(RECHECK_TARGET)
		vi.mocked(fsSync.openSync).mockReturnValue(7)
	})

	const refuseBeforeTheModePass = async (): Promise<unknown> =>
		safeWriteText(RECHECK_TARGET, "", { tempPath: RECHECK_TEMP, platform: "linux" }).catch(
			(error: unknown) => error,
		)

	it("only the staging device differs: refuses before the mode pass", async () => {
		_stagingLooks(RECHECK_TEMP, [_identity({ dev: 1, ino: 1 }), _identity({ dev: 2, ino: 1 })])
		const error = await refuseBeforeTheModePass()
		expect(error).toBeInstanceOf(StagingPathError)
		expect(String(error)).toContain("Staging file changed before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("only the staging inode differs: refuses before the mode pass", async () => {
		_stagingLooks(RECHECK_TEMP, [_identity({ dev: 1, ino: 1 }), _identity({ dev: 1, ino: 9 })])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("only the staging length differs: refuses before the mode pass", async () => {
		// A peer re-created the name with other bytes. Where a filesystem hands the inode it just
		// released to the next file in the same directory, dev and ino say nothing about that and
		// only the length differs - the case the ubuntu lane hits and the Windows inode numbering
		// hides, so without this row the guard looks correct on one runner and blind on the other.
		_stagingLooks(RECHECK_TEMP, [_identity({ dev: 1, ino: 1, size: 12 }), _identity({ dev: 1, ino: 1, size: 17 })])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("only the staging modification time differs: refuses before the mode pass", async () => {
		// Same length, same device, same inode: the modification time is the last field that can
		// still see a replacement that kept the spelling and the size.
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1, mtimeMs: 1_000 }),
			_identity({ dev: 1, ino: 1, mtimeMs: 1_060 }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("the staging name changes length after the mode pass: the refusal names the commit", async () => {
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1, size: 12 }),
			_identity({ dev: 1, ino: 1, size: 12 }),
			_identity({ dev: 1, ino: 1, size: 17 }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the commit")
		expect(fsSync.openSync).toHaveBeenCalledWith(RECHECK_TEMP, "r+")
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("an unchanged record across the mode pass is not refused by the re-checks", async () => {
		// The mode pass runs fchmodSync on the staging fd, which moves ctime and leaves mtime
		// alone. The commit look compares mtime, so a write that had to preserve an existing
		// target mode stays publishable: comparing ctime here would refuse every one of them.
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1, size: 12, mtimeMs: 1_000 }),
			_identity({ dev: 1, ino: 1, size: 12, mtimeMs: 1_000 }),
			_identity({ dev: 1, ino: 1, size: 12, mtimeMs: 1_000 }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).not.toContain("Staging file changed before")
		expect(fsSync.fchmodSync).toHaveBeenCalled()
	})

	it("the staging name stopped being a regular file: refuses on the file-type clause alone", async () => {
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1, isLink: false, isFile: true }),
			_identity({ dev: 1, ino: 1, isLink: false, isFile: false }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("the staging name became a link that still reads as a file: refuses on the link clause", async () => {
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1, isLink: false, isFile: true }),
			_identity({ dev: 1, ino: 1, isLink: true, isFile: true }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
	})

	it("the staging name changes after the mode pass: the refusal names the commit", async () => {
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1 }),
			_identity({ dev: 1, ino: 1 }),
			_identity({ dev: 1, ino: 9 }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file changed before the commit")
		// The permission pass had already run on the inode the validation authorized, which is the
		// point of the second look: it stops the publish, it does not undo the mode.
		expect(fsSync.openSync).toHaveBeenCalledWith(RECHECK_TEMP, "r+")
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("the staging name is gone at the mode pass: the refusal says disappeared", async () => {
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1 }),
			Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
		])
		const error = await refuseBeforeTheModePass()
		expect(error).toBeInstanceOf(StagingPathError)
		expect(String(error)).toContain("Staging file disappeared before the mode and fsync pass")
		expect(fsSync.openSync).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("the staging name is gone at the commit: the refusal says disappeared at the commit", async () => {
		_stagingLooks(RECHECK_TEMP, [
			_identity({ dev: 1, ino: 1 }),
			_identity({ dev: 1, ino: 1 }),
			Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }),
		])
		const error = await refuseBeforeTheModePass()
		expect(String(error)).toContain("Staging file disappeared before the commit")
		expect(fsSync.openSync).toHaveBeenCalledWith(RECHECK_TEMP, "r+")
		expect(fs.rename).not.toHaveBeenCalled()
	})

	it("a lstat failure that is not ENOENT: the re-check passes the real error through", async () => {
		const eio = Object.assign(new Error("EIO: i/o error"), { code: "EIO" })
		_stagingLooks(RECHECK_TEMP, [_identity({ dev: 1, ino: 1 }), eio])
		const error = await refuseBeforeTheModePass()
		// A lookup that failed for some other reason says nothing about the staging file's identity,
		// so it must not be retyped into a StagingPathError: the caller needs the original error.
		expect(error).toBe(eio)
	})
})

describe("safeWriteText pre-commit cancellation check", () => {
	// Resolved the way the publish resolves it, so a positive commit assertion names the same string.
	const CANCEL_TARGET = path.resolve("/tmp/cancel-check/target.txt")
	const CANCEL_TEMP = path.resolve("/tmp/cancel-check/custom-temp.tmp")
	// say where the cancellation verdict was taken and not only that a refusal happened.
	let events: string[]

	beforeEach(() => {
		mockDefaults()
		events = []
		vi.mocked(fs.realpath).mockImplementation(async (p: unknown) => {
			events.push("realpath")
			return String(p)
		})
		// The staged name has to look like the regular file beside the target that the checks expect,
		// so a caller-supplied tempPath reaches the commit instead of being refused on the way there.
		vi.mocked(fs.lstat).mockImplementation(async () => {
			events.push("lstat")
			return _fileStats(false)
		})
		vi.mocked(fs.rename).mockImplementation(async () => {
			events.push("rename")
		})
		vi.mocked(fs.link).mockImplementation(async () => {
			events.push("link")
		})
		vi.mocked(fs.unlink).mockImplementation(async () => {
			events.push("unlink")
		})
		vi.mocked(fsSync.openSync).mockReturnValue(7)
		vi.mocked(fsSync.statSync).mockReturnValue(_stats(0o644))
	})

	const commitWithCheck = async (check?: () => void, failIfExist?: boolean): Promise<unknown> =>
		safeWriteText(CANCEL_TARGET, "new bytes", {
			tempPath: CANCEL_TEMP,
			platform: "linux",
			...(failIfExist ? { failIfExist: true } : {}),
			...(check === undefined ? {} : { beforeCommit: check }),
		}).catch((error: unknown) => error)

	it("refuses at the commit and never calls rename when the task was cancelled", async () => {
		const error = await commitWithCheck(() => {
			events.push("check")
			throw new Error("Task was cancelled before this write published")
		})
		expect(String(error)).toContain("Task was cancelled before this write published")
		expect(events).toContain("check")
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.link).not.toHaveBeenCalled()
		// Nothing was committed, so the staged file is the only thing this write may remove.
		expect(fs.unlink).toHaveBeenCalledWith(CANCEL_TEMP)
	})

	it("refuses at the commit and never calls link when the task was cancelled", async () => {
		const error = await commitWithCheck(() => {
			events.push("check")
			throw new Error("Task was cancelled before this write published")
		}, true)
		expect(String(error)).toContain("Task was cancelled before this write published")
		expect(fs.link).not.toHaveBeenCalled()
		expect(fs.rename).not.toHaveBeenCalled()
		expect(fs.unlink).toHaveBeenCalledWith(CANCEL_TEMP)
	})

	it("takes the verdict after the last awaited look and immediately before the commit", async () => {
		await commitWithCheck(() => {
			events.push("check")
		})
		// The last look the publish performs is the staging re-check. A verdict taken before it would
		// still commit a task cancelled during that look's own await, which is the case the finding is
		// about, so the position is the assertion and not an incidental ordering.
		expect(events.slice(-3)).toEqual(["lstat", "check", "rename"])
		expect(fs.rename).toHaveBeenCalledTimes(1)
	})

	it("publishes when the check reports the task is still running", async () => {
		let verdicts = 0
		await commitWithCheck(() => {
			verdicts++
		})
		expect(verdicts).toBe(1)
		expect(fs.rename).toHaveBeenCalledWith(CANCEL_TEMP, CANCEL_TARGET)
		expect(fs.unlink).not.toHaveBeenCalled()
	})

	it("control: publishes exactly as before when the caller passes no check", async () => {
		await commitWithCheck()
		expect(fs.rename).toHaveBeenCalledWith(CANCEL_TEMP, CANCEL_TARGET)
		expect(events).not.toContain("check")
	})
})
