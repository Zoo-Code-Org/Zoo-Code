import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "path"
import * as lockfile from "proper-lockfile"
import { acquireResolvedFileLock, withFileLock } from "../fileLock"

vi.mock("proper-lockfile", () => ({ lock: vi.fn() }))

it("queues same-process writes to one file without blocking other files", async () => {
	const held = new Set<string>()
	vi.mocked(lockfile.lock).mockImplementation(async (filePath) => {
		const file = path.resolve(filePath)
		if (held.has(file)) throw new Error("Lock file is already being held")
		held.add(file)
		return async () => {
			held.delete(file)
		}
	})

	const firstPath = path.resolve("first-ui-messages.json")
	const secondPath = path.resolve("second-ui-messages.json")
	const releaseFirst = await acquireResolvedFileLock(firstPath)
	const second = acquireResolvedFileLock(firstPath)
	await Promise.resolve()
	await Promise.resolve()
	expect(lockfile.lock).toHaveBeenCalledOnce()
	// Upstream startup recovery must defer immediately instead of parking on
	// our same-process writer queue while holding the task-store mutex.
	await expect(acquireResolvedFileLock(firstPath, { immediate: true })).rejects.toMatchObject({ code: "ELOCKED" })
	expect(lockfile.lock).toHaveBeenCalledOnce()

	const releaseOther = await acquireResolvedFileLock(secondPath)
	expect(lockfile.lock).toHaveBeenCalledTimes(2)
	await releaseOther()
	await releaseFirst()
	const releaseSecond = await second
	expect(lockfile.lock).toHaveBeenCalledTimes(3)
	const third = acquireResolvedFileLock(firstPath)
	const observed = third.then(
		(release) => ({ release, error: undefined }),
		(error: unknown) => ({ release: undefined, error }),
	)
	await Promise.resolve()
	await Promise.resolve()
	const acquisitionCount = vi.mocked(lockfile.lock).mock.calls.length
	await releaseSecond()
	const { release: releaseAfter, error } = await observed
	expect(acquisitionCount).toBe(3)
	expect(error).toBeUndefined()
	await releaseAfter?.()
	expect(held.size).toBe(0)
})

it.each([false, true])("uses the selected retry budget for the advisory lock (immediate=%s)", async (immediate) => {
	const lock = vi.mocked(lockfile.lock)
	const file = path.resolve("retry-budget.json")
	lock.mockClear().mockResolvedValueOnce(async () => {})
	const release = await acquireResolvedFileLock(file, { immediate })
	try {
		expect(lock).toHaveBeenCalledExactlyOnceWith(
			file,
			expect.objectContaining({
				retries: immediate ? 0 : expect.objectContaining({ retries: 30 }),
			}),
		)
	} finally {
		await release()
	}
})

it("releases the same-path queue after a queued acquisition rejects", async () => {
	const failure = new Error("lock unavailable")
	const file = path.resolve("queued-lock-error.json")
	const lock = vi.mocked(lockfile.lock)
	const first = vi.fn().mockResolvedValue(undefined)
	const last = vi.fn().mockResolvedValue(undefined)
	lock.mockResolvedValueOnce(first).mockRejectedValueOnce(failure).mockResolvedValueOnce(last)
	const release = await acquireResolvedFileLock(file)
	const rejected = expect(acquireResolvedFileLock(file)).rejects.toBe(failure)
	const waiting = acquireResolvedFileLock(file)
	await release()
	await rejected
	await (
		await waiting
	)()
	expect(first).toHaveBeenCalledOnce()
	expect(last).toHaveBeenCalledOnce()
})

it("releases the same-path queue when the advisory release rejects", async () => {
	const failure = new Error("release unavailable")
	const file = path.resolve("release-lock-error.json")
	const lock = vi.mocked(lockfile.lock)
	const last = vi.fn().mockResolvedValue(undefined)
	let rejectRelease!: (error: Error) => void
	const advisoryRelease = new Promise<void>((_resolve, reject) => {
		rejectRelease = reject
	})
	const releaseFirst = vi.fn().mockReturnValue(advisoryRelease)
	lock.mockClear().mockResolvedValueOnce(releaseFirst).mockResolvedValueOnce(last)
	const release = await acquireResolvedFileLock(file)
	const waiting = acquireResolvedFileLock(file)
	const releasing = expect(release()).rejects.toBe(failure)
	try {
		await vi.waitFor(() => expect(releaseFirst).toHaveBeenCalledOnce())
		await Promise.resolve()
		expect(lock).toHaveBeenCalledOnce()
	} finally {
		rejectRelease(failure)
		await releasing
		await (
			await waiting
		)()
	}
	expect(last).toHaveBeenCalledOnce()
})

it("defers an immediate request through a directory alias without a second advisory acquisition", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "same-host-lock-alias-"))
	const physical = path.join(root, "physical")
	const alias = path.join(root, "alias")
	const lock = vi.mocked(lockfile.lock)
	lock.mockClear().mockResolvedValue(async () => {})
	try {
		await fs.mkdir(physical)
		await fs.symlink(physical, alias, process.platform === "win32" ? "junction" : "dir")
		await withFileLock(path.join(physical, "history.json"), async () => {
			const operation = vi.fn(async () => {})
			await expect(
				withFileLock(path.join(alias, "history.json"), operation, { immediate: true }),
			).rejects.toMatchObject({ code: "ELOCKED" })
			expect(operation).not.toHaveBeenCalled()
			expect(lock).toHaveBeenCalledOnce()
		})
		await withFileLock(path.join(alias, "history.json"), async () => {})
		expect(lock).toHaveBeenCalledTimes(2)
		expect(lock.mock.calls[0][0]).toBe(lock.mock.calls[1][0])
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
