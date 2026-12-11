// npx vitest run utils/__tests__/safeWriteJson.lockKey.spec.ts

import * as os from "os"
import path from "path"
import type { BigIntStats } from "fs"
import * as fs from "fs/promises"
import { acquireFileLock } from "../fileLock"
import { LockKeyMovedError, safeWriteJson } from "../safeWriteJson"
import { resolveLockKey } from "../../services/file-safety/safeWriteText"

vi.mock("../fileLock", () => ({
	acquireFileLock: vi.fn(async () => async () => {}),
}))

vi.mock("fs/promises", async () => {
	const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
	return { ...actual, realpath: vi.fn(), lstat: vi.fn(), readlink: vi.fn() }
})

const mockedRealpath = vi.mocked(fs.realpath)
const mockedLstat = vi.mocked(fs.lstat)
const mockedReadlink = vi.mocked(fs.readlink)
const mockedAcquireFileLock = vi.mocked(acquireFileLock)

const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })

// Each test creates a real temp directory so the real fs calls still work.
// doubles between tests so an implementation from one test cannot carry over.
const createdDirs: string[] = []
async function makeDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
	createdDirs.push(dir)
	return dir
}

beforeEach(() => {
	mockedRealpath.mockReset()
	mockedLstat.mockReset()
	mockedReadlink.mockReset()
	mockedAcquireFileLock.mockReset()
})

afterEach(async () => {
	for (const dir of createdDirs) {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
	}
	createdDirs.length = 0
})

// Only isSymbolicLink() is consulted by the guard, so the double carries just
// that method. The mocks reject asynchronously: a synchronous throw would bypass
// resolvePublishTarget's catch and skip the ENOENT/symlink branch under test.
const symlinkStat = (target: unknown) =>
	({
		isSymbolicLink: () => target === currentLink,
		// The staging-path check in safeWriteText also asks whether the path is a
		// regular file, so the double carries that predicate as well.
		isFile: () => target !== currentLink,
	}) as unknown as BigIntStats
let currentLink = ""

