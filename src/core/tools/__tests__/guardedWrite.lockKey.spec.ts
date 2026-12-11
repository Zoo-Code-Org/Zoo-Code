/**
 * Lock-identity rows for the guard primitives, run against the REAL resolveLockKey
 * from services/file-safety/safeWriteText. Only fs, the publish primitive and the
 * advisory lock are doubled, so the two keys the guard compares are the keys
 * production builds. A consumer spec that stands in its own resolveLockKey can pass
 * a row the helper would answer differently, so the pairing stays here.
 */

import * as fs from "fs/promises"

import { beforeEach, describe, expect, it, vi } from "vitest"

import { guardedWrite, GuardRejectedError, resetChain } from "../guardedWrite"
import { safeWriteText } from "../../../services/file-safety/safeWriteText"
import { computeVersionToken } from "../../../utils/versionToken"
import { withFileLock } from "../../../utils/fileLock"
import { ObservationRegistry } from "../../task/observationRegistry"
import type { Task } from "../../task/Task"

vi.mock("fs/promises", () => ({
	access: vi.fn(),
	lstat: vi.fn(),
	readlink: vi.fn(),
	realpath: vi.fn(),
	stat: vi.fn(),
}))

vi.mock("../../../utils/versionToken", () => ({
	computeVersionToken: vi.fn(),
}))

// Only the publish is stubbed. resolveLockKey, resolvePublishTarget and canonicalDirKey
// stay real: these rows are about the key those three build together.
vi.mock("../../../services/file-safety/safeWriteText", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../services/file-safety/safeWriteText")>()
	return {
		...actual,
		safeWriteText: vi.fn(async () => {}),
	}
})

vi.mock("../../../utils/fileLock", () => ({
	withFileLock: vi.fn(),
}))

// POSIX doubles for path: the fixture names below are POSIX, so the rows answer the
// same way on the CI runner and on a Windows checkout.
vi.mock("path", () => ({
	basename: vi.fn((target: string) => String(target).split("/").pop()),
	dirname: vi.fn((target: string) => String(target).split("/").slice(0, -1).join("/") || "/"),
	isAbsolute: vi.fn((target: string) => String(target).startsWith("/")),
	join: vi.fn((...parts: string[]) => parts.join("/")),
	relative: vi.fn((from: string, to: string) => {
		const f = from.split("/").filter(Boolean)
		const t = to.split("/").filter(Boolean)
		let i = 0
		while (i < f.length && i < t.length && f[i] === t[i]) {
			i++
		}
		return [...Array.from({ length: f.length - i }, () => ".."), ...t.slice(i)].join("/")
	}),
	resolve: vi.fn((from: string, rel?: string) => (rel === undefined ? from : from + "/" + rel)),
	sep: "/",
}))

const mockedSafeWriteText = vi.mocked(safeWriteText)
const mockedComputeVersionToken = vi.mocked(computeVersionToken)
const mockedWithFileLock = vi.mocked(withFileLock)
const mockedAccess = vi.mocked(fs.access)
const mockedLstat = vi.mocked(fs.lstat)
const mockedRealpath = vi.mocked(fs.realpath)

// The workspace root the host lists, and the directory it is a link to.
const LISTED_ROOT = "/mock/cwd"
const REAL_ROOT = "/real/cwd"
const LISTED_TARGET = "/mock/cwd/test.ts"
const REAL_TARGET = "/real/cwd/test.ts"

/** The referent of each link in the fixture, mutable so a row can repoint one. */
const referents = new Map<string, string>()

function notThere(): Error {
	return Object.assign(new Error("ENOENT"), { code: "ENOENT" })
}

/**
 * The workspace root is a link; the target is not there under either spelling.
 * Every other name resolves to itself, which is what an already-canonical path
 * looks like to the helpers.
 */
function installLinkedRoot(): void {
	referents.clear()
	referents.set(LISTED_ROOT, REAL_ROOT)
	mockedRealpath.mockImplementation(async (target) => {
		const name = String(target)
		const referent = referents.get(name)
		if (referent !== undefined) {
			return referent
		}
		if (name === LISTED_TARGET || name === REAL_TARGET) {
			throw notThere()
		}
		return name
	})
}

/**
 * guardedWrite reads task.cwd, task.abort and task.observationRegistry. The real
 * Task needs the whole provider machine, so the documented structural double stands
 * in for the class.
 */
function mockTask(cwd: string): Task {
	const task = {
		abort: false,
		cwd,
		observationRegistry: new ObservationRegistry(),
	}
	// Structural double: the three fields above are all the guard reads.
	return task as unknown as Task
}

describe("guardedWrite lock identity through the real resolveLockKey", () => {
	beforeEach(() => {
		vi.resetAllMocks()
		mockedWithFileLock.mockImplementation((filePath, operation) => operation(filePath))
		// Nothing along the walked path is a link, and the target is absent: the create
		// branch of the guard is what these rows run.
		mockedLstat.mockRejectedValue(notThere())
		mockedAccess.mockRejectedValue(notThere())
		// The guard re-reads the token after the publish; the token itself is not what these
		// rows are about.
		mockedComputeVersionToken.mockResolvedValue("v1")
		resetChain()
	})

	it("publishes a create whose file is not there yet under a linked workspace root", async () => {
		// The guard authorizes the name through the nearest existing ancestor, so the
		// ancestor prefix a not-yet-created file inherits from a linked root is not
		// drift: the key named before the lock and the key compared under it come from
		// the same lookup of an authorized target.
		installLinkedRoot()
		const task = mockTask(LISTED_ROOT)

		await guardedWrite(task, "test.ts", "hello", "create")

		expect(mockedSafeWriteText, "the create published").toHaveBeenCalledTimes(1)
		expect(
			String(mockedSafeWriteText.mock.calls[0]?.[0]),
			"the publish ran on the target the guard authorized",
		).toBe(REAL_TARGET)
		expect(mockedWithFileLock, "one lock, named from the authorized target").toHaveBeenCalledTimes(1)
		expect(String(mockedWithFileLock.mock.calls[0]?.[0])).toBe(REAL_TARGET)
	})

	it("refuses the create when the root link is repointed while the write waits on the lock", async () => {
		// The reviewer ask in the same fixture: the drift is the referent moving AFTER
		// the target was authorized, so the re-check under the lock names a different key
		// and nothing is published behind the wrong lock.
		installLinkedRoot()
		mockedWithFileLock.mockImplementation((filePath, operation) => {
			// Inside the lock: the root is repointed before the body resolves the name again.
			referents.set(LISTED_ROOT, "/elsewhere/cwd")
			return operation(filePath)
		})
		const task = mockTask(LISTED_ROOT)

		await expect(guardedWrite(task, "test.ts", "hello", "create")).rejects.toBeInstanceOf(GuardRejectedError)

		expect(mockedSafeWriteText, "a drifted target must not publish behind this lock").not.toHaveBeenCalled()
	})
})
