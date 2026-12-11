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

import { createIfAbsent, guardedWrite, replaceIfVersion, resetChain, GuardRejectedError } from "../guardedWrite"
import { PostCommitDurabilityError, safeWriteText } from "../../../services/file-safety/safeWriteText"
import { computeVersionToken } from "../../../utils/versionToken"
import { withFileLock } from "../../../utils/fileLock"
import { resolveLockKey } from "../../../services/file-safety/safeWriteText"
import { ObservationRegistry } from "../../task/observationRegistry"
import type { Task } from "../../task/Task"

// -- Mocks -------------------------------------------------------------------

vi.mock("fs/promises", () => ({
	access: vi.fn(),
	stat: vi.fn(),
	realpath: vi.fn(),
	lstat: vi.fn(),
}))

vi.mock("../../../utils/versionToken", () => ({
	computeVersionToken: vi.fn(),
}))

vi.mock("../../../services/file-safety/safeWriteText", async (importOriginal) => {
	// The durability branch is matched by name, so the class has to be the real one - a
	// local stand-in would let the rows below pass against a shape production does not
	// build. The publish primitive stays a stub.
	const actual = await importOriginal<typeof import("../../../services/file-safety/safeWriteText")>()
	return {
		safeWriteText: vi.fn(),
		// The real resolveLockKey names the file a lock covers: the referent when the path is a
		// link, the path itself otherwise (safeWriteText.ts:536). The double has to follow the
		// same realpath mapping a row installs, or an aliased write looks exactly like an alias
		// that moved, and it must not throw when the lookup refuses - the real function keeps
		// its own fallback for that, and rows that make realpath reject are testing reject.
		resolveLockKey: vi.fn(async (p: string) => {
			const fsDouble = await import("fs/promises")
			return String(await fsDouble.realpath(String(p)).catch(() => p))
		}),
		PostCommitDurabilityError: actual.PostCommitDurabilityError,
	}
})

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
function createMockTask(options: MockTaskOptions = {}): Task {
	const task = {
		cwd: options.cwd ?? WORKSPACE,
		abort: options.abort ?? false,
		observationRegistry: options.observationRegistry ?? new ObservationRegistry(),
	}
	return task as unknown as Task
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
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("new-file.txt"), "hello", {
				isCancelled: expect.any(Function),
			})
		})

		it("publishes caller-supplied bytes unchanged", async () => {
			// The extension host hands over bytes already encoded by VS Code's
			// codec; the guard must pass them to the publish primitive as they are.
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v1") // post-publish refresh
			const task = createMockTask()

			await guardedWrite(task, "bytes.txt", Buffer.from([0x00, 0x68]), "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("bytes.txt"), Buffer.from([0x00, 0x68]), {
				isCancelled: expect.any(Function),
			})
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

			await expect(guardedWrite(task, "existing.txt", "hello", "create")).rejects.toThrow(
				"File already exists at " +
					"existing.txt" +
					" and was not read before this write -- read the file first, then retry.",
			)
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

			await expect(guardedWrite(task, "vanished.txt", "next", "update")).rejects.toThrow(
				"File was deleted after it was read",
			)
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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("new-file.txt"), "hello", {
				isCancelled: expect.any(Function),
			})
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

			await expect(guardedWrite(task, "/elsewhere/outside.txt", "data", "create")).rejects.toThrow(
				"Path resolves outside the workspace",
			)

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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("/other-folder/in.txt"), "data", {
				isCancelled: expect.any(Function),
			})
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
			// Both spellings of the same target must land the same way: the rejection
			// names the link in the caller's own words and carries no host path, so an
			// absolute spelling must not smuggle the prefix back into the message.
			const rejectFor = async (spelling: string): Promise<string> => {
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
				let rejection: Error | undefined
				try {
					await guardedWrite(task, spelling, "data", "create")
				} catch (error: unknown) {
					rejection = error instanceof Error ? error : new Error(String(error))
				}
				expect(mockedSafeWriteText).not.toHaveBeenCalled()
				return rejection?.message ?? ""
			}
			const relative = await rejectFor("linkdir/nested/new.txt")
			// Named the way the caller named it, and none of the guard's ancestor.
			expect(relative).toContain("runs through a link (linkdir)")
			expect(relative).not.toContain(path.resolve(WORKSPACE))
			const absolute = await rejectFor(path.join(path.resolve(WORKSPACE), "linkdir", "nested", "new.txt"))
			// The same two directions for the host spelling: the link is still named,
			// the host prefix that spelling carried is still absent.
			expect(absolute).toContain("runs through a link (linkdir)")
			expect(absolute).not.toContain(path.resolve(WORKSPACE))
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
			const task = createMockTask()

			await guardedWrite(task, "nested/in.txt", "data", "create")

			// The publish goes to the canonical target the containment check
			// authorized, not to the alias the caller spelled.
			expect(mockedSafeWriteText).toHaveBeenCalledWith("/real/workspace/nested/in.txt", "data", {
				isCancelled: expect.any(Function),
			})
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
			const task = createMockTask()

			await guardedWrite(task, "link.txt", "data", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(referent, "data", { isCancelled: expect.any(Function) })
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
			const task = createMockTask()
			task.observationRegistry.observe(alias, "v1", true)

			await guardedWrite(task, "link.txt", "data", "update")

			// The FIRST token read is the version comparison (the post-publish
			// refresh also reads the bound target, so call order is the assertion).
			expect(mockedComputeVersionToken.mock.calls[0]).toEqual([referent])
			expect(mockedSafeWriteText).toHaveBeenCalledWith(referent, "data", { isCancelled: expect.any(Function) })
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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("/elsewhere/outside.txt"), "data", {
				isCancelled: expect.any(Function),
			})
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

			await expect(
				guardedWrite(task, "/elsewhere/outside.txt", "data", "create", undefined, {
					approvedOutsideWorkspace: true,
					approvedCanonicalTarget: "/real/approved/outside.txt",
				}),
			).rejects.toThrow("no longer resolves to the path that was approved")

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

			await expect(
				guardedWrite(task, "/elsewhere/outside.txt", "data", "create", undefined, {
					approvedOutsideWorkspace: true,
				}),
			).rejects.toThrow("was not captured before approval")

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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("/other-folder/in.txt"), "data", {
				isCancelled: expect.any(Function),
			})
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
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("gone.txt"), "back", {
				isCancelled: expect.any(Function),
			})
		})

		it("goes through the version guard when the file still exists", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("kept.txt"), "v1")
			mockedFsAccess.mockResolvedValue(undefined)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "kept.txt", "rewritten", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("kept.txt"), "rewritten", {
				isCancelled: expect.any(Function),
			})
		})

		it("fails with the stale remediation suffix when the version moved", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("kept.txt"), "v1")
			mockedFsAccess.mockResolvedValue(undefined)
			mockedComputeVersionToken.mockResolvedValue("v2")
			const task = createMockTask({ observationRegistry: reg })

			await expect(guardedWrite(task, "kept.txt", "rewritten", "create")).rejects.toThrow(
				"Stale version -- the file changed since you read it (expected v1, current v2); re-read the file, then retry.",
			)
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
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "new content", {
				isCancelled: expect.any(Function),
			})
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

			await expect(guardedWrite(task, "doc.txt", "new content", "update")).rejects.toThrow(
				"File was only partially read (line slice, range, truncated view, or indentation block) -- " +
					"a full-file replacement needs the complete content; re-read the whole file, then retry.",
			)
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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "new content", {
				isCancelled: expect.any(Function),
			})
		})

		it("leaves edit-kind publishes unaffected by a partial observation - the model saw the edited region", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1", false)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "patched", "edit")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "patched", {
				isCancelled: expect.any(Function),
			})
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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "created", {
				isCancelled: expect.any(Function),
			})
		})

		it("publishes a create-kind overwrite of an existing file when the observation is complete", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("doc.txt"), "v1")
			mockedFsAccess.mockResolvedValue(undefined) // target still on disk
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "doc.txt", "created", "create")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "created", {
				isCancelled: expect.any(Function),
			})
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
			expect(mockedSafeWriteText).toHaveBeenLastCalledWith(abs("doc.txt"), "second edit", {
				isCancelled: expect.any(Function),
			})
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

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("doc.txt"), "patched", {
				isCancelled: expect.any(Function),
			})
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
		it("publishes two same-task writes in submission order when the first verification resolves late", async () => {
			// Rows 4509011480 / 4508420830. The target check is asynchronous and it used to run
			// before the link was queued, so while the first write was still resolving its target the
			// second one - issued later, resolved sooner - took the slot on the chain and published
			// first. The reservation now happens before the check, so the order the model issued the
			// writes in is the order they publish in.
			const reg = new ObservationRegistry()
			reg.observe(abs("slow.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })
			let releaseFirstCheck: () => void = () => {}
			const firstCheckHeld = new Promise<void>((resolve) => {
				releaseFirstCheck = resolve
			})
			let targetChecks = 0
			mockedFsRealpath.mockImplementation(async (target) => {
				const key = String(target)
				if (key === abs("slow.txt") && targetChecks++ === 0) {
					// Hold only the first write's verification: the second one resolves immediately,
					// which is exactly the situation the ordering defect turned into an inversion.
					await firstCheckHeld
				}
				return key
			})
			const first = guardedWrite(task, "slow.txt", "first", "update")
			const second = guardedWrite(task, "slow.txt", "second", "update")
			releaseFirstCheck()
			const [r1, r2] = await Promise.allSettled([first, second])
			expect(r1.status).toBe("fulfilled")
			expect(r2.status).toBe("fulfilled")
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, abs("slow.txt"), "first", {
				isCancelled: expect.any(Function),
			})
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, abs("slow.txt"), "second", {
				isCancelled: expect.any(Function),
			})
		})

		it("lets the queued write publish only after the write ahead of it was refused", async () => {
			// Same defect, the other edge: the first write is refused by its own target check. That
			// refusal must not become a way of jumping the queue: with the slot reserved up front the
			// order below is fixed by the chain rather than by how the microtasks happen to settle.
			// (At the parent this interleaving did settle in the same order, by timing and not by
			const reg = new ObservationRegistry()
			// construction; the row pins the order so a scheduling change cannot invert it quietly.)
			reg.observe(abs("held.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })
			const events: string[] = []
			let releaseFirstCheck: () => void = () => {}
			const firstCheckHeld = new Promise<void>((resolve) => {
				releaseFirstCheck = resolve
			})
			let targetChecks = 0
			mockedFsRealpath.mockImplementation(async (target) => {
				const key = String(target)
				if (key === abs("held.txt") && targetChecks++ === 0) {
					await firstCheckHeld
					throw Object.assign(new Error("too many symbolic links encountered"), { code: "ELOOP" })
				}
				return key
			})
			mockedSafeWriteText.mockImplementation(async () => {
				events.push("published")
				mockedComputeVersionToken.mockResolvedValue("v2")
			})
			const first = guardedWrite(task, "held.txt", "first", "update")
			const refused = first.then(
				() => "fulfilled",
				() => events.push("refused"),
			)
			const second = guardedWrite(task, "held.txt", "second", "update")
			releaseFirstCheck()
			await Promise.all([refused, second])
			expect(events, "the refused write held its slot: refusal first, then the queued publish").toEqual([
				"refused",
				"published",
			])
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("held.txt"), "second", {
				isCancelled: expect.any(Function),
			})
		})

		it("two concurrent updates on one path - serialized, both publish against the refreshed observation", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("shared.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			// The first publish changes the on-disk state (new token), and the
			// guarded write refreshes the observation to it, so the second
			// write CASes against v2 and publishes too: same-task writes are
			// serialized last-write-wins in submission order, while a token that
			// moves outside the task's own publish still fails stale.
			mockedSafeWriteText.mockImplementation(async () => {
				mockedComputeVersionToken.mockResolvedValue("v2")
			})

			const p1 = guardedWrite(task, "shared.txt", "first", "update")
			const p2 = guardedWrite(task, "shared.txt", "second", "update")
			const [r1, r2] = await Promise.allSettled([p1, p2])

			expect(r1.status).toBe("fulfilled")
			expect(r2.status).toBe("fulfilled")
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, abs("shared.txt"), "first", {
				isCancelled: expect.any(Function),
			})
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, abs("shared.txt"), "second", {
				isCancelled: expect.any(Function),
			})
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
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, abs("absent.txt"), "first", {
				isCancelled: expect.any(Function),
			})
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, abs("absent.txt"), "second", {
				isCancelled: expect.any(Function),
			})
		})

		it("the second publication does not start while the first is still running", async () => {
			// Row 4507855167. Call order and non-overlap are different claims: NthCalledWith says which
			// publish ran first, and a second publish that began while the first was still inside the publish
			// primitive satisfies it. The first publish is held open on a promise this row controls, the
			// invocation list is read while that hold is open, and only then is the hold released.
			const reg = new ObservationRegistry()
			reg.observe(abs("overlap.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			const started: string[] = []
			let releaseFirst: () => void = () => {}
			const firstHold = new Promise<void>((resolve) => {
				releaseFirst = resolve
			})
			mockedSafeWriteText
				.mockImplementationOnce(async () => {
					started.push("first")
					await firstHold
				})
				.mockImplementationOnce(async () => {
					started.push("second")
				})

			const p1 = guardedWrite(task, "overlap.txt", "first", "update")
			const p2 = guardedWrite(task, "overlap.txt", "second", "update")

			// One macrotask tick is enough for every microtask-only step ahead of a publish to run for both
			// writes, so a second link that was not waiting on the first would already have published here.
			await new Promise((resolve) => {
				setTimeout(resolve, 0)
			})
			expect(started).toEqual(["first"])

			releaseFirst()
			const [r1, r2] = await Promise.allSettled([p1, p2])
			expect(r1.status).toBe("fulfilled")
			expect(r2.status).toBe("fulfilled")
			expect(started).toEqual(["first", "second"])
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
			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("settle.txt"), "second", {
				isCancelled: expect.any(Function),
			})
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

			const p1 = guardedWrite(task, "a.txt", "a", "update")
			const p2 = guardedWrite(task, "b.txt", "b", "update")
			await Promise.all([p1, p2])

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
		})
		it("lets a write on another path publish while the first path's publish is blocked", async () => {
			// The row is about progress during the blocked window, which a settled call
			// count cannot show: with one chain shared by every path the second write would
			// queue behind the first and this assertion would never see a publish at all.
			const reg = new ObservationRegistry()
			reg.observe(abs("gate-a.txt"), "v1")
			reg.observe(abs("gate-b.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			let releaseGateA: () => void = () => {}
			const gateA = new Promise<void>((resolve) => {
				releaseGateA = resolve
			})
			const publishOrder: string[] = []
			mockedSafeWriteText.mockImplementation(async (target: string) => {
				if (target === abs("gate-a.txt")) {
					await gateA
				}
				publishOrder.push(target)
			})

			const writeA = guardedWrite(task, "gate-a.txt", "a", "update")
			const writeB = guardedWrite(task, "gate-b.txt", "b", "update")

			// Settle until b has published; a is still inside its own publish here.
			for (let tick = 0; tick < 200 && publishOrder.length === 0; tick++) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
			expect(publishOrder).toEqual([abs("gate-b.txt")])

			releaseGateA()
			await Promise.all([writeA, writeB])

			expect(publishOrder).toEqual([abs("gate-b.txt"), abs("gate-a.txt")])
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
		})
	})

	describe("path resolution", () => {
		it("resolves a relative path against task.cwd", async () => {
			const reg = new ObservationRegistry()
			reg.observe(abs("sub/dir.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			await guardedWrite(task, "sub/dir.txt", "content", "update")

			expect(mockedSafeWriteText).toHaveBeenCalledWith(abs("sub/dir.txt"), "content", {
				isCancelled: expect.any(Function),
			})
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
			expect(mockedSafeWriteText).toHaveBeenCalledWith(canonical, "content", {
				isCancelled: expect.any(Function),
			})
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
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(1, canonical, "first", {
				isCancelled: expect.any(Function),
			})
			expect(mockedSafeWriteText).toHaveBeenNthCalledWith(2, canonical, "second", {
				isCancelled: expect.any(Function),
			})
		})
	})

	describe("lock identity of the publish target", () => {
		it("refuses to publish a target whose lock identity moved while the create waited", async () => {
			// Row 4508417303. The key is named from the caller's spelling before the lock is
			// acquired. A workspace alias moves from A to B while this write waits for A's
			// lock, so the target the re-check authorizes is now behind B's lock: the
			// absence check passes for a file this lock does not cover, and a writer holding
			// B's key can overwrite what is published here. Refuse rather than publish under
			// the wrong lock.
			let referent = "a"
			mockedResolveLockKey.mockImplementation(async (target) =>
				referent === "a" ? "/lock/" + String(target) : "/lock/moved",
			)
			mockedWithFileLock.mockImplementation(async (filePath, operation) => {
				// The alias moves while this acquisition is being waited for.
				referent = "b"
				return operation(path.resolve(filePath))
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v2")
			// The re-check under the lock resolves through the moved alias, so the target it
			// authorizes - and the one published - is now B.
			const authorized = async (): Promise<string> => "/real/b.txt"

			await expect(
				createIfAbsent(abs("alias.txt"), "content", "alias.txt", undefined, authorized),
			).rejects.toThrow("Lock identity changed while this write waited")

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("refuses to publish a target whose lock identity moved while the update waited", async () => {
			// The same drift, the compare-and-swap shape: the version was read from A, the
			// alias moved to B while this write waited for A's lock, and the re-check now
			// authorizes B. The version check would pass against a file this lock does not
			// cover, so the publish would land on B with the holder of B's key unopposed.
			let referent = "a"
			mockedResolveLockKey.mockImplementation(async (target) =>
				referent === "a" ? "/lock/" + String(target) : "/lock/moved",
			)
			mockedWithFileLock.mockImplementation(async (filePath, operation) => {
				referent = "b"
				return operation(path.resolve(filePath))
			})
			mockedComputeVersionToken.mockResolvedValue("v1")
			const authorized = async (): Promise<string> => "/real/b.txt"

			await expect(
				replaceIfVersion(abs("alias.txt"), "v1", "content", "alias.txt", undefined, authorized),
			).rejects.toThrow("Lock identity changed while this write waited")

			expect(mockedSafeWriteText).not.toHaveBeenCalled()
		})

		it("publishes when the alias and its referent resolve to the same lock key", async () => {
			// The comparison is about lock identity, not about spelling: an alias and the
			// file it points at are one lock - that is what the key function is for - so a
			// target that differs from the caller's spelling must still publish. Without this
			// row, a check written against the spelling instead of the held key would pass
			// every test above while rejecting every aliased write.
			const sharedKey = "/lock/shared"
			mockedResolveLockKey.mockImplementation(async (target) => {
				const key = String(target)
				return key === "/real/b.txt" || key === abs("alias.txt") ? sharedKey : "/lock/other"
			})
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			mockedComputeVersionToken.mockResolvedValue("v2")
			const authorized = async (): Promise<string> => "/real/b.txt"

			await createIfAbsent(abs("alias.txt"), "content", "alias.txt", undefined, authorized)

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			// isCancelled was not passed to the primitive, so the publish call has two arguments.
			expect(mockedSafeWriteText).toHaveBeenCalledWith("/real/b.txt", "content")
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

			expect(mockedSafeWriteText).toHaveBeenLastCalledWith(abs("x.txt"), "b", {
				isCancelled: expect.any(Function),
			})
		})
		it("detaches a link that is still publishing so the next write starts immediately", async () => {
			// The settled result of the row above cannot tell a detached chain from an
			// emptied one, because nothing was in flight there. Here the first publish is
			// still awaiting its gate when resetChain runs: if resetChain left the pending
			// link as the path's tail, the second write would queue behind a publish that
			// cannot finish until the second one is already waited on - the wedge the hook
			// exists to undo.
			const reg = new ObservationRegistry()
			reg.observe(abs("chain.txt"), "v1")
			mockedComputeVersionToken.mockResolvedValue("v1")
			const task = createMockTask({ observationRegistry: reg })

			let releaseGate: () => void = () => {}
			const gate = new Promise<void>((resolve) => {
				releaseGate = resolve
			})
			const entered: string[] = []
			mockedSafeWriteText.mockImplementation(async (_target: string, content: string | Uint8Array) => {
				entered.push(String(content))
				if (content === "a") {
					await gate
				}
			})

			const firstWrite = guardedWrite(task, "chain.txt", "a", "update")
			for (let tick = 0; tick < 200 && entered.length === 0; tick++) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
			// The first publish is in flight and unfinished.
			expect(entered).toEqual(["a"])

			resetChain()
			const secondWrite = guardedWrite(task, "chain.txt", "b", "update")
			for (let tick = 0; tick < 200 && entered.length < 2; tick++) {
				await new Promise((resolve) => setTimeout(resolve, 5))
			}
			expect(entered).toEqual(["a", "b"])

			releaseGate()
			await Promise.all([firstWrite, secondWrite])
			expect(entered).toEqual(["a", "b"])
			expect(mockedSafeWriteText).toHaveBeenLastCalledWith(abs("chain.txt"), "b", {
				isCancelled: expect.any(Function),
			})
		})
	})

	it("does not run a queued write once the owning task is cancelled", async () => {
		const task = createMockTask({ abort: true })
		mockedFsAccess.mockRejectedValue({ code: "ENOENT" })

		await expect(guardedWrite(task, "new-file.txt", "hello", "create")).rejects.toThrow(
			"Task was cancelled before this write ran -- the queued publish is not performed.",
		)

		expect(mockedSafeWriteText).not.toHaveBeenCalled()
	})

	it("re-checks cancellation under the publish lock before writing", async () => {
		// The dequeue check passed; the abort landed while the lock was being taken,
		// so the guard must refuse before the publish rather than write for a task that
		// is already gone.
		const task = createMockTask()
		mockedWithFileLock.mockImplementation(function (filePath, operation) {
			;(task as { abort: boolean }).abort = true // Task.abort is a getter; the double holds a plain field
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
			;(task as { abort: boolean }).abort = true // Task.abort is a getter; the double holds a plain field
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

	describe("post-commit durability failure", () => {
		// Row 4507764645 / 4507851715: the rename is the point of no return for the
		// observation as well as for the content. A write whose commit landed but whose
		// parent-directory fsync did not has to leave the caller authorized against the bytes
		// that are actually on disk, while the durability failure is still reported.
		const durabilityError = (target: string, committedVersion?: string): PostCommitDurabilityError =>
			new PostCommitDurabilityError(target, new Error("EBADF: bad file descriptor"), null, committedVersion)

		it("keeps the observation on the committed version and still reports the failure", async () => {
			const target = abs("durability.txt")
			const task = createMockTask()
			task.observationRegistry.observe(target, "v1", true)
			mockedComputeVersionToken.mockResolvedValue("v1") // the version check passes
			const failure = durabilityError(target, "v2")
			mockedSafeWriteText.mockRejectedValueOnce(failure)

			await expect(guardedWrite(task, "durability.txt", "new", "update")).rejects.toBe(failure)

			// The content on disk is v2's bytes; recording v1 would refuse the next edit of a
			// file this very write changed, and recording nothing would withdraw authority the
			// tool earned by writing the content itself.
			expect(task.observationRegistry.get(target)?.version).toBe("v2")
			// The other direction of the same state: this publish replaced a complete file the
			// model had read, so a caveat about durability must not report the write as
			// half-applied - a consumer has to tell 'landed, not durable' from 'half-applied'.
			expect(task.observationRegistry.get(target)?.complete).toBe(true)
			expect(failure.message).toContain("committed, not durable")
			expect(failure.committedVersion).toBe("v2")
		})

		it("accepts a later write that matches the committed version", async () => {
			const target = abs("second-write.txt")
			const task = createMockTask()
			task.observationRegistry.observe(target, "v1", true)
			mockedComputeVersionToken.mockResolvedValue("v1")
			mockedSafeWriteText.mockRejectedValueOnce(durabilityError(target, "v2"))

			const first = await guardedWrite(task, "second-write.txt", "first", "update").catch(
				(error: unknown) => error,
			)
			expect(first).toBeInstanceOf(PostCommitDurabilityError)

			// The second write compares against the recorded version, which the refresh moved
			// to the committed token: it runs, and its own publish is not refused as stale.
			mockedComputeVersionToken.mockResolvedValue("v2")
			mockedSafeWriteText.mockResolvedValue(undefined)
			await guardedWrite(task, "second-write.txt", "second", "update")

			expect(mockedSafeWriteText).toHaveBeenCalledTimes(2)
			expect(task.observationRegistry.get(target)?.version).toBe("v2")
		})

		it("leaves the observation at the read version when nothing was committed", async () => {
			const target = abs("pre-commit.txt")
			const task = createMockTask()
			task.observationRegistry.observe(target, "v1", true)
			mockedComputeVersionToken.mockResolvedValue("v1")
			const enospc = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
			mockedSafeWriteText.mockRejectedValueOnce(enospc)

			await expect(guardedWrite(task, "pre-commit.txt", "new", "update")).rejects.toBe(enospc)

			// The other half of the rule: only a commit re-records. A failure before the rename
			// leaves the read's version as the only true one.
			expect(task.observationRegistry.get(target)?.version).toBe("v1")
		})

		// The producer half of row 4508420851 withholds the token; this half pins what the guard does
		// with its absence: the read's version stays the only authority, so the file that took the
		// pathname has to be read again before anything may be published over it.
		it("refuses a later write when the committed version was not verified", async () => {
			const target = abs("unverified-commit.txt")
			const task = createMockTask()
			task.observationRegistry.observe(target, "v1", true)
			mockedComputeVersionToken.mockResolvedValue("v1") // the version the write is authorized against
			// The commit landed, but the path answered to a file safeWriteText could not show was its
			// own, so it reports no version at all.
			mockedSafeWriteText.mockRejectedValueOnce(durabilityError(target))

			const first = await guardedWrite(task, "unverified-commit.txt", "first", "update").catch(
				(error: unknown) => error,
			)
			expect(first).toBeInstanceOf(PostCommitDurabilityError)
			expect(task.observationRegistry.get(target)?.version).toBe("v1")

			// A later write built on that read runs against the replacement's version and is refused.
			mockedComputeVersionToken.mockResolvedValue("v2")
			mockedSafeWriteText.mockResolvedValue(undefined)
			let second: unknown
			try {
				await guardedWrite(task, "unverified-commit.txt", "second", "update")
			} catch (error: unknown) {
				second = error
			}
			expect(second).toBeInstanceOf(GuardRejectedError)
			expect(String((second as GuardRejectedError).message)).toContain("Stale version")
			// The refusal happens before the writer runs: only a fresh read authorizes the path again.
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
		})

		it("keeps a partial observation partial when the publish is remembered", async () => {
			const target = abs("partial-durability.txt")
			const task = createMockTask()
			task.observationRegistry.observe(target, "v1", false)
			mockedComputeVersionToken.mockResolvedValue("v1")
			mockedSafeWriteText.mockRejectedValueOnce(durabilityError(target, "v2"))

			await expect(guardedWrite(task, "partial-durability.txt", "new", "edit")).rejects.toBeInstanceOf(
				PostCommitDurabilityError,
			)

			// The branch that sets this never ran on the durability path: an edit authorized by
			// a slice must not become authority for a full-file replacement of content the model
			// never read.
			expect(task.observationRegistry.get(target)?.complete).toBe(false)
			expect(task.observationRegistry.get(target)?.version).toBe("v2")
		})
	})
	// The guard layers already refused cancellations before ever calling the
	// writer; these rows pin that the check itself reaches the publisher, where
	// the commit boundary can still honor it (see the safeWriteText rows pinned at
	// the rename). The writer double records the full options object, so the
	// forwarded closure is named by identity, not merely some function.
	describe("cancellation forwarded to the publisher", () => {
		it("hands the check to safeWriteText on the create path", async () => {
			const isCancelled = (): boolean => false
			mockedFsAccess.mockRejectedValue({ code: "ENOENT" })
			// The post-publish token read goes through the version helper; the double
			// provides a fixed token so the publish step has something to record.
			mockedComputeVersionToken.mockResolvedValue("v1")
			await createIfAbsent(abs("fwd-create.txt"), "body", "fwd-create.txt", isCancelled)
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText.mock.calls[0]?.[2]).toEqual({ isCancelled })
		})

		it("hands the check to safeWriteText on the version-match path", async () => {
			const isCancelled = (): boolean => false
			mockedFsAccess.mockResolvedValue(undefined)
			mockedComputeVersionToken.mockResolvedValue("v7")
			await replaceIfVersion(abs("fwd-replace.txt"), "v7", "body", "fwd-replace.txt", isCancelled)
			expect(mockedSafeWriteText).toHaveBeenCalledTimes(1)
			expect(mockedSafeWriteText.mock.calls[0]?.[2]).toEqual({ isCancelled })
		})
	})
})