describe("safeWriteJson lock key under a peer commit", () => {
	it("waits for the peer instead of rejecting, and locks the referent", async () => {
		const order: string[] = []
		const dir = await makeDir("lockkey-")
		const referent = path.join(dir, "history_item.json")
		currentLink = path.join(dir, "link.json")

		// The peer writer has renamed the referent away and has not committed yet,
		// so the first resolution fails with ENOENT while lstat still reports a
		// symbolic link. A strict resolve here rejects the caller before it can ever
		// queue behind the peer, and the caller's delta write is lost.
		mockedRealpath
			.mockImplementationOnce(async () => {
				order.push("resolve-failed")
				throw enoent
			})
			.mockImplementation(async (target) => {
				order.push("resolve")
				// The second call happens under the lock, where the peer has committed.
				return target === currentLink ? referent : String(target)
			})
		mockedLstat.mockImplementation(async (target) => {
			order.push("lstat")
			return symlinkStat(target)
		})
		mockedReadlink.mockImplementation(async (target) =>
			target === currentLink ? referent : Promise.reject(new Error("not a link")),
		)
		mockedAcquireFileLock.mockImplementation(async () => {
			order.push("lock")
			return async () => {}
		})

		await safeWriteJson(currentLink, { id: "task-1" })

		// The lock key is the key every other writer to this file uses, so the caller
		// queued behind the peer instead of failing before the lock.
		expect(mockedAcquireFileLock).toHaveBeenCalledWith(referent)
		// The last resolve is this module's own publish-target resolution under the lock:
		// the commit rename needs the referent, and the staging path is derived from it.
		// Nothing here consults a delegated writer any more - this module performs the
		// commit rename itself - so the operation list is shorter than it was under
		// delegation. Every entry still runs after the lock key was resolved and after
		// the lock was taken, so none of them changes which lock the caller queued behind.
		// The recovery pass resolves the publish target before it scans, so one more resolution
		// runs inside the lock: it is what makes the scan look beside the referent instead of
		// beside the link. The pinned entries still say nothing ran before the lock key was
		// resolved and nothing ran while the lock was unheld, which is the claim of this case.
		expect(order).toEqual(["resolve-failed", "lstat", "resolve", "resolve", "lock", "resolve", "resolve"])
		expect(JSON.parse(await fs.readFile(referent, "utf8"))).toEqual({ id: "task-1" })
	})

	it("refuses to heal and publish beside the file the alias moved to while holding the old key", async () => {
		// The lock key is chosen before this write queues for the lock. An alias repointed during that
		// wait resolves, under the lock, to a file whose lock this write does not hold: the recovery pass
		// would then garbage-collect that file's leftovers and the publish would replace its committed
		// content, while a concurrent writer to that file is mid-flight. The alias starts on the first
		// file and is repointed to the second one inside the lock acquisition, which is the wait that is
		// being raced here.
		const dir = await makeDir("lockmoved-")
		const firstTarget = path.join(dir, "history_item_first.json")
		const secondTarget = path.join(dir, "history_item_second.json")
		currentLink = path.join(dir, "alias.json")
		let currentReferent = firstTarget
		// Both files are real, so the recovery scan and the publish operate on real bytes and the
		// assertions below name what happened to them instead of counting mock calls.
		await fs.writeFile(firstTarget, JSON.stringify({ id: "first committed" }))
		await fs.writeFile(secondTarget, JSON.stringify({ id: "second committed" }))
		// A writer to the second file died between staging and commit, so its staged replacement sits
		// beside that file, waiting for the next writer to take that file's own lock.
		const stagedBesideSecond = path.join(dir, ".history_item_second.json.new_1700000000000_abcdef.tmp")
		await fs.writeFile(stagedBesideSecond, JSON.stringify({ id: "second staged update" }))

		const order: string[] = []
		let released = false
		mockedRealpath.mockImplementation(async (target) => {
			if (target === currentLink) {
				order.push(`resolve:${path.basename(currentReferent)}`)
				return currentReferent
			}
			return String(target)
		})
		mockedLstat.mockImplementation(async (target) => symlinkStat(target))
		mockedReadlink.mockImplementation(async (target) =>
			target === currentLink ? firstTarget : Promise.reject(new Error("not a link")),
		)
		mockedAcquireFileLock.mockImplementation(async (lockPath) => {
			order.push(`lock:${path.basename(String(lockPath))}`)
			// The alias is repointed while this write is queued for the lock it asked for.
			currentReferent = secondTarget
			return async () => {
				order.push("release")
				released = true
			}
		})
		const outcome = await safeWriteJson(currentLink, { id: "new" }).then(
			() => "resolved" as const,
			(error: unknown) => error,
		)

		// The staged replacement beside the second file is still there: the previous production had
		// already run its recovery scan beside that file and unlinked a leftover that belongs to a
		// writer this operation holds no lock for.
		expect(await fs.readdir(dir)).toContain(path.basename(stagedBesideSecond))
		// The second file still holds its own committed content rather than this write's payload.
		expect(JSON.parse(await fs.readFile(secondTarget, "utf8"))).toEqual({ id: "second committed" })
		// The refusal released the lock this write had actually taken. A refusal that left the
		// lock held would strand every other writer to this file until the stale timeout, so this is
		// asserted ahead of the trace below: it has to be the assertion that fails when the release
		// is missing, not one hidden behind the trace that also records the release.
		expect(released).toBe(true)
		// The repoint is provably inside the window: the key was resolved against the first file,
		// the lock was taken for the first file, and only after that did the alias start resolving
		// to the second one.
		expect(order).toEqual([
			`resolve:${path.basename(firstTarget)}`,
			`lock:${path.basename(firstTarget)}`,
			`resolve:${path.basename(secondTarget)}`,
			"release",
		])
		expect(outcome).toBeInstanceOf(LockKeyMovedError)
		if (outcome instanceof LockKeyMovedError) {
			// The refusal names both observable paths: the lock this write holds, and the target it
			// would otherwise have published onto.
			expect(outcome.acquiredLockKey).toBe(firstTarget)
			expect(outcome.resolvedTargetPath).toBe(secondTarget)
		}
	})
	it("refuses to publish onto the name a peer turned into a plain file of its own while holding the old key", async () => {
		// The lock is chosen from what the name meant when this write queued. A peer can then replace
		// the link with a regular file that carries the link's own name: the name resolves to that
		// spelling, which is the very string a target that is not there yet falls back to, so the check
		// beside the recovery pass lets it through and the merge read, the staged copy and the commit
		// rename land on the peer's file - a file this write holds no lock for.
		const dir = await makeDir("namemoved-")
		const referent = path.join(dir, "history_item_referent.json")
		const aliasFile = path.join(dir, "alias.json")
		currentLink = aliasFile
		// Both files are real: the assertions below report what happened to committed bytes, not what a
		// double recorded.
		await fs.writeFile(referent, JSON.stringify({ id: "referent committed" }))
		await fs.writeFile(aliasFile, JSON.stringify({ id: "peer committed through the name" }))
		let nameStillMeansReferent = true
		const order: string[] = []
		let released = false
		mockedRealpath.mockImplementation(async (target) => {
			if (target === currentLink) {
				order.push(`resolve:${path.basename(nameStillMeansReferent ? referent : aliasFile)}`)
				return nameStillMeansReferent ? referent : aliasFile
			}
			return String(target)
		})
		mockedLstat.mockImplementation(async (target) => symlinkStat(target))
		mockedReadlink.mockImplementation(async (target) =>
			target === currentLink ? referent : Promise.reject(new Error("not a link")),
		)
		mockedAcquireFileLock.mockImplementation(async (lockPath) => {
			order.push(`lock:${path.basename(String(lockPath))}`)
			// The swap lands inside the window this case is about: after the key was chosen for the
			// referent, before this write looks under the lock at what the name means.
			nameStillMeansReferent = false
			return async () => {
				order.push("release")
				released = true
			}
		})
		const outcome = await safeWriteJson(aliasFile, { id: "new" }).then(
			() => "resolved" as const,
			(error: unknown) => error,
		)

		// The file the name now means still holds the content that was committed through it. The
		// previous production renamed this write's payload onto it while holding the other file`s
		// lock, which is the lost publish the finding is about.
		expect(JSON.parse(await fs.readFile(aliasFile, "utf8"))).toEqual({
			id: "peer committed through the name",
		})
		// The file this write does hold a lock for is left alone too.
		expect(JSON.parse(await fs.readFile(referent, "utf8"))).toEqual({ id: "referent committed" })
		// Asserted ahead of the trace below: a refusal that left the advisory lock held would strand
		// every other writer to this file until the stale timeout, and that has to be the assertion
		// that fails when the release is missing.
		expect(released).toBe(true)
		// The swap is provably inside the window: the key and the lock name the referent, and only
		// after that did the name start resolving to its own spelling.
		expect(order).toEqual([
			`resolve:${path.basename(referent)}`,
			`lock:${path.basename(referent)}`,
			`resolve:${path.basename(aliasFile)}`,
			`resolve:${path.basename(aliasFile)}`,
			"release",
		])
		expect(outcome).toBeInstanceOf(LockKeyMovedError)
		if (outcome instanceof LockKeyMovedError) {
			// The refusal names the lock this write actually holds and the target it would otherwise
			// have published onto.
			expect(outcome.acquiredLockKey).toBe(referent)
			expect(outcome.resolvedTargetPath).toBe(aliasFile)
			// Honest about what already ran: the recovery pass had its turn beside the moved name, so
			// only the publish is promised to have stayed unwritten.
			expect(outcome.message).toContain("nothing was published")
		}
	})

	it("publishes an ordinary first write whose key differs from its own spelling only by normalization", async () => {
		// The lock key is canonical while the caller's spelling need not be: an ancestor directory reached
		// through a link makes the key and the requested path differ with nothing moved and no file
		// repointed. Both guards on this path therefore exempt the state where the target is not there
		// yet, because that fallback is the caller's own spelling and the canonical key of that spelling is
		// the key already held. Simplifying either half into a plain comparison would refuse this write -
		// a brand new file in a writable directory - which is the new failure the exemptions exist to keep
		// away. The named directory is real, so the absent-target resolution below is a real ENOENT; only
		// what the directory resolves to is supplied by the double, exactly as the link cases above do.
		const canonicalDir = await makeDir("normkey-canonical-")
		const namedDir = await makeDir("normkey-named-")
		const callerPath = path.join(namedDir, "task.json")
		const canonicalKey = path.join(canonicalDir, "task.json")
		// The real resolution is still what answers for the file itself: the target is genuinely
		// absent from the named directory, so the fallback below is a real ENOENT and not a double.
		const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		currentLink = namedDir
		const order: string[] = []
		let released = false
		mockedRealpath.mockImplementation(async (target) => {
			const text = String(target)
			if (text === namedDir) {
				order.push(`resolve:ancestor`)
				return canonicalDir
			}
			order.push(`resolve:caller`)
			// Real absence, not a double: the file is not in the named directory, so the resolution
			// falls back to the spelling the caller was given.
			return actual.realpath(text)
		})
		mockedLstat.mockImplementation(async (target) => {
			order.push(`lstat:caller`)
			if (String(target) === namedDir) {
				// The directory is the only part whose meaning the double supplies: it resolves through
				// a link, which is what makes the key differ from the spelling the caller named.
				return symlinkStat(target)
			}
			throw enoent
		})
		mockedAcquireFileLock.mockImplementation(async () => {
			order.push(`lock:canonical`)
			return async () => {
				order.push(`release`)
				released = true
			}
		})
		const outcome = await safeWriteJson(callerPath, { id: "written" }).then(
			() => "resolved" as const,
			(error: unknown) => error,
		)

		// The harm this row protects against is a new refusal on an ordinary path: a write that is
		// allowed today would start throwing LockKeyMovedError because the key and the spelling differ.
		expect(outcome).toBe("resolved")
		// And the write really landed where the caller named it, with the intended content.
		expect(JSON.parse(await fs.readFile(callerPath, "utf8"))).toEqual({ id: "written" })
		expect(released).toBe(true)
		// The two states the exemptions separate are pinned here: the key really was the canonical
		// spelling of a different directory, while the recovery and publish resolutions both reported
		// the caller's own spelling because the target was absent.
		expect(mockedAcquireFileLock).toHaveBeenCalledWith(canonicalKey)
		expect(order).toEqual([
			`resolve:caller`,
			`lstat:caller`,
			`resolve:ancestor`,
			`lock:canonical`,
			`resolve:caller`,
			`lstat:caller`,
			`resolve:caller`,
			`lstat:caller`,
			`release`,
		])
	})
	it("releases the lock when the resolution under the lock rejects", async () => {
		const order: string[] = []
		let released = false
		const dir = await makeDir("lockkey-")
		const referent = path.join(dir, "history_item.json")
		currentLink = path.join(dir, "link.json")

		// A real dangling link: the walk tolerates it so the caller can queue behind
		// the peer, but once the lock is held the strict rejection still applies. A
		// rejection outside the protected block would leave the lock held until the
		// stale timeout for every other writer to the same file.
		mockedRealpath.mockImplementation(async () => {
			throw enoent
		})
		mockedLstat.mockImplementation(async (target) => {
			order.push("lstat")
			return symlinkStat(target)
		})
		mockedReadlink.mockImplementation(async (target) =>
			target === currentLink ? referent : Promise.reject(new Error("not a link")),
		)
		mockedAcquireFileLock.mockImplementation(async () => {
			order.push("lock")
			return async () => {
				order.push("release")
				released = true
			}
		})

		await expect(safeWriteJson(currentLink, { id: "task-1" })).rejects.toThrow(enoent)
		expect(released).toBe(true)
		// The strict rejection is reached through the ENOENT + symlink branch, not
		// through a synchronous throw that skips it.
		// Same extra in-lock resolution as the case above: the recovery scan resolves the publish
		// target before scanning for leftovers. The claim this case pins - the strict rejection
		// happens inside the protected block, so the lock is released - is unchanged: the entry
		// after "lock" is still a resolution that rejects, and "release" still follows it.
		expect(order).toEqual(["lstat", "lock", "lstat", "lstat", "release"])
	})

	it("canonicalizes the parent directory when the file itself is not there yet", async () => {
		// fs.realpath canonicalizes every component, including a symlinked ancestor
		// directory or a Windows 8.3 short name. If the fallback returns the alias
		// directory, the key depends on whether the file exists at the moment the key
		// is computed, and a writer that resolved the canonical directory takes a
		// different lock for the same file.
		const aliasDir = path.join(os.tmpdir(), "alias-dir")
		const canonicalDir = path.join(os.tmpdir(), "canonical-dir")
		const file = path.join(aliasDir, "history_item.json")
		mockedRealpath.mockImplementation(async (target) => {
			if (target === file) throw enoent
			return canonicalDir
		})
		mockedLstat.mockImplementation(
			async () => ({ isSymbolicLink: () => false, isFile: () => true }) as unknown as BigIntStats,
		)

		expect(await resolveLockKey(file)).toBe(path.join(canonicalDir, "history_item.json"))
	})
})

it("does not log a cleanup error when the safety net finds the temp file already gone", async () => {
	// safeWriteText removes its own temp file on failure, so the safety net in
	// safeWriteJson normally finds it gone. That is the expected outcome, not a
	// second failure, and it must not be logged as one.
	const dir = await makeDir("cleanup-")
	const target = path.join(dir, "history_item.json")
	currentLink = ""
	mockedRealpath.mockImplementation(async (t) => String(t))
	mockedLstat.mockImplementation(async (t) => symlinkStat(t))

	const renameSpy = vi.spyOn(fs, "rename").mockRejectedValue(new Error("commit rename failed"))
	const unlinkSpy = vi.spyOn(fs, "unlink").mockRejectedValue(enoent)
	const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

	await expect(safeWriteJson(target, { id: "task-1" })).rejects.toThrow("commit rename failed")

	// Only the original failure is reported.
	expect(consoleError).toHaveBeenCalledTimes(1)

	renameSpy.mockRestore()
	unlinkSpy.mockRestore()
	consoleError.mockRestore()
})
