/**
 * Tests for the guarded-write compare-and-swap core (upstream epic #1375,
 * phase A4a).
 *
 * Covers guard selection through the S2 observation registry, version-token
 * CAS, remediation messages, and the per-absolute-path FIFO chain: FIFO
 * ordering, last-write-wins for same-task writes through the post-publish
 * observation refresh, no wedge after a rejected link, and independence across
 * paths.
 */

import * as fs from "fs/promises"
import * as path from "path"

import { describe, expect, it, beforeEach, vi } from "vitest"

import {
	canonicalizeForApproval,
	createIfAbsent,
	guardedWrite,
	replaceIfVersion,
	resetChain,
	GuardRejectedError,
} from "../guardedWrite"
import { safeWriteText } from "../../../services/file-safety/safeWriteText"
import { computeVersionToken } from "../../../utils/versionToken"
import { withFileLock } from "../../../utils/fileLock"
import { resolveLockKey } from "../../../services/file-safety/safeWriteText"
import { ObservationRegistry } from "../../task/observationRegistry"
import type { Task } from "../../task/Task"

// -- Mocks -------------------------------------------------------------------

vi.mock("fs/promises", () => ({
	access: vi.fn(),
	mkdir: vi.fn(),
	stat: vi.fn(),
	realpath: vi.fn(),
	lstat: vi.fn(),
}))

vi.mock("../../../utils/versionToken", () => ({
	computeVersionToken: vi.fn(),
}))

vi.mock("../../../services/file-safety/safeWriteText", () => ({
	safeWriteText: vi.fn(),
	resolveLockKey: vi.fn(async (p: string) => p),
}))

vi.mock("../../../utils/fileLock", () => ({
	withFileLock: vi.fn(),
}))

const mockedWithFileLock = vi.mocked(withFileLock)
const mockedResolveLockKey = vi.mocked(resolveLockKey)
const mockedFsAccess = vi.mocked(fs.access)
const mockedFsRealpath = vi.mocked(fs.realpath)
const mockedFsLstat = vi.mocked(fs.lstat)
const mockedComputeVersionToken = vi.mocked(computeVersionToken)
const mockedSafeWriteText = vi.mocked(safeWriteText)
const mockedFsMkdir = vi.mocked(fs.mkdir)

// -- Fixtures ----------------------------------------------------------------

const WORKSPACE = "/test/workspace"

/** Resolve a fixture path the same way guardedWrite resolves task.cwd-relative paths. */
const abs = (relPath: string): string => path.resolve(WORKSPACE, relPath)

interface MockTaskOptions {
	cwd?: string
	observationRegistry?: ObservationRegistry
	abort?: boolean
}

/**
 * Minimal structural Task: guardedWrite only reads task.cwd and
 * task.observationRegistry. The real Task constructor needs the full provider
 * machinery, so a single documented double cast stands in for the class.
 */
function createMockTask(options: MockTaskOptions = {}): Task & { abortState: { abort: boolean } } {
	// Task.ts:3587 exposes abort as an accessor over the task's run state, so the double
	// exposes it the same way instead of a writable field: a test that needs the abort to
	// land mid-flight flips abortState.abort, and the code under test still reads it through
	// the accessor shape it reads on a real task. Same shape as the 1915/1916 unit branches.
	const abortState = { abort: options.abort ?? false }
	const task = {
		cwd: options.cwd ?? WORKSPACE,
		get abort(): boolean {
			return abortState.abort
		},
		observationRegistry: options.observationRegistry ?? new ObservationRegistry(),
		abortState,
	}
	// The double carries only the members guardedWrite reads, plus the abort state holder
	// it drives that accessor through.
	return task as unknown as Task & { abortState: { abort: boolean } }
}

/**
 * Drain the promise queues a fixed number of times so a row can assert what has and has
 * not started while an awaited publish is still pending. Wall-clock timers are avoided on
 * purpose: every file operation in this file is a double, so the only thing between an
 * assertion and the work it describes is queue depth.
 */
async function drainPromiseQueues(turns: number): Promise<void> {
	for (let turn = 0; turn < turns; turn++) {
		await new Promise((resolve) => setImmediate(resolve))
	}
}

// -- Tests -------------------------------------------------------------------

describe("guardedWrite (S4a, epic #1375)", () => {
	beforeEach(() => {
		vi.resetAllMocks()
		mockedWithFileLock.mockImplementation((filePath, operation) => operation(path.resolve(filePath)))
		// The canonical containment check resolves the workspace first, and an
		// unresolvable workspace now refuses the write instead of falling back to the
		// lexical decision. The fixture workspace is not a real directory, so the default
		// is "every path resolves to itself": containment behaves exactly as the lexical
		// spelling, and the containment tests below override it to exercise links.
		mockedFsRealpath.mockImplementation(async (p) => String(p))
		// Nothing on the walked path is a symlink by default; the dangling-link test
		// overrides this for the component it plants.
		mockedFsLstat.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
		resetChain()
	})

	describe("unobserved create", () => {
		it("succeeds when the file is absent and publishes via safeWriteText", async () => {
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1") // post-publish refresh
			const task = createMockTask()

			await guardedWrite(task, "new-file.txt", "hello", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("new-file.txt"), "hello")
		})

		it("publishes caller-supplied bytes unchanged", async () => {
			// The extension host hands over bytes already encoded by VS Code's
			// codec; the guard must pass them to the publish primitive as they are.
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1") // post-publish refresh
			const task = createMockTask()

			await guardedWrite(task, "bytes.txt", Buffer.from([0x00, 0x68]), "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("bytes.txt"), Buffer.from([0x00, 0x68]))
		})

		it("records an unobserved create as complete so a later full-file update is allowed", async () => {
			// Nothing was read, so the model supplied the whole file: the post-publish
			// refresh must record completeness, otherwise the next update would be
			// rejected as a partial read.
			const reg = new ObservationRegistry()
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "new-file.txt", "hello", "create")

			expect(reg.get(abs("new-file.txt"))?.complete).toBe(true)
		})

		it("carries a caller-supplied completeness through the publish for a fresh destination", async () => {
			// A move publishes content built from a view of another file. Recording the
			// create as complete would hand the model authority over source lines it never
			// read, so the caller's completeness has to survive the refresh.
			const reg = new ObservationRegistry()
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "new-file.txt", "hello", "create", false)

			expect(reg.get(abs("new-file.txt"))?.complete).toBe(false)
		})

		it("fails with the read-first remediation when the file exists - nothing published", async () => {
			mockedFsAccess.mockResolvedValue(undefined)
			const task = createMockTask()

			const rejection = guardedWrite(task, "existing.txt", "hello", "create")
			await expect(rejection).rejects.toThrow(
				"File already exists at " +
					"existing.txt" +
					" and was not read before this write -- read the file first, then retry.",
			)
			// The verdict is machine-readable: a caller must branch on the reason code, and this
			// remediation belongs to the never-read class, not to a moved version.
			await expect(rejection).rejects.toMatchObject({ reason: "unobserved" })
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("rethrows I/O errors that are not ENOENT verbatim (no guard verdict on access failure)", async () => {
			const failures = [{ code: "EACCES" }, null, "volume offline", new Error("EIO-ish failure")]
			for (const failure of failures) {
				mockedFsAccess.mockRejectedValueOnce(failure)
				await expect(createIfAbsent(abs("io-error.txt"), "x", "io-error.txt")).rejects.toBe(failure)
			}
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})

	describe("deleted-after-read target", () => {
		it("normalizes an ENOENT from the version token into the re-read remediation", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("vanished.txt"), "v1")
			const task = createMockTask({ observationRegistry: reg })

			// The file was deleted after the read: the token computation fails
			// with a raw ENOENT, which the guard must convert into the standard
			// re-read-then-retry contract.
			mockedComputeVersionToken.mockRejectedValue({ code: "ENOENT" })

			const rejection = guardedWrite(task, "vanished.txt", "next", "update")
			await expect(rejection).rejects.toThrow("File was deleted after it was read")
			// A token recorded at read time that no longer exists is the stale verdict: the file the
			// model read is gone, which is exactly a version mismatch, not a separate class.
			await expect(rejection).rejects.toMatchObject({ reason: "stale-version" })
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("rethrows non-ENOENT token failures verbatim from replaceIfVersion", async () => {
			const failure = { code: "EACCES" }
			mockedComputeVersionToken.mockRejectedValueOnce(failure)

			await expect(replaceIfVersion(abs("locked.txt"), "v1", "next", "locked.txt")).rejects.toBe(failure)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})
	describe("unobserved update", () => {
		it("succeeds when the file is absent (same create guard)", async () => {
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1") // post-publish refresh
			const task = createMockTask()

			await guardedWrite(task, "new-file.txt", "hello", "update")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("new-file.txt"), "hello")
		})

		it("fails with the read-first remediation when the file exists - nothing published", async () => {
			mockedFsAccess.mockResolvedValue(undefined)
			const task = createMockTask()

			await expect(guardedWrite(task, "existing.txt", "hello", "update")).rejects.toThrow(
				"File already exists at " +
					"existing.txt" +
					" and was not read before this write -- read the file first, then retry.",
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})

	describe("workspace containment", () => {
		it("rejects an absolute path outside the workspace before any lock or publish", async () => {
			const task = createMockTask()

			const rejection = guardedWrite(task, "/elsewhere/outside.txt", "data", "create")
			await expect(rejection).rejects.toThrow("Path resolves outside the workspace")
			// Containment failure carries its own reason code, so a caller can honor it as a
			// containment decision instead of mistaking it for a stale version.
			await expect(rejection).rejects.toMatchObject({ reason: "outside-workspace" })

			// Nothing is queued, locked, or touched: the decision is made on the path
			// alone, before the FIFO chain or the filesystem is involved.
			expect(mockedWithFileLock).not.toHaveBeenCalled()
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
			expect(mockedFsAccess).not.toHaveBeenCalled()
		})

		it("rejects a relative path that escapes the workspace through dot-dot", async () => {
			const task = createMockTask()

			await expect(guardedWrite(task, "../outside.txt", "data", "create")).rejects.toThrow(
				"Path resolves outside the workspace",
			)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("rejects a target whose resolved path leaves the workspace", async () => {
			// The lexical check cannot see a link that lands outside. With the workspace
			// resolvable, the canonical comparison is what rejects the write.
			mockedFsRealpath.mockImplementation(async (p) => {
				const s = String(p)
				if (s === path.resolve(WORKSPACE)) {
					return "/real/workspace"
				}
				return "/real/outside/secret.txt"
			})
			const task = createMockTask()

			await expect(guardedWrite(task, "planted.txt", "data", "create")).rejects.toThrow(
				"resolves through a link to outside the workspace",
			)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("fails closed when the workspace itself cannot be resolved", async () => {
			// EACCES/ELOOP on the workspace means a symlink inside it would never be resolved, so
			// the containment decision cannot be made at all: the write is refused rather than
			// falling back to the lexical-only check.
			mockedFsRealpath.mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }))
			const task = createMockTask()

			// The first resolution that fails is the target's own; either refusal is
			// fail-closed and neither publishes.
			await expect(guardedWrite(task, "inside.txt", "data", "create")).rejects.toThrow(/could not be resolved/)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("refuses a write when the workspace directory itself is missing", async () => {
			// ENOENT on the workspace used to fall through to the lexical-only decision.
			// A workspace that is not on disk cannot contain the write, and the lexical
			// check is the one a planted symlink defeats, so the write is refused.
			mockedFsRealpath.mockImplementation(async (p) => {
				if (String(p) === path.resolve(WORKSPACE)) {
					throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
				}
				return String(p)
			})
			const task = createMockTask()

			await expect(guardedWrite(task, "inside.txt", "data", "create")).rejects.toThrow(
				"Workspace could not be resolved",
			)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
			expect(mockedWithFileLock).not.toHaveBeenCalled()
		})

		it("accepts a write in a workspace folder that does resolve when another folder cannot", async () => {
			// A second workspace folder that cannot be canonicalized must not veto every guarded
			// write. It is dropped from the allow-list, which only narrows what is admitted:
			// this write is inside a folder that DID resolve.
			mockedFsRealpath.mockImplementation(async (p) => {
				if (String(p) === path.resolve(WORKSPACE)) {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" })
				}
				return String(p)
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask()

			await guardedWrite(task, "/other-folder/in.txt", "data", "create", undefined, {
				additionalRoots: ["/other-folder"],
			})

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("/other-folder/in.txt"), "data")
		})

		it("still refuses a write that lives only under the folder that cannot be resolved", async () => {
			// Dropping the broken root narrows the allow-list, it does not widen it: a target
			// that only the broken root could have vouched for is still refused.
			mockedFsRealpath.mockImplementation(async (p) => {
				if (String(p) === path.resolve(WORKSPACE)) {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" })
				}
				return String(p)
			})
			const task = createMockTask()

			await expect(
				guardedWrite(task, "inside.txt", "data", "create", undefined, {
					additionalRoots: ["/other-folder"],
				}),
			).rejects.toThrow("not inside any workspace folder that could be resolved")

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("refuses a target that runs through a dangling symlink ancestor", async () => {
			// A component of the path exists as a symlink whose referent is gone. realpath
			// reports ENOENT for it, which is also what a not-yet-created directory
			// reports; rejoining the lexical names would authorize a write whose publish
			// lands outside the container that was checked.
			const planted = path.join(path.resolve(WORKSPACE), "linkdir")
			mockedFsRealpath.mockImplementation(async (p) => {
				const s = String(p)
				if (s === path.resolve(WORKSPACE)) return path.resolve(WORKSPACE)
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})
			mockedFsLstat.mockImplementation(async (p) => {
				if (String(p) === planted) {
					return { isSymbolicLink: () => true } as never
				}
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})
			const task = createMockTask()

			await expect(guardedWrite(task, "linkdir/nested/new.txt", "data", "create")).rejects.toThrow(
				"runs through a link",
			)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("refuses a target whose leaf is a dangling symlink", async () => {
			// realpath reports ENOENT for a dangling leaf exactly as for a missing
			// file, and the ancestor walk then authorizes the lexical path. The
			// publish resolves the name again - it could follow a referent the
			// guard never checked - so a dangling leaf is refused before publish.
			const leaf = path.join(path.resolve(WORKSPACE), "ghost.txt")
			mockedFsRealpath.mockImplementation(async (p) => {
				const s = String(p)
				if (s === path.resolve(WORKSPACE)) return path.resolve(WORKSPACE)
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})
			mockedFsLstat.mockImplementation(async (p) => {
				if (String(p) === leaf) {
					return { isSymbolicLink: () => true } as never
				}
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})
			const task = createMockTask()

			await expect(guardedWrite(task, "ghost.txt", "data", "create")).rejects.toThrow(
				"link that does not resolve",
			)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("re-checks containment under the lock, after the wait on the FIFO chain", async () => {
			// The path was inside the workspace when it was queued; a link is swapped in while the
			// write waits. The publish must not follow the new link.
			let targetLookups = 0
			mockedFsRealpath.mockImplementation(async (p) => {
				const s = String(p)
				if (s === path.resolve(WORKSPACE)) {
					return "/real/workspace"
				}
				targetLookups++
				return targetLookups === 1 ? "/real/workspace/in.txt" : "/real/outside/secret.txt"
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			const task = createMockTask()

			await expect(guardedWrite(task, "in.txt", "data", "create")).rejects.toThrow(
				"resolves through a link to outside the workspace",
			)

			expect(targetLookups).toBeGreaterThan(1)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
		it("publishes when the resolved path stays inside the workspace", async () => {
			mockedFsRealpath.mockImplementation(async (p) => {
				const s = String(p)
				if (s === path.resolve(WORKSPACE)) {
					return "/real/workspace"
				}
				return "/real/workspace/nested/in.txt"
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			// The lock key resolves the same way the containment check does, so the
			// canonical target it authorizes is the target the lock is held on.
			mockedResolveLockKey.mockResolvedValue("/real/workspace/nested/in.txt")
			const task = createMockTask()

			await guardedWrite(task, "nested/in.txt", "data", "create")

			// The publish goes to the canonical target the containment check
			// authorized, not to the alias the caller spelled.
			expect(mockedSafeWriteText).toHaveBeenCalledWith("/real/workspace/nested/in.txt", "data")
		})

		it("publishes to the canonical target the containment check authorized, not to the alias", async () => {
			// The check resolves the alias once and must publish to THAT value:
			// safeWriteText re-resolves whatever path it is given, so handing it
			// the alias lets a link retargeted after the check send the bytes to a
			// file the containment decision never covered.
			const alias = abs("link.txt")
			const referent = path.join(path.resolve(WORKSPACE), "real.txt")
			mockedFsRealpath.mockImplementation(async (p) => {
				const str = String(p)
				if (str === alias) {
					return referent
				}
				return str
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			// resolveLockKey follows the same link, so the lock key is the referent.
			mockedResolveLockKey.mockResolvedValue(referent)
			const task = createMockTask()

			await guardedWrite(task, "link.txt", "data", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(referent, "data")
		})

		it("compares the expected version against the bound canonical target", async () => {
			// The version check and the publish must act on one target: comparing
			// the token against the alias while publishing to the canonical path
			// (or vice versa) authorizes a file the check never looked at.
			const alias = abs("link.txt")
			const referent = path.join(path.resolve(WORKSPACE), "real.txt")
			mockedFsRealpath.mockImplementation(async (p) => {
				const str = String(p)
				if (str === alias) {
					return referent
				}
				return str
			})
			mockedComputeVersionToken.mockResolvedValue("v1")
			// The lock-key double has to model what the real resolver does: for a stable alias the
			// canonical key is the referent, so the under-lock re-derivation matches the key that was
			// acquired. This is the same line the other alias cases set; without it the double claims
			// two locks for one file and the re-derivation refuses a write that never moved.
			mockedResolveLockKey.mockResolvedValue(referent)
			const task = createMockTask()
			task.observationRegistry.observe(alias, "v1", true)

			await guardedWrite(task, "link.txt", "data", "update")

			// The FIRST token read is the version comparison (the post-publish
			// refresh also reads the bound target, so call order is the assertion).
			expect(mockedComputeVersionToken.mock.calls[0]).toEqual([referent])
			expect(mockedSafeWriteText).toHaveBeenCalledWith(referent, "data")
		})
	})

	describe("approved outside-workspace writes", () => {
		it("publishes a target outside the workspace once the tool layer obtained approval for it", async () => {
			// The write tools classify against ALL workspace folders and put an outside-
			// workspace path in front of the user. Once the user approved that path, the
			// guard must not reject the write it was told about.
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask()

			await guardedWrite(task, "/elsewhere/outside.txt", "data", "create", undefined, {
				approvedOutsideWorkspace: true,
				approvedCanonicalTarget: abs("/elsewhere/outside.txt"),
			})

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("/elsewhere/outside.txt"), "data")
		})

		it("still rejects the same target when no approval was obtained", async () => {
			// The flag means 'an approval decision was obtained', not 'the path is outside'.
			// An unapproved call keeps the containment checks in force.
			const task = createMockTask()

			await expect(
				guardedWrite(task, "/elsewhere/outside.txt", "data", "create", undefined, {
					approvedOutsideWorkspace: false,
				}),
			).rejects.toThrow("Path resolves outside the workspace")

			expect(mockedWithFileLock).not.toHaveBeenCalled()
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("re-checks the approved identity under the lock and rejects a swapped-in link", async () => {
			// Containment was the user's decision, but the target must still be the target the
			// user saw: a link planted while the write waits on the chain would move the
			// publish, so the identity comparison rejects it.
			let targetLookups = 0
			mockedFsRealpath.mockImplementation(async (_p) => {
				targetLookups++
				return targetLookups === 1 ? "/real/approved/outside.txt" : "/real/elsewhere/secret.txt"
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			const task = createMockTask()

			const rejection = guardedWrite(task, "/elsewhere/outside.txt", "data", "create", undefined, {
				approvedOutsideWorkspace: true,
				approvedCanonicalTarget: "/real/approved/outside.txt",
			})
			await expect(rejection).rejects.toThrow("no longer resolves to the path that was approved")
			// The user approved a different canonical target: this is an authorization verdict, not
			// a version one, and it has to be named as such so a caller cannot adopt a byte match
			// on top of an approval that was never satisfied.
			await expect(rejection).rejects.toMatchObject({ reason: "approval-identity" })

			expect(targetLookups).toBeGreaterThan(1)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("refuses an approved write whose name was repointed before the guard ran", async () => {
			// The user approved /elsewhere/approved.txt. Before the guarded publish the name is
			// repointed at a link to /elsewhere/victim.txt, so EVERY lookup the guard performs
			// sees the swapped identity. A baseline taken from any lookup would accept this
			// write; the identity captured before the approval does not.
			mockedFsRealpath.mockImplementation(async (p) =>
				String(p).startsWith("/elsewhere") ? "/elsewhere/victim.txt" : String(p),
			)
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			const task = createMockTask()

			await expect(
				guardedWrite(task, "/elsewhere/approved.txt", "data", "create", undefined, {
					approvedOutsideWorkspace: true,
					approvedCanonicalTarget: "/elsewhere/approved.txt",
				}),
			).rejects.toThrow("no longer resolves to the path that was approved")

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("refuses an approved write that carries no identity captured before the approval", async () => {
			// Without the pre-approval identity there is nothing to bind the publish to, so the
			// approved path cannot be taken at all: fail closed rather than trusting a lookup
			// performed after the approval.
			mockedFsRealpath.mockImplementation(async (p) => String(p))
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			const task = createMockTask()

			const rejection = guardedWrite(task, "/elsewhere/outside.txt", "data", "create", undefined, {
				approvedOutsideWorkspace: true,
			})
			await expect(rejection).rejects.toThrow("was not captured before approval")
			// Same verdict as a mismatched identity: the approval cannot be bound to this publish.
			await expect(rejection).rejects.toMatchObject({ reason: "approval-identity" })

			expect(mockedWithFileLock).not.toHaveBeenCalled()
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("contains a write in another workspace folder named by the caller", async () => {
			// Multi-root workspace: the tool layer treats a path in a second folder as an
			// ordinary in-workspace edit and asks for no approval, so the guard must accept
			// it once the caller names that root.
			mockedFsRealpath.mockImplementation(async (p) => String(p))
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask()

			await guardedWrite(task, "/other-folder/in.txt", "data", "create", undefined, {
				additionalRoots: ["/other-folder"],
			})

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("/other-folder/in.txt"), "data")
		})

		it("rejects that same second-folder path when the caller does not name the root", async () => {
			mockedFsRealpath.mockImplementation(async (p) => String(p))
			const task = createMockTask()

			await expect(guardedWrite(task, "/other-folder/in.txt", "data", "create")).rejects.toThrow(
				"Path resolves outside the workspace",
			)

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})

	describe("observed create", () => {
		it("recreates a file that vanished after the read", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("gone.txt"), "v1")
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1") // post-publish refresh
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "gone.txt", "back", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("gone.txt"), "back")
		})

		it("goes through the version guard when the file still exists", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("kept.txt"), "v1")
			mockedFsAccess.mockResolvedValue(undefined)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "kept.txt", "rewritten", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("kept.txt"), "rewritten")
		})

		it("fails with the stale remediation suffix when the version moved", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("kept.txt"), "v1")
			mockedFsAccess.mockResolvedValue(undefined)
			mockedComputeVersionToken.mockResolvedValue("v2")
			const task = createMockTask({ observationRegistry: reg })

			const rejection = guardedWrite(task, "kept.txt", "rewritten", "create")
			await expect(rejection).rejects.toThrow(
				"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
			)
			// The compare-and-swap verdict is the one a caller may treat as already satisfied when
			// the bytes on disk turn out to match, so it has to be identifiable by code.
			await expect(rejection).rejects.toMatchObject({ reason: "stale-version" })
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("defers to the version guard when the access check is denied (not ENOENT)", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("locked.txt"), "v1")
			mockedFsAccess.mockRejectedValue({ code: "EACCES" })
			mockedComputeVersionToken.mockResolvedValue("v2")
			const task = createMockTask({ observationRegistry: reg })

			await expect(guardedWrite(task, "locked.txt", "rewritten", "create")).rejects.toThrow(
				"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})

	describe("observed update (version CAS)", () => {
		it("publishes when the on-disk version matches the observation", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "new content", "update")

			expect(mockedComputeVersionToken).toHaveBeenCalledWith(abs("doc.txt"))
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "new content")
		})

		it("fails with the stale remediation suffix when the version moved - nothing published", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v2")
			const task = createMockTask({ observationRegistry: reg })

			await expect(guardedWrite(task, "doc.txt", "new content", "update")).rejects.toThrow(
				"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})

	describe("observed update (read completeness, S4b follow-up #46)", () => {
		it("rejects a full-file update when only a partial read observed the file - no I/O, nothing published", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", false)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			const rejection = guardedWrite(task, "doc.txt", "new content", "update")
			await expect(rejection).rejects.toThrow(
				"File was only partially read (line slice, range, truncated view, or indentation block) -- " +
					"a full-file replacement needs the complete content; re-read the whole file, then retry.",
			)
			// A partial read is not the same verdict as no read at all: the target was observed, but
			// only as a slice. The reason names the actual decision so a caller cannot lump the two
			// together when deciding whether a later success may be adopted.
			await expect(rejection).rejects.toMatchObject({ reason: "partial-observation" })
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
			expect(mockedComputeVersionToken).not.toHaveBeenCalled()
			expect(mockedFsAccess).not.toHaveBeenCalled()
		})

		it("publishes a full-file update when the observation is complete and the version matches", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", true)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "new content", "update")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "new content")
		})

		it("leaves edit-kind publishes unaffected by a partial observation - the model saw the edited region", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", false)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "patched", "edit")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "patched")
		})

		it("keeps a partial observation partial after an edit so a later full replacement is rejected", async () => {
			// The edit replaced only the region the model saw. Refreshing the
			// observation to complete would let a following full-file write publish
			// content built from the slice alone.
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", false)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "patched", "edit")

			expect(reg.get(abs("doc.txt"))?.complete).toBe(false)

			await expect(guardedWrite(task, "doc.txt", "full replacement", "update")).rejects.toThrow(
				"File was only partially read (line slice, range, truncated view, or indentation block) -- " +
					"a full-file replacement needs the complete content; re-read the whole file, then retry.",
			)
		})

		it("rejects a create-kind full-file overwrite of an existing file when only a partial read observed it", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", false)
			mockedFsAccess.mockResolvedValue(undefined) // target still on disk
			const task = createMockTask({ observationRegistry: reg })

			// A "create" whose target exists publishes through the same
			// full-file replacement path as "update": a partial observation must
			// not authorize dropping the content the model never read.
			await expect(guardedWrite(task, "doc.txt", "created", "create")).rejects.toThrow(
				"File was only partially read (line slice, range, truncated view, or indentation block) -- " +
					"a full-file replacement needs the complete content; re-read the whole file, then retry.",
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
			expect(mockedComputeVersionToken).not.toHaveBeenCalled()
		})

		it("allows a create-kind recreate of a vanished file despite a partial observation - a fresh create needs no prior read", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", false)
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" }) // target absent
			mockedComputeVersionToken.mockResolvedValue("v1") // post-publish refresh
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "created", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "created")
		})

		it("publishes a create-kind overwrite of an existing file when the observation is complete", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			mockedFsAccess.mockResolvedValue(undefined) // target still on disk
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "created", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "created")
		})
	})

	describe("observation refresh after publish (S4b review round)", () => {
		it("refreshes the observation with the post-publish token so a consecutive edit does not fail stale", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			const task = createMockTask({ observationRegistry: reg })
			// The first publish moves the on-disk token: edit 1's pre-write CAS
			// sees v1, the post-publish refresh sees v2, and edit 2's CAS sees v2.
			mockedComputeVersionToken.mockResolvedValueOnce("v1").mockResolvedValueOnce("v2").mockResolvedValue("v2")

			await guardedWrite(task, "doc.txt", "first edit", "edit")
			await guardedWrite(task, "doc.txt", "second edit", "edit")

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(mockedSafeWriteText).toHaveBeenLastCalledWith(abs("doc.txt"), "second edit")
			// the observation now carries the post-publish token, complete
			expect(reg.get(abs("doc.txt"))?.version).toBe("v2")
			expect(reg.get(abs("doc.txt"))?.complete).toBe(true)
		})

		it("refreshes as a COMPLETE observation so a consecutive full-file update is not rejected partial", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			const task = createMockTask({ observationRegistry: reg })
			mockedComputeVersionToken
				.mockResolvedValueOnce("v1") // update 1 pre-write CAS
				.mockResolvedValueOnce("v2") // update 1 post-publish refresh
				.mockResolvedValue("v2") // update 2 pre-write CAS

			await guardedWrite(task, "doc.txt", "first", "update")
			await guardedWrite(task, "doc.txt", "second", "update")

			// a refresh recorded as partial would have the second update
			// rejected by the completeness gate
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(reg.get(abs("doc.txt"))?.complete).toBe(true)
		})

		it("keeps the previous observation when the post-publish token cannot be computed (deletion race after publish)", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			const task = createMockTask({ observationRegistry: reg })
			// The publish succeeded but the file was deleted before the refresh
			// stat: the token computation rejects (ENOENT) and the guard's
			// .catch normalizes it to undefined. The observation must keep the
			// pre-publish version (the next write fails closed through the
			// standard deleted/stale path) rather than a token-less record.
			mockedComputeVersionToken
				.mockResolvedValueOnce("v1") // edit 1 pre-write CAS
				.mockRejectedValueOnce({ code: "ENOENT" }) // edit 1 post-publish refresh - file deleted
				.mockResolvedValue("v1") // edit 2 pre-write CAS

			await guardedWrite(task, "doc.txt", "first edit", "edit")
			await guardedWrite(task, "doc.txt", "second edit", "edit")

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(reg.get(abs("doc.txt"))?.version).toBe("v1")
		})

		it("records no observation when the post-publish token read fails after an unobserved create", async () => {
			// Cold-start counterpart of the row above. There is no previous observation to
			// keep here, so a refresh that invents a token after a failed stat is invisible to
			// that row: it would hand the model authority over a file whose on-disk token was
			// never read. The publish must stand and the registry must stay empty.
			const reg = new ObservationRegistry()
			// Absent for every access this write makes: the guard pre-checks absence before
			// choosing the guard and createIfAbsent checks it again under the lock.
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			// The publish succeeded and the file vanished before the refresh stat, so the
			// post-publish token read rejects and tokenAfterPublish normalizes it to undefined.
			mockedComputeVersionToken.mockRejectedValueOnce({ code: "ENOENT" })
			const task = createMockTask({ observationRegistry: reg })

			await expect(guardedWrite(task, "cold.txt", "created", "create")).resolves.toBeUndefined()

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("cold.txt"), "created")
			// No token was read after the publish, so no observation may be recorded for it.
			expect(reg.get(abs("cold.txt"))).toBeUndefined()

			// The file now exists and this task never read it: the next write must be refused
			// by the read-first guard instead of publishing blind over content nobody observed.
			mockedFsAccess.mockResolvedValue(undefined)
			await expect(guardedWrite(task, "cold.txt", "second", "create")).rejects.toThrow(
				"File already exists at " +
					"cold.txt" +
					" and was not read before this write -- read the file first, then retry.",
			)
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
		})
	})

	describe("edit", () => {
		it("fails read-first when the file was never observed - nothing published, no I/O", async () => {
			const task = createMockTask()

			await expect(guardedWrite(task, "any.txt", "patched", "edit")).rejects.toThrow(
				"File not read yet -- read the file, then retry.",
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
			expect(mockedComputeVersionToken).not.toHaveBeenCalled()
			expect(mockedFsAccess).not.toHaveBeenCalled()
		})

		it("publishes when the version matches the observation", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "patched", "edit")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "patched")
		})

		it("fails with the stale remediation suffix when the version moved", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v3")
			const task = createMockTask({ observationRegistry: reg })

			await expect(guardedWrite(task, "doc.txt", "patched", "edit")).rejects.toThrow(
				"Stale version -- the file changed since you read it (expected v1, current v3); re-read the file, then retry.",
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})
	})

	describe("concurrency: per-path FIFO chain", () => {
		it("two concurrent updates on one path - serialized, both publish against the refreshed observation", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("shared.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			// The first publish stays pending so the assertions below run while the second
			// write is still queued on the per-path chain, rather than only after both writes
			// settled: a second write that started its version check and its publish while
			// the first publish was in flight would keep the call order asserted below and
			// pass the row as it stood.
			let releaseFirstPublish: () => void = () => {}
			const firstPublish = new Promise<void>((resolve) => {
				releaseFirstPublish = resolve
			})
			mockedSafeWriteText.mockImplementation(async () => {
				if (mockedSafeWriteText.mock.calls.length === 1) {
					// The first publish changes the on-disk token only when it returns, and the
					// guarded write refreshes the observation to it under the same lock.
					await firstPublish
					mockedComputeVersionToken.mockResolvedValue("v2")
				}
			})

			const p1 = guardedWrite(task, "shared.txt", "first", "update")
			const p2 = guardedWrite(task, "shared.txt", "second", "update")
			await drainPromiseQueues(25)

			// In flight: the first publish has started and the second write has reached
			// neither its version check nor its publish.
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, abs("shared.txt"), "first")
			expect(mockedComputeVersionToken).toHaveBeenCalledTimes(1)
			expect(reg.get(abs("shared.txt"))?.version).toBe("v1")

			releaseFirstPublish()
			const [r1, r2] = await Promise.allSettled([p1, p2])

			expect(r1.status).toBe("fulfilled")
			expect(r2.status).toBe("fulfilled")
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, abs("shared.txt"), "second")
			// The observation the second write CASed against is the one the first publish
			// refreshed to v2: same-task writes are last-write-wins in submission order.
			expect(reg.get(abs("shared.txt"))?.version).toBe("v2")
		})

		it("observed-absent then two concurrent creates - the second publishes against the refreshed observation", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("absent.txt"), "v1") // read before, file later vanished
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			const task = createMockTask({ observationRegistry: reg })

			let publishes = 0
			mockedSafeWriteText.mockImplementation(async () => {
				publishes += 1
				if (publishes === 1) {
					// After the first publish the file exists again under a new
					// token, and the guarded write refreshes the observation to it.
					mockedFsAccess.mockResolvedValue(undefined)
					mockedComputeVersionToken.mockResolvedValue("v2")
				}
			})

			const p1 = guardedWrite(task, "absent.txt", "first", "create")
			const p2 = guardedWrite(task, "absent.txt", "second", "create")
			const [r1, r2] = await Promise.allSettled([p1, p2])

			// Both same-task creates serialize: the second CASes against the
			// refreshed v2 observation and publishes its content last-write-wins.
			expect(r1.status).toBe("fulfilled")
			expect(r2.status).toBe("fulfilled")
			expect(publishes).toBe(2)
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, abs("absent.txt"), "first")
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, abs("absent.txt"), "second")
		})

		it("the chain settles after a rejection - a later matching write still runs", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("settle.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v2") // already stale at v1
			const task = createMockTask({ observationRegistry: reg })

			const p1 = guardedWrite(task, "settle.txt", "first", "update")
			await expect(p1).rejects.toThrow("Stale version")

			// No resetChain: the rejected link must not wedge the chain. The
			// caller re-reads the file (observation refreshed to v2) and retries.
			reg.observe(abs("settle.txt"), "v2")
			const p2 = guardedWrite(task, "settle.txt", "second", "update")
			await expect(p2).resolves.toBeUndefined()

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("settle.txt"), "second")
		})

		it("evicts settled chain entries - a later write still serializes in order", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("evict.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			// A first write settles; its chain entry is evicted with it.
			const p1 = guardedWrite(task, "evict.txt", "first", "update")
			await expect(p1).resolves.toBeUndefined()

			// Two rapid writes submitted after the eviction must still run one
			// at a time in submission order (the eviction must not drop the
			// chain for in-flight or just-enqueued links).
			const order: (string | Uint8Array)[] = []
			mockedSafeWriteText.mockImplementation(async (_path: string, content: string | Uint8Array) => {
				order.push(content)
			})
			const p2 = guardedWrite(task, "evict.txt", "second", "update")
			const p3 = guardedWrite(task, "evict.txt", "third", "update")
			await Promise.all([p2, p3])

			expect(order).toEqual(["second", "third"])
			// Three publishes in total: the settled first write plus the two
			// serialized rapid writes.
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(3)
		})

		it("writes on different paths are independent (no cross-path serialization)", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("a.txt"), "v1")
			reg.observe(abs("b.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			// a.txt stays inside its publish until the deferred promise is released, so b.txt
			// has to finish on its own chain while a.txt is still mid-publish. A single global
			// FIFO would park b.txt behind a.txt, and this row would then report a write that
			// never started rather than passing on a count that two chains also produce.
			let releaseBlockedPublish: () => void = () => {}
			const blockedPublish = new Promise<void>((resolve) => {
				releaseBlockedPublish = resolve
			})
			let blockedPublishEntered = false
			let blockedPublishFinished = false
			mockedSafeWriteText.mockImplementation(async (target) => {
				if (target === abs("a.txt")) {
					blockedPublishEntered = true
					await blockedPublish
					blockedPublishFinished = true
				}
			})

			const blocked = guardedWrite(task, "a.txt", "a", "update")
			await drainPromiseQueues(25)
			// b.txt has to finish on its own chain. The drain is bounded on purpose: under one
			// global FIFO this write never starts, and the row says so instead of hanging until
			// the per-test timeout waiting for a write that was never run.
			const otherFinished = await Promise.race([
				guardedWrite(task, "b.txt", "b", "update").then(() => true),
				drainPromiseQueues(200).then(() => false),
			])

			try {
				// b.txt reached its version check and its publish and finished while a.txt was
				// still blocked inside its own publish: b.txt never waited on a.txt's chain.
				expect(otherFinished).toBe(true)
				expect(blockedPublishEntered).toBe(true)
				expect(blockedPublishFinished).toBe(false)
				expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("b.txt"), "b")
				expect(mockedComputeVersionToken).toHaveBeenCalledWith(abs("b.txt"))
				expect(reg.get(abs("b.txt"))?.version).toBe("v1")
			} finally {
				// Released in cleanup, so a failing assertion above cannot leave this row
				// holding an unsettled publish behind it.
				releaseBlockedPublish()
				await blocked
			}
			expect(blockedPublishFinished).toBe(true)
		})
	})

	describe("path resolution", () => {
		it("resolves a relative path against task.cwd", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("sub/dir.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "sub/dir.txt", "content", "update")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("sub/dir.txt"), "content")
		})

		it("normalizes an already-absolute input (trailing separator) to the observation key", async () => {
			const reg = new ObservationRegistry()
			const canonical = abs("sub/dir.txt")
			// ReadFileTool observes under path.resolve(task.cwd, relPath) — the
			// canonical spelling. A write addressed with a trailing separator used
			// to bypass the observation (isAbsolute passthrough) and fail
			// "File already exists" / "File not read yet" for a file that was read.
			reg.observe(canonical, "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, canonical + "/", "content", "update")

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenCalledWith(canonical, "content")
		})

		it("serializes two spellings of one file through a single chain key", async () => {
			const reg = new ObservationRegistry()
			const canonical = abs("shared2.txt")
			reg.observe(canonical, "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			// The first publish changes the on-disk state (new token).
			mockedSafeWriteText.mockImplementation(async () => {
				mockedComputeVersionToken.mockResolvedValue("v2")
			})

			// Plain spelling vs the trailing-separator spelling: with one chain
			// key they are strictly ordered. The first matches v1 and publishes;
			// its post-publish refresh records v2, so the second CASes against
			// v2 and publishes too (serialized same-task writes).
			const p1 = guardedWrite(task, canonical, "first", "update")
			const p2 = guardedWrite(task, canonical + "/", "second", "update")
			const [r1, r2] = await Promise.allSettled([p1, p2])

			expect(r1.status).toBe("fulfilled")
			expect(r2.status).toBe("fulfilled")
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, canonical, "first")
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, canonical, "second")
		})
	})

	describe("lock serialization with other writers", () => {
		it("holds the shared advisory lock across the version check and the publish", async () => {
			// The guard decision and the publish must be one operation under the same
			// advisory lock that safeWriteJson and task-history deletion use, otherwise
			// a lock-using writer can land between the check and the write.
			const order: string[] = []
			mockedWithFileLock.mockImplementation(async (filePath, operation) => {
				order.push("lock")
				const result = await operation(path.resolve(filePath))
				order.push("release")
				return result
			})
			mockedComputeVersionToken.mockImplementation(async () => {
				order.push("check")
				return "v1"
			})
			mockedSafeWriteText.mockImplementation(async () => {
				order.push("publish")
			})

			await replaceIfVersion(abs("a.txt"), "v1", "content", "a.txt")

			expect(order).toEqual(["lock", "check", "publish", "check", "release"])
			expect(mockedWithFileLock).toHaveBeenCalledWith(abs("a.txt"), expect.any(Function))
		})

		it("holds the same lock across the absence check and the publish for an unobserved create", async () => {
			const order: string[] = []
			mockedWithFileLock.mockImplementation(async (filePath, operation) => {
				order.push("lock")
				const result = await operation(path.resolve(filePath))
				order.push("release")
				return result
			})
			mockedFsAccess.mockImplementation(async () => {
				order.push("check")
				throw { code: "ENOENT" }
			})
			mockedSafeWriteText.mockImplementation(async () => {
				order.push("publish")
			})

			mockedComputeVersionToken.mockImplementation(async () => {
				order.push("token")
				return "v1"
			})

			await createIfAbsent(abs("new.txt"), "hello", "new.txt")

			expect(order).toEqual(["lock", "check", "publish", "token", "release"])
		})

		it("locks the resolved publish target instead of the link path", async () => {
			// proper-lockfile keys by the path it is given, so a symlink alias and its
			// referent would take two locks for one file. The guard must lock the key
			// every other writer to that file uses.
			const referent = abs("real/file.txt")
			mockedResolveLockKey.mockResolvedValue(referent)
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")

			await createIfAbsent(abs("link.txt"), "hello", "link.txt")

			expect(mockedResolveLockKey).toHaveBeenCalledWith(abs("link.txt"))
			expect(mockedWithFileLock).toHaveBeenCalledWith(referent, expect.any(Function))
		})

		it("refuses to publish when the lock key no longer names the bound target", async () => {
			// The lock is acquired on a key computed before the wait. A path repointed while
			// the call waited would otherwise publish to a target whose lock is not held, so a
			// direct writer to that target could race it past the absence check.
			mockedResolveLockKey
				.mockResolvedValueOnce(abs("old-target.json"))
				.mockResolvedValueOnce(abs("new-target.json"))
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")

			await expect(createIfAbsent(abs("link.txt"), "hello", "link.txt")).rejects.toBeInstanceOf(
				GuardRejectedError,
			)
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("reads the post-publish token inside the lock, before releasing it", async () => {
			// A peer lock-using writer can publish in the gap between the publish and
			// a post-publish stat made after the lock is released, and the task would
			// then record that peer's token as its own observation.
			const order: string[] = []
			mockedWithFileLock.mockImplementation(async (filePath, operation) => {
				order.push("lock")
				const result = await operation(path.resolve(filePath))
				order.push("release")
				return result
			})
			mockedComputeVersionToken.mockImplementation(async () => {
				order.push("check")
				return "v1"
			})
			mockedSafeWriteText.mockImplementation(async () => {
				order.push("publish")
				return undefined
			})

			const token = await replaceIfVersion(abs("a.txt"), "v1", "content", "a.txt")

			expect(order).toEqual(["lock", "check", "publish", "check", "release"])
			expect(token).toBe("v1")
		})
	})

	describe("resetChain", () => {
		it("detaches pending links so later writes start a fresh chain", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("x.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "x.txt", "a", "update")
			resetChain()
			await guardedWrite(task, "x.txt", "b", "update")

			expect(mockedSafeWriteText).toHaveBeenLastCalledWith(abs("x.txt"), "b")
		})
	})

	it("does not run a queued write once the owning task is cancelled", async () => {
		const task = createMockTask({ abort: true })
		mockedFsAccess.mockRejectedValue({ code: "ENOENT" })

		const rejection = guardedWrite(task, "new-file.txt", "hello", "create")
		await expect(rejection).rejects.toThrow(
			"Task was cancelled before this write ran -- the queued publish is not performed.",
		)
		// Cancellation is not a version or authorization verdict: nothing was written, so no
		// caller may reinterpret a later byte match as this write having succeeded.
		await expect(rejection).rejects.toMatchObject({ reason: "cancelled" })

		expect(mockedSafeWriteText).not.toHaveBeenCalled()
	})

	it("re-checks cancellation under the publish lock before writing", async () => {
		// The dequeue check passed; the abort landed while the lock was being taken,
		// so the guard must refuse before the publish rather than write for a task that
		// is already gone.
		const task = createMockTask()
		mockedWithFileLock.mockImplementation(function (filePath, operation) {
			task.abortState.abort = true
			return operation(path.resolve(filePath))
		})
		mockedFsAccess.mockRejectedValue({ code: "ENOENT" })

		await expect(guardedWrite(task, "new-file.txt", "hello", "create")).rejects.toThrow(
			"Task was cancelled before this write published -- nothing was written.",
		)

		expect(mockedSafeWriteText).not.toHaveBeenCalled()
	})

	it("re-checks cancellation after the awaited preflight, before publication starts", async () => {
		// The abort lands while the version token is being computed. The guard has to
		// refuse on the way to the publish, not write for a task that is already gone.
		mockedComputeVersionToken.mockImplementation(async () => {
			task.abortState.abort = true
			return "v1"
		})
		const reg = new ObservationRegistry()
		reg.observe(abs("a.txt"), "v1", true)
		const task = createMockTask({ observationRegistry: reg })

		await expect(guardedWrite(task, "a.txt", "content", "update")).rejects.toThrow(
			"Task was cancelled before this write published -- nothing was written.",
		)

		expect(mockedSafeWriteText).not.toHaveBeenCalled()
	})

	it("names the caller's path, not the resolved absolute path, in a model-facing rejection", async () => {
		// The guard key stays absolute, but the message and the error field go to the
		// model, so they must not carry a user-specific absolute path.
		mockedFsAccess.mockResolvedValue(undefined)
		const task = createMockTask()

		let error: GuardRejectedError | undefined
		await guardedWrite(task, "src/thing.ts", "hello", "create").catch((e: unknown) => {
			if (e instanceof GuardRejectedError) {
				error = e
				return
			}
			throw e
		})

		expect(error?.message).toBe(
			"File already exists at src/thing.ts and was not read before this write -- read the file first, then retry.",
		)
		expect(error?.path).toBe("src/thing.ts")
		expect(mockedSafeWriteText).not.toHaveBeenCalled()
	})
	it("names the caller's path on a stale-version rejection as well", async () => {
		// The stale branch is the most common rejection, so it has to follow the same rule
		// as the create, delete and cancellation branches.
		mockedFsAccess.mockResolvedValue(undefined)
		mockedComputeVersionToken.mockResolvedValue("v2")
		const reg = new ObservationRegistry()
		reg.observe(abs("src/thing.ts"), "v1", true)
		const task = createMockTask({ observationRegistry: reg })

		let staleError: GuardRejectedError | undefined
		await guardedWrite(task, "src/thing.ts", "hello", "update").catch((e: unknown) => {
			if (e instanceof GuardRejectedError) {
				staleError = e
				return
			}
			throw e
		})

		expect(staleError?.message).toBe(
			"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
		)
		expect(staleError?.path).toBe("src/thing.ts")
		expect(mockedSafeWriteText).not.toHaveBeenCalled()
	})

	describe("review-driven repairs at head e991674ed", () => {
		it("creates the directory that holds the lock before asking for the lock", async () => {
			// proper-lockfile builds its lock as "<key>.lock" with a non-recursive mkdir, so a
			// create into a directory that does not exist yet fails with ENOENT at lock
			// acquisition - before the writer below performs its own mkdir -p. The order of these
			// two calls is the whole claim: the directory has to exist before withFileLock is
			// asked for the lock, because a create promises to make the missing components.
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask()

			await guardedWrite(task, path.join("nested", "deep", "new.txt"), "hello", "create")

			expect(mockedFsMkdir.mock.calls.length).toBeGreaterThan(0)
			expect(mockedFsMkdir.mock.calls[0]?.[1]).toMatchObject({ recursive: true })
			expect(mockedFsMkdir.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
				mockedWithFileLock.mock.invocationCallOrder[0] ?? 0,
			)
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
		})

		it("refuses the replacement when the bound target no longer maps to the held lock", async () => {
			// The lock key is computed before the lock is acquired. A path repointed while this
			// call waited binds a target that some other writer locks, so the version comparison
			// could pass against the new target and this rename would publish over the other
			// writer's file while both sides believed they were serialized.
			const reg = new ObservationRegistry()
			reg.observe(abs("moved.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			// The re-check under the lock resolves the path onto a different referent, and
			// resolveLockKey is the identity double here, so the bound target maps to another key.
			mockedFsRealpath.mockImplementation(async (p) =>
				String(p) === abs("moved.txt") ? abs("other.txt") : String(p),
			)
			const task = createMockTask({ observationRegistry: reg })

			const rejection = guardedWrite(task, "moved.txt", "patched", "edit")
			await expect(rejection).rejects.toThrow("Path changed while this write waited for the lock")
			// The held lock belongs to a different file than the publish target: named as its own
			// verdict, matching the lock-key moved refusal the JSON publish path reports for the
			// same window.
			await expect(rejection).rejects.toMatchObject({ reason: "lock-key-moved" })
			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("keeps submission order when the first write verifies its target slowly", async () => {
			// Two writes to one path. Target verification is an await, so a write that verified
			// before reserving its place on the chain let the second - whose verification resolves
			// immediately - queue ahead of it and publish first. Reserving the position first is
			// what makes the chain mean submission order.
			const reg = new ObservationRegistry()
			reg.observe(abs("gate.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			let gateArmed = true
			mockedFsRealpath.mockImplementation(async (p) => {
				if (gateArmed && String(p) === abs("gate.txt")) {
					gateArmed = false
					await new Promise((resolveDelay) => setTimeout(resolveDelay, 30))
				}
				return String(p)
			})
			const order: string[] = []
			mockedSafeWriteText.mockImplementation(async (_target: string, content: unknown) => {
				order.push(String(content))
			})
			const task = createMockTask({ observationRegistry: reg })

			const first = guardedWrite(task, "gate.txt", "first", "update")
			const second = guardedWrite(task, "gate.txt", "second", "update")
			await Promise.all([first, second])

			expect(order).toEqual(["first", "second"])
		})
	})

	describe("canonicalizeForApproval (the approval binding)", () => {
		it("returns the resolved spelling of a target that exists", async () => {
			// A directory on the way is a link: the approval has to bind to where the bytes
			// will actually land, not to the name the model typed.
			mockedFsRealpath.mockImplementation(async (p) =>
				String(p) === abs(path.join("link", "file.txt")) ? abs(path.join("real-dir", "file.txt")) : String(p),
			)

			const canonical = await canonicalizeForApproval(abs(path.join("link", "file.txt")))

			expect(canonical).toBe(abs(path.join("real-dir", "file.txt")))
			// The resolution succeeded, so the dangling-link branch never ran.
			expect(mockedFsLstat).not.toHaveBeenCalled()
		})

		it("joins the components that do not exist yet onto the nearest ancestor that resolves", async () => {
			// A create publishes into a directory the publish itself will make, so the approval
			// binding must not refuse a tail merely for being absent.
			const missingTail = abs(path.join("gone", "deep", "file.txt"))
			mockedFsRealpath.mockImplementation(async (p) => {
				const asString = String(p)
				if (asString === missingTail || asString === abs(path.join("gone", "deep"))) {
					throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
				}
				if (asString === abs("gone")) {
					return abs("real-dir")
				}
				return asString
			})

			const canonical = await canonicalizeForApproval(missingTail)

			expect(canonical).toBe(path.join(abs("real-dir"), "deep", "file.txt"))
		})

		it("refuses a leaf that is a dangling link rather than a file the publish would create", async () => {
			mockedFsRealpath.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
			mockedFsLstat.mockImplementation(async (p) => {
				if (String(p) === abs("broken.txt")) {
					return { isSymbolicLink: () => true } as never
				}
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})

			await expect(canonicalizeForApproval(abs("broken.txt"), "broken.txt")).rejects.toThrow(
				"Path is a link that does not resolve",
			)
		})

		it("refuses a tail that runs through a dangling directory link", async () => {
			const missingTail = abs(path.join("gone", "deep", "file.txt"))
			mockedFsRealpath.mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
			mockedFsLstat.mockImplementation(async (p) => {
				if (String(p) === abs("gone")) {
					return { isSymbolicLink: () => true } as never
				}
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
			})

			await expect(canonicalizeForApproval(missingTail)).rejects.toThrow(
				"Path runs through a link that does not resolve",
			)
		})

		it("refuses when resolution fails for a reason other than a missing component", async () => {
			mockedFsRealpath.mockRejectedValue(Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }))

			await expect(canonicalizeForApproval(abs(path.join("not-a-dir.txt", "file.txt")))).rejects.toThrow(
				"Path could not be resolved",
			)
			// The refusal came out of the resolution itself, so no link was probed.
			expect(mockedFsLstat).not.toHaveBeenCalled()
		})

		it("carries the display path into the refusal so the caller can name the file the model asked for", async () => {
			mockedFsRealpath.mockRejectedValue(Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }))

			await expect(
				canonicalizeForApproval(abs(path.join("not-a-dir.txt", "file.txt")), "shown/to/model.txt"),
			).rejects.toMatchObject({ name: "GuardRejectedError", path: "shown/to/model.txt" })
		})
	})
})
