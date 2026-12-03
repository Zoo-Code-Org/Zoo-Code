import * as fsSyncActual from "fs"
import { Writable } from "stream"
import * as path from "path"
import * as os from "os"

import { ConfinedPathEscapeError, type PublishedIdentity, safeWriteJson, undoEscapedPublish } from "../safeWriteJson"

// Capture actual implementations before the vi.mock factory runs,
// so they are never wrapped by vi.fn() — avoids infinite recursion when
// test mockImplementation callbacks delegate to the real implementation.
const fsPromisesActuals = vi.hoisted(() => ({
	rename: undefined as (typeof import("fs/promises"))["rename"] | undefined,
	unlink: undefined as (typeof import("fs/promises"))["unlink"] | undefined,
	writeFile: undefined as (typeof import("fs/promises"))["writeFile"] | undefined,
	// Rows that arm a failure on one path hand every other lookup back to the real filesystem,
	// so the two methods they stand in for are held too.
	stat: undefined as (typeof import("fs/promises"))["stat"] | undefined,
	chmod: undefined as (typeof import("fs/promises"))["chmod"] | undefined,
	// The alias-flip rows script fs.realpath, so they hand the unscripted looks back to the real filesystem through the same holder.
	realpath: undefined as (typeof import("fs/promises"))["realpath"] | undefined,
}))

vi.mock("fs/promises", async () => {
	const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
	fsPromisesActuals.rename = actual.rename
	fsPromisesActuals.unlink = actual.unlink
	fsPromisesActuals.writeFile = actual.writeFile
	fsPromisesActuals.stat = actual.stat
	fsPromisesActuals.chmod = actual.chmod
	fsPromisesActuals.realpath = actual.realpath
	// Start with all actual implementations.
	const mockedFs = {
		...actual,
		writeFile: vi.fn(actual.writeFile),
		readFile: vi.fn(actual.readFile),
		rename: vi.fn(actual.rename),
		unlink: vi.fn(actual.unlink),
		access: vi.fn(actual.access),
		stat: vi.fn(actual.stat),
		chmod: vi.fn(actual.chmod),
		open: vi.fn(actual.open),
		mkdtemp: vi.fn(actual.mkdtemp),
		rm: vi.fn(actual.rm),
		readdir: vi.fn(actual.readdir),
		mkdir: vi.fn(actual.mkdir),
		realpath: vi.fn(actual.realpath),
	}
	// fs.lstat is available via { ...actual }

	return mockedFs
})

// Mock the 'fs' module for fsSync.createWriteStream
vi.mock("fs", async () => {
	const actualFs = await vi.importActual<typeof import("fs")>("fs")
	return {
		...actualFs, // Spread actual implementations
		createWriteStream: vi.fn(actualFs.createWriteStream), // Default to actual, but mockable
	}
})

import * as fs from "fs/promises" // This will now be the mocked version

function makeErrorWriteStream(message: string): fsSyncActual.WriteStream {
	const stream = Object.assign(
		new Writable({
			write(_chunk, _encoding, callback) {
				callback(new Error(message))
			},
		}),
		{ close: () => {}, bytesWritten: 0, path: "", pending: false },
	)

	// The double provides the Writable behavior and WriteStream properties consumed by the serializer.
	return stream as unknown as fsSyncActual.WriteStream
}

describe("safeWriteJson", () => {
	let originalConsoleError: typeof console.error

	beforeAll(() => {
		// Store original console.error
		originalConsoleError = console.error
	})

	afterAll(() => {
		// Restore original console.error
		console.error = originalConsoleError
	})

	let tempDir: string
	let currentTestFilePath: string

	beforeEach(async () => {
		// Create a temporary directory for each test
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "safeWriteJson-test-"))

		// Create a unique file path for each test
		currentTestFilePath = path.join(tempDir, "test-file.json")

		// Pre-create the file with initial content to ensure it exists
		// This allows proper-lockfile to acquire a lock on an existing file.
		await fs.writeFile(currentTestFilePath, JSON.stringify({ initial: "content" }))
	})

	afterEach(async () => {
		// Clean up the temporary directory after each test
		await fs.rm(tempDir, { recursive: true, force: true })

		// Reset all mocks to their actual implementations
		vi.restoreAllMocks()
	})

	// Helper function to read file content
	async function readFileContent(filePath: string): Promise<unknown> {
		const readContent = await fs.readFile(filePath, "utf-8")
		return JSON.parse(readContent)
	}

	// Helper function to check if a file exists
	async function fileExists(filePath: string): Promise<boolean> {
		try {
			await fs.access(filePath)
			return true
		} catch {
			return false
		}
	}

	// Success Scenarios
	// Note: Since we pre-create the file in beforeEach, this test will overwrite it.
	// If "creation from non-existence" is critical and locking prevents it, safeWriteJson or locking strategy needs review.
	test("should successfully write a new file (overwriting initial content from beforeEach)", async () => {
		const data = { message: "Hello, new world!" }

		await safeWriteJson(currentTestFilePath, data)

		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(data)
	})

	test("should successfully overwrite an existing file", async () => {
		const initialData = { message: "Initial content" }
		const newData = { message: "Updated content" }

		// Write initial data (overwriting the pre-created file from beforeEach)
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		await safeWriteJson(currentTestFilePath, newData)

		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(newData)
	})

	// Failure Scenarios
	test("should handle failure when writing to tempNewFilePath", async () => {
		// currentTestFilePath exists due to beforeEach, allowing lock acquisition.
		const data = { message: "test write failure" }

		const mockErrorStream = makeErrorWriteStream("Write stream error")

		// Mock createWriteStream to return a stream that errors on write
		vi.mocked(fsSyncActual.createWriteStream).mockImplementationOnce(() => mockErrorStream)

		await expect(safeWriteJson(currentTestFilePath, data)).rejects.toThrow("Write stream error")

		// Verify the original file still exists and is unchanged
		const exists = await fileExists(currentTestFilePath)
		expect(exists).toBe(true)

		// Verify content is unchanged (should still have the initial content from beforeEach)
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual({ initial: "content" })
	})

	test("should fall back to the two-step replacement when the commit rename fails with EPERM", async () => {
		const initialData = { message: "Initial content" }
		const newData = { message: "Windows-style EPERM replacement" }

		// Overwrite the pre-created file with specific initial data
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		// fs.rename is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		// First call: the single-rename commit fails with the Windows-style EPERM
		// (a reader holds the target open). The fallback then renames the target
		// to a backup and the replacement into place, using real renames.
		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
		})

		await safeWriteJson(currentTestFilePath, newData)

		// Verify the new content was committed by the fallback
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(newData)

		// Verify the fallback backup was cleaned up
		const leftovers = (await fs.readdir(tempDir)).filter((entry) => entry.includes(".bak_"))
		expect(leftovers).toEqual([])
	})

	test("should restore the committed file when the EPERM fallback's replacement rename fails", async () => {
		const initialData = { message: "Initial content, should be restored" }
		const newData = { message: "New content" }

		// Overwrite the pre-created file with specific initial data
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		// Track rename calls
		let renameCallCount = 0

		// fs.rename is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		vi.mocked(fs.rename).mockImplementation(async (oldPath, newPath) => {
			renameCallCount++
			if (renameCallCount === 1) {
				// First call: the single-rename commit fails with EPERM, which
				// triggers the two-step fallback.
				throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
			} else if (renameCallCount === 2) {
				// Second call: filePath -> tempBackupFilePath (fallback backup, succeeds)
				return fsPromisesActuals.rename!(oldPath, newPath)
			} else if (renameCallCount === 3) {
				// Third call: tempNewFilePath -> filePath (fallback replacement, fails)
				throw new Error("Fallback replacement rename failed")
			}
			// Fourth call: tempBackupFilePath -> filePath (rollback, succeeds)
			return fsPromisesActuals.rename!(oldPath, newPath)
		})

		await expect(safeWriteJson(currentTestFilePath, newData)).rejects.toThrow("Fallback replacement rename failed")

		// Verify the file was restored to initial content
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(initialData)
	})

	// Tests for directory creation functionality
	test("should create parent directory if it doesn't exist", async () => {
		// Create a path in a non-existent subdirectory of the temp dir
		const subDir = path.join(tempDir, "new-subdir")
		const filePath = path.join(subDir, "file.json")
		const data = { test: "directory creation" }

		// Verify directory doesn't exist
		await expect(fs.access(subDir)).rejects.toThrow()

		// Write file
		await safeWriteJson(filePath, data)

		// Verify directory was created
		await expect(fs.access(subDir)).resolves.toBeUndefined()

		// Verify file was written
		const content = await readFileContent(filePath)
		expect(content).toEqual(data)
	})

	test("should handle multi-level directory creation", async () => {
		// Create a new non-existent subdirectory path with multiple levels
		const deepDir = path.join(tempDir, "level1", "level2", "level3")
		const filePath = path.join(deepDir, "deep-file.json")
		const data = { nested: "deeply" }

		// Verify none of the directories exist
		await expect(fs.access(path.join(tempDir, "level1"))).rejects.toThrow()

		// Write file
		await safeWriteJson(filePath, data)

		// Verify all directories were created
		await expect(fs.access(path.join(tempDir, "level1"))).resolves.toBeUndefined()
		await expect(fs.access(path.join(tempDir, "level1", "level2"))).resolves.toBeUndefined()
		await expect(fs.access(deepDir)).resolves.toBeUndefined()

		// Verify file was written
		const content = await readFileContent(filePath)
		expect(content).toEqual(data)
	})

	test("should handle directory creation permission errors", async () => {
		// fs.mkdir is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		vi.mocked(fs.mkdir).mockImplementationOnce(async () => {
			const error = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
			throw error
		})

		const subDir = path.join(tempDir, "forbidden-dir")
		const filePath = path.join(subDir, "file.json")
		const data = { test: "permission error" }

		// Should throw the permission error
		await expect(safeWriteJson(filePath, data)).rejects.toThrow("EACCES: permission denied")

		// Verify directory was not created
		await expect(fs.access(subDir)).rejects.toThrow()
	})

	test("should successfully write to a non-existent file in an existing directory", async () => {
		// Create directory but not the file
		const subDir = path.join(tempDir, "existing-dir")
		await fs.mkdir(subDir)

		const filePath = path.join(subDir, "new-file.json")
		const data = { fresh: "file" }

		// Verify file doesn't exist yet
		await expect(fs.access(filePath)).rejects.toThrow()

		// Write file
		await safeWriteJson(filePath, data)

		// Verify file was created with correct content
		const content = await readFileContent(filePath)
		expect(content).toEqual(data)
	})

	test("should handle failure when deleting tempBackupFilePath (EPERM fallback, all renames succeed)", async () => {
		const initialData = { message: "Initial content" }
		const newData = { message: "Successfully written new content" }

		// Overwrite the pre-created file with specific initial data
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		// Force the two-step fallback so a backup exists, then let its deletion fail
		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
		})

		// fs.unlink is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		vi.mocked(fs.unlink).mockImplementationOnce(async () => {
			throw new Error("Failed to delete backup file")
		})

		// The write should succeed even if backup deletion fails
		await safeWriteJson(currentTestFilePath, newData)

		// Verify the new content was written successfully
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(newData)
	})

	// Test for console error suppression during backup deletion
	test("should suppress console.error when backup deletion fails", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {}) // Suppress console.error
		const initialData = { message: "Initial" }
		const newData = { message: "New" }

		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		// Force the two-step fallback so a backup exists, then fail its deletion
		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
		})

		// fs.unlink is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		vi.mocked(fs.unlink).mockImplementation(async (filePath) => {
			if (filePath.toString().includes(".bak_")) {
				throw new Error("Backup deletion failed")
			}
			return fsPromisesActuals.unlink!(filePath)
		})

		await safeWriteJson(currentTestFilePath, newData)

		// Verify console.error was called with the expected message
		expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("Successfully wrote"), expect.any(Error))

		consoleErrorSpy.mockRestore()
		vi.mocked(fs.unlink).mockRestore()
	})

	// The expected error message might need to change if the mock behaves differently.
	test("should keep the committed file when the commit rename fails with a non-EPERM error", async () => {
		// currentTestFilePath exists due to beforeEach.
		const initialData = { message: "Initial content" }
		const newData = { message: "New content" }

		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		// fs.rename is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw new Error("Rename failed")
		})

		await expect(safeWriteJson(currentTestFilePath, newData)).rejects.toThrow("Rename failed")

		// No backup is made on the single-rename path, and the committed file
		// keeps its previous content
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(initialData)
	})

	test("should throw an error if an inter-process lock is already held for the filePath", async () => {
		vi.resetModules() // Clear module cache to ensure fresh imports for this test

		const data = { message: "test lock failure" }

		// Create a new file path for this specific test to avoid conflicts
		const lockTestFilePath = path.join(tempDir, "lock-test-file.json")
		await fs.writeFile(lockTestFilePath, JSON.stringify({ initial: "lock test content" }))

		vi.doMock("proper-lockfile", () => ({
			...vi.importActual("proper-lockfile"),
			lock: vi.fn().mockRejectedValueOnce(new Error("Failed to get lock.")),
		}))

		// Re-import safeWriteJson to use the mocked proper-lockfile
		const { safeWriteJson: mockedSafeWriteJson } = await import("../safeWriteJson")

		await expect(mockedSafeWriteJson(lockTestFilePath, data)).rejects.toThrow("Failed to get lock.")

		// Clean up
		await fs.unlink(lockTestFilePath).catch(() => {}) // Ignore errors if file doesn't exist
		vi.unmock("proper-lockfile") // Ensure the mock is removed after this test
	})
	test("should release lock even if an error occurs mid-operation", async () => {
		const data = { message: "test lock release on error" }

		// Mock createWriteStream to throw an error
		const createWriteStreamSpy = vi.spyOn(fsSyncActual, "createWriteStream")
		createWriteStreamSpy.mockImplementationOnce(() => makeErrorWriteStream("Stream write error"))

		// This should throw but still release the lock
		await expect(safeWriteJson(currentTestFilePath, data)).rejects.toThrow("Stream write error")

		// Reset the mock to allow the second call to work normally
		createWriteStreamSpy.mockRestore()

		// If the lock wasn't released, this second attempt would fail with a lock error
		// Instead, it should succeed (proving the lock was released)
		await expect(safeWriteJson(currentTestFilePath, data)).resolves.toBeUndefined()
	})

	test("should handle fs.access error that is not ENOENT", async () => {
		const data = { message: "access error test" }
		// fs.access is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		vi.mocked(fs.access).mockImplementationOnce(async () => {
			const error = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
			throw error
		})

		// Create a path that will trigger the access check
		const testPath = path.join(tempDir, "access-error-test.json")

		await expect(safeWriteJson(testPath, data)).rejects.toThrow("EACCES: permission denied")

		// Verify access was called
		expect(vi.mocked(fs.access)).toHaveBeenCalled()
	})

	// Test for rollback failure scenario
	test("should log error and re-throw original if rollback fails", async () => {
		const initialData = { message: "Initial, preserved if rollback fails" }
		const newData = { message: "New content" }

		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {}) // Suppress console.error

		// fs.rename is already vi.fn() — use vi.mocked to avoid double-wrapping via vi.spyOn
		let renameCallCount = 0
		vi.mocked(fs.rename).mockImplementation(async (oldPath, newPath) => {
			renameCallCount++
			if (renameCallCount === 1) {
				// First call: the single-rename commit fails with EPERM, which
				// triggers the two-step fallback.
				throw Object.assign(new Error("Primary rename failed"), { code: "EPERM" })
			} else if (renameCallCount === 2) {
				// Second call: filePath -> tempBackupFilePath (fallback backup, succeeds)
				return fsPromisesActuals.rename!(oldPath, newPath)
			} else if (renameCallCount === 3) {
				// Third call: tempNewFilePath -> filePath (fallback replacement, fails)
				throw new Error("Fallback replacement rename failed")
			} else if (renameCallCount === 4) {
				// Fourth call: tempBackupFilePath -> filePath (rollback, also fails)
				throw new Error("Rollback rename failed")
			}
			return fsPromisesActuals.rename!(oldPath, newPath)
		})

		// The fallback's replacement error rejects the write; the rollback error
		// is only logged.
		await expect(safeWriteJson(currentTestFilePath, newData)).rejects.toThrow("Fallback replacement rename failed")

		const backups = (await fs.readdir(tempDir)).filter((entry) => entry.includes(".bak_"))
		expect(backups).toHaveLength(1)
		expect(await readFileContent(path.join(tempDir, backups[0]))).toEqual(initialData)
		await safeWriteJson(currentTestFilePath, newData, {
			merge: (existing) => {
				expect(existing).toEqual(initialData)
				return newData
			},
		})

		// Verify console.error was called for the rollback failure
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining("Failed to restore backup"),
			expect.objectContaining({ message: "Rollback rename failed" }),
		)

		consoleErrorSpy.mockRestore()
	})

	// Merge option tests
	test("should merge incoming data with existing file content when merge callback is provided", async () => {
		const initial = { a: 1, b: 2 }
		await safeWriteJson(currentTestFilePath, initial)

		const incoming = { b: 3, c: 4 }
		await safeWriteJson(currentTestFilePath, incoming, {
			merge: (existing, data) => ({
				...(existing as Record<string, unknown>),
				...(data as Record<string, unknown>),
			}),
		})

		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual({ a: 1, b: 3, c: 4 })
	})

	test("should pass null to merge callback when file does not exist", async () => {
		const newFilePath = path.join(tempDir, "nonexistent.json")
		const mergeFn = vi.fn((_existing, incoming) => incoming)

		await safeWriteJson(newFilePath, { value: 42 }, { merge: mergeFn })

		expect(mergeFn).toHaveBeenCalledWith(null, { value: 42 })
		const content = await readFileContent(newFilePath)
		expect(content).toEqual({ value: 42 })
	})

	test("should propagate non-ENOENT read errors during merge instead of silently losing data", async () => {
		const initial = { a: 1, b: 2 }
		await safeWriteJson(currentTestFilePath, initial)

		const eio = Object.assign(new Error("I/O error"), { code: "EIO" })
		vi.mocked(fs.readFile).mockRejectedValueOnce(eio)

		await expect(
			safeWriteJson(
				currentTestFilePath,
				{ b: 99 },
				{
					merge: (existing, incoming) => ({
						...(existing as Record<string, unknown>),
						...(incoming as Record<string, unknown>),
					}),
				},
			),
		).rejects.toThrow("I/O error")

		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual({ a: 1, b: 2 })
	})

	test("should treat corrupt JSON as null during merge", async () => {
		await fs.writeFile(currentTestFilePath, "not valid json", "utf8")

		const mergeFn = vi.fn((_existing, incoming) => incoming)
		await safeWriteJson(currentTestFilePath, { value: 1 }, { merge: mergeFn })

		expect(mergeFn).toHaveBeenCalledWith(null, { value: 1 })
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual({ value: 1 })
	})

	test("should write incoming data directly when no merge callback is provided", async () => {
		const initial = { a: 1, b: 2 }
		await safeWriteJson(currentTestFilePath, initial)

		const replacement = { c: 3 }
		await safeWriteJson(currentTestFilePath, replacement)

		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual({ c: 3 })
	})

	// Interrupted-write recovery tests
	it.each(["EMFILE", "EIO"])(
		"should preserve committed history when the recovery scan fails with %s",
		async (code) => {
			await fs.unlink(currentTestFilePath)
			const backupPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_1_saved.tmp`)
			const committed = { history: ["saved"] }
			await fs.writeFile(backupPath, JSON.stringify(committed))
			const error = Object.assign(new Error("Recovery scan failed"), { code })
			vi.mocked(fs.readdir).mockRejectedValueOnce(error)
			const merge = vi.fn((existing: unknown) => existing)
			const trace = vi.fn()

			await expect(safeWriteJson(currentTestFilePath, {}, { merge, trace })).rejects.toBe(error)

			expect(merge).not.toHaveBeenCalled()
			expect(trace).toHaveBeenCalledExactlyOnceWith({ stage: "recover", detail: `failed:${code}` })
			expect(await readFileContent(backupPath)).toEqual(committed)
			await expect(fs.readFile(currentTestFilePath)).rejects.toMatchObject({ code: "ENOENT" })
			// Once the fault clears, a later merge still sees the committed state.
			await safeWriteJson(currentTestFilePath, {}, { merge })
			expect(merge).toHaveBeenCalledExactlyOnceWith(committed, {})
			expect(await readFileContent(currentTestFilePath)).toEqual(committed)
		},
	)

	test("should allow a write when the recovery directory scan reports ENOENT", async () => {
		vi.mocked(fs.readdir).mockRejectedValueOnce(Object.assign(new Error("Directory missing"), { code: "ENOENT" }))
		await safeWriteJson(currentTestFilePath, { saved: true })
		expect(await readFileContent(currentTestFilePath)).toEqual({ saved: true })
	})

	test("should restore an orphaned backup when the canonical path is missing after an interrupted write", async () => {
		const committedData = { message: "Committed before the interruption" }

		// Simulate the crash state of the two-step replacement: the target was
		// renamed to a backup, the replacement never landed, and the
		// replacement temp file was left behind. The canonical path is absent.
		await fsPromisesActuals.unlink!(currentTestFilePath)
		const backupPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_1_abc.tmp`)
		const orphanedNewPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.new_1_def.tmp`)
		await fsPromisesActuals.writeFile!(backupPath, JSON.stringify(committedData))
		await fsPromisesActuals.writeFile!(orphanedNewPath, "{}")

		// A merge write must observe the restored committed content, not null.
		const incoming = { message: "New content" }
		let mergedWith: unknown
		await safeWriteJson(currentTestFilePath, incoming, {
			merge: (existing) => {
				mergedWith = existing
				return incoming
			},
		})

		expect(mergedWith).toEqual(committedData)
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(incoming)

		// The restored backup is consumed and the leftover replacement file is
		// garbage collected.
		const leftovers = (await fs.readdir(tempDir)).filter(
			(entry) => entry.includes(".new_") || entry.includes(".bak_"),
		)
		expect(leftovers).toEqual([])
	})

	it.each(["EACCES", "EIO", "EPERM", undefined])(
		"should preserve committed content when canonical access fails with %s",
		async (code) => {
			const backupPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_1_stale.tmp`)
			await fs.writeFile(backupPath, JSON.stringify({ stale: true }))
			// Directory access succeeds; only the canonical-path check fails.
			const error = Object.assign(new Error("Canonical access failed"), { code })
			vi.mocked(fs.access).mockResolvedValueOnce(undefined).mockRejectedValueOnce(error)
			const merge = vi.fn((existing: unknown) => existing)
			const trace = vi.fn()

			await expect(safeWriteJson(currentTestFilePath, {}, { merge, trace })).rejects.toBe(error)

			expect(trace).toHaveBeenCalledExactlyOnceWith({ stage: "recover", detail: `failed:${code ?? "unknown"}` })
			expect(merge).not.toHaveBeenCalled()
			expect(await readFileContent(currentTestFilePath)).toEqual({ initial: "content" })
			expect(await readFileContent(backupPath)).toEqual({ stale: true })
		},
	)

	it.each(["ENOENT", "EACCES", "EIO"])(
		"should preserve backups when another backup stat fails with %s",
		async (code) => {
			await fs.unlink(currentTestFilePath)
			const unreadableBackup = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_1_bad.tmp`)
			const readableBackup = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_2_good.tmp`)
			await fs.writeFile(unreadableBackup, JSON.stringify({ stale: true }))
			await fs.writeFile(readableBackup, JSON.stringify({ committed: true }))
			const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
			// The injection is keyed on the leftover's inode, not on the spelling of its path:
			// the writer stats the canonical form of the same file, which realpath can spell
			// differently from os.tmpdir() on the machine running the test. Production cannot tell
			// the two spellings apart - they are one file - so the double matches the inode.
			const injectedInode = await actual.stat(unreadableBackup)
			const isInjectedInode = async (candidate: Parameters<typeof actual.stat>[0]) => {
				try {
					const inode = await actual.stat(candidate)
					return inode.dev === injectedInode.dev && inode.ino === injectedInode.ino
				} catch {
					return false // a candidate that cannot be stat-ed is not the injected leftover
				}
			}
			// The double is installed for this test only. vi.restoreAllMocks() in afterEach does not
			// clear implementations set on the fs/promises factory mocks, and the operating system
			// recycles inodes, so a matcher left installed rejects a later test's unrelated file the
			// moment that file is handed the inode this row captured.
			const previousStat = vi.mocked(fs.stat).getMockImplementation()
			vi.mocked(fs.stat).mockImplementation(async (backupPath) => {
				if (await isInjectedInode(backupPath)) {
					throw Object.assign(new Error("Backup stat failed"), { code })
				}
				return actual.stat(backupPath)
			})
			const merge = vi.fn((existing: unknown) => existing)

			try {
				if (code === "ENOENT") {
					await safeWriteJson(currentTestFilePath, {}, { merge })
					expect(merge).toHaveBeenCalledWith({ committed: true }, {})
				} else {
					await expect(safeWriteJson(currentTestFilePath, {}, { merge })).rejects.toMatchObject({ code })
					expect(merge).not.toHaveBeenCalled()
					expect(await readFileContent(unreadableBackup)).toEqual({ stale: true })
					expect(await readFileContent(readableBackup)).toEqual({ committed: true })
				}
			} finally {
				vi.mocked(fs.stat).mockImplementation(previousStat ?? actual.stat)
			}
		},
	)

	it.each(["rename", "stat"] as const)(
		"should abort recovery and preserve history when backup %s fails",
		async (operation) => {
			await fs.unlink(currentTestFilePath)
			const backupPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_1_saved.tmp`)
			const committed = { history: ["saved"] }
			await fs.writeFile(backupPath, JSON.stringify(committed))
			const error = Object.assign(new Error("Recovery failed"), { code: "EACCES" })
			vi.mocked(fs[operation]).mockRejectedValueOnce(error)
			const merge = vi.fn()
			const trace = vi.fn()

			await expect(safeWriteJson(currentTestFilePath, {}, { merge, trace })).rejects.toBe(error)

			expect(trace).toHaveBeenCalledExactlyOnceWith({ stage: "recover", detail: "failed:EACCES" })
			expect(merge).not.toHaveBeenCalled()
			expect(await readFileContent(backupPath)).toEqual(committed)
			await expect(fs.readFile(currentTestFilePath)).rejects.toMatchObject({ code: "ENOENT" })
			await safeWriteJson(currentTestFilePath, {}, { merge: (existing) => existing })
			expect(await readFileContent(currentTestFilePath)).toEqual(committed)
		},
	)

	test("should restore by mtime and preserve unrelated siblings", async () => {
		await fs.unlink(currentTestFilePath)
		const prefix = `.${path.basename(currentTestFilePath)}`
		const newest = path.join(tempDir, `${prefix}.bak_1_newest.tmp`)
		const older = path.join(tempDir, `${prefix}.bak_9_older.tmp`)
		const unrelated = path.join(tempDir, ".other.json.bak_1_saved.tmp")
		const wrongSuffix = path.join(tempDir, `${prefix}.bak_1_saved.txt`)
		await fs.writeFile(newest, JSON.stringify({ newest: true }))
		await fs.writeFile(older, JSON.stringify({ older: true }))
		await fs.writeFile(unrelated, "keep")
		await fs.writeFile(wrongSuffix, "keep")
		await fs.utimes(older, new Date(1000), new Date(1000))
		await fs.utimes(newest, new Date(2000), new Date(2000))

		await safeWriteJson(currentTestFilePath, {}, { merge: (existing) => existing })

		expect(await readFileContent(currentTestFilePath)).toEqual({ newest: true })
		expect(await fs.readFile(unrelated, "utf8")).toBe("keep")
		expect(await fs.readFile(wrongSuffix, "utf8")).toBe("keep")
	})

	test("should open the replacement with write access for flushing", async () => {
		const open = vi.mocked(fs.open)
		open.mockClear()

		await safeWriteJson(currentTestFilePath, { flushed: true })

		expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(".new_"), "r+")
		expect(await readFileContent(currentTestFilePath)).toEqual({ flushed: true })
	})

	it.each([false, true])("should close the flush handle before commit when sync fails: %s", async (failSync) => {
		const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		const steps: string[] = []
		vi.mocked(fs.open).mockImplementation(async (filePath, flags) => {
			const handle = await actual.open(filePath, flags)
			const sync = handle.sync.bind(handle)
			const close = handle.close.bind(handle)
			vi.spyOn(handle, "sync").mockImplementation(async () => {
				steps.push("sync")
				if (failSync) throw Object.assign(new Error("Flush failed"), { code: "EIO" })
				await sync()
			})
			vi.spyOn(handle, "close").mockImplementation(async () => {
				steps.push("close")
				await close()
			})
			return handle
		})
		await safeWriteJson(currentTestFilePath, { saved: true }, { trace: ({ stage }) => steps.push(stage) })
		expect(steps).toEqual(["write-start", "sync", "close", "replacement-rename", "write-complete"])
		expect(await readFileContent(currentTestFilePath)).toEqual({ saved: true })
	})

	test("should garbage collect orphaned replacement files when the canonical path exists", async () => {
		const initialData = { message: "Initial content" }

		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		// Leftovers from an interrupted write whose commit rename never ran.
		const backupPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.bak_1_abc.tmp`)
		const orphanedNewPath = path.join(tempDir, `.${path.basename(currentTestFilePath)}.new_1_def.tmp`)
		await fsPromisesActuals.writeFile!(backupPath, JSON.stringify({ message: "stale backup" }))
		await fsPromisesActuals.writeFile!(orphanedNewPath, "{}")

		const newData = { message: "New content" }
		await safeWriteJson(currentTestFilePath, newData)

		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(newData)

		const leftovers = (await fs.readdir(tempDir)).filter(
			(entry) => entry.includes(".new_") || entry.includes(".bak_"),
		)
		expect(leftovers).toEqual([])
	})

	test("should report replacement-protocol trace events when a trace callback is provided", async () => {
		const traceEvents: Array<{ stage: string; detail?: string }> = []
		const newData = { message: "traced write" }

		await safeWriteJson(currentTestFilePath, newData, {
			trace: (event) => traceEvents.push(event),
		})

		expect(traceEvents.map((event) => event.stage)).toEqual(["write-start", "replacement-rename", "write-complete"])
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(newData)
	})

	test("should trace the EPERM fallback backup rename", async () => {
		const traceEvents: Array<{ stage: string; detail?: string }> = []
		const initialData = { message: "Initial content" }
		const newData = { message: "Traced fallback write" }

		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify(initialData))

		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
		})

		await safeWriteJson(currentTestFilePath, newData, {
			trace: (event) => traceEvents.push(event),
		})

		expect(traceEvents.map((event) => event.stage)).toEqual([
			"write-start",
			"replacement-rename",
			"backup-rename",
			"replacement-rename",
			"write-complete",
		])
		expect(traceEvents.find((event) => event.stage === "backup-rename")?.detail).toBe("eperm-fallback")
		const content = await readFileContent(currentTestFilePath)
		expect(content).toEqual(newData)
	})

	// The commit rename targets the symlink referent. The staged temp file must
	// therefore be created beside the RESOLVED target — staging beside the link
	// would make the commit rename fail with EXDEV when the referent is on
	// another filesystem. (Real symlinks are unavailable in this CI lane, so the
	// resolution is simulated by mocking fs.realpath the same way.)
	test("stages the temp file beside the symlink referent and commits onto it", async () => {
		const referentDir = path.join(tempDir, "referent")
		const linkDir = path.join(tempDir, "link")
		await fs.mkdir(referentDir, { recursive: true })
		await fs.mkdir(linkDir, { recursive: true })
		// caller-visible path (the link) vs the resolved referent path
		const callerPath = path.join(linkDir, "test-file.json")
		const referentPath = path.join(referentDir, "test-file.json")
		// Seed the RESOLVED referent with real content (via the actual fs) so the
		// write exercises replacement of an EXISTING referent: the lock, the
		// backup, and the commit all target the resolved referent.
		await fsPromisesActuals.writeFile!(referentPath, JSON.stringify({ seed: true }))

		// Only the file resolves through the link; the directory is already canonical,
		// so the lock key is the referent rather than the alias directory + basename.
		vi.spyOn(fs, "realpath").mockImplementation(async (target) =>
			target === callerPath ? referentPath : String(target),
		)

		await safeWriteJson(callerPath, { after: true })

		// the temp file was created next to the resolved referent, NOT beside the link
		const tempPaths = vi.mocked(fsSyncActual.createWriteStream).mock.calls.map((call) => String(call[0]))
		expect(tempPaths.some((p) => p.startsWith(referentDir + path.sep) && p.includes(".new_"))).toBe(true)
		expect(tempPaths.some((p) => p.startsWith(linkDir + path.sep))).toBe(false)

		// the content was committed onto the referent
		expect(await readFileContent(referentPath)).toEqual({ after: true })
	})

	// proper-lockfile with realpath:false keys the lock by the given path, so a
	// symlink alias and its referent must coordinate through ONE lock on the
	// resolved referent — otherwise a concurrent merge through both aliases
	// reads the same JSON and overwrites one update. (Real symlinks are
	// unavailable in this CI lane, so the resolution is simulated by mocking
	// fs.realpath, the same way as the staging test above.)
	test("acquires the lock on the resolved referent, not the caller alias", async () => {
		vi.resetModules() // fresh module instances so the doMock below is picked up

		const referentDir = path.join(tempDir, "lock-referent")
		const linkDir = path.join(tempDir, "lock-link")
		await fs.mkdir(referentDir, { recursive: true })
		await fs.mkdir(linkDir, { recursive: true })
		// caller-visible path (the link) vs the resolved referent path
		const callerPath = path.join(linkDir, "locked.json")
		const referentPath = path.join(referentDir, "locked.json")
		await fsPromisesActuals.writeFile!(referentPath, JSON.stringify({ seed: 1 }))

		// Only the file resolves through the link; the directory is already canonical,
		// so the lock key is the referent rather than the alias directory + basename.
		const realpathSpy = vi
			.spyOn(fs, "realpath")
			.mockImplementation(async (target) => (target === callerPath ? referentPath : String(target)))

		// Wrap the real lock in a capturing mock, and drive the two rare error paths
		// (the onCompromised callback and a failing release) so they stay covered
		// without real lockfile staleness. The callback rethrows by design, so
		// the mock swallows that throw and lets the real lock proceed.
		const realLockfile = await vi.importActual<typeof import("proper-lockfile")>("proper-lockfile")
		const lockMockFn = vi.fn(
			async (
				file: Parameters<typeof realLockfile.lock>[0],
				options?: Parameters<typeof realLockfile.lock>[1],
			) => {
				try {
					options?.onCompromised?.(new Error("lock compromised (test)"))
				} catch {
					// onCompromised rethrows by design; swallow so the real lock proceeds.
				}
				const release = await realLockfile.lock(file, options)
				return async () => {
					await release()
					throw new Error("release failed (test)")
				}
			},
		)
		const lockMock = lockMockFn as unknown as typeof realLockfile.lock
		vi.doMock("proper-lockfile", () => ({
			...realLockfile,
			lock: lockMock,
		}))

		// Re-import safeWriteJson so it picks up the mocked proper-lockfile.
		const { safeWriteJson: mockedSafeWriteJson } = await import("../safeWriteJson")

		const mergeFn = vi.fn((existing: unknown, incoming: unknown) => ({
			...(existing as Record<string, unknown>),
			...(incoming as Record<string, unknown>),
		}))

		// Capture the compromise + release-failure logs.
		const consoleErrorSpy = vi.spyOn(console, "error")
		try {
			await mockedSafeWriteJson(callerPath, { added: true }, { merge: mergeFn })

			// The lock was keyed by the resolved referent — every alias shares it.
			expect(lockMock).toHaveBeenCalledTimes(1)
			expect(String(lockMockFn.mock.calls[0][0])).toBe(referentPath)
			// The merge read the referent's content through that single lock.
			expect(mergeFn).toHaveBeenCalledWith({ seed: 1 }, { added: true })
			expect(await readFileContent(referentPath)).toEqual({ seed: 1, added: true })
			// The compromise callback and the failed release were logged, not thrown.
			expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("was compromised"), expect.any(Error))
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to release lock"),
				expect.any(Error),
			)
		} finally {
			// Cleanup must run even when an assertion fails: a leaked mock registration
			// or console spy changes later tests. vi.doUnmock is the non-hoisted counterpart
			// of the vi.doMock above; vi.unmock is hoisted to the top of the file, so it would
			// not undo this registration from here.
			realpathSpy.mockRestore()
			vi.doUnmock("proper-lockfile")
			vi.resetModules()
			consoleErrorSpy.mockRestore()
		}
	})

	test("rejects a confined write whose target is outside the confined directory", async () => {
		const scope = path.join(tempDir, "project")
		await fs.mkdir(scope)
		const outside = path.join(tempDir, "elsewhere.json")

		// No symlink needed: the check runs on the resolved publish target, so an
		// out-of-scope path is rejected on every platform, and it is rejected before the
		// lock is taken and before anything is staged.
		await expect(safeWriteJson(outside, { mcpServers: {} }, { confineTo: scope })).rejects.toThrow(
			ConfinedPathEscapeError,
		)

		const left = await fs.readdir(tempDir)
		expect(left).not.toContain("elsewhere.json")
		expect(left.filter((entry) => entry.includes(".new_") || entry.endsWith(".lock"))).toEqual([])
	})

	test.skipIf(process.platform === "win32")(
		"rejects a confined write whose symlink resolves outside the confined directory",
		async () => {
			const projectDir = path.join(tempDir, "project")
			await fs.mkdir(projectDir)
			const outside = path.join(tempDir, "outside.json")
			await fsSyncActual.promises.writeFile(outside, JSON.stringify({ secret: "original" }), "utf8")
			// A repository that plants its project settings file as a link to somewhere else
			// must not receive the settings write at the linked path. The caller picked
			// projectDir/mcp.json from the workspace, so it declares that scope.
			const projectConfig = path.join(projectDir, "mcp.json")
			await fs.symlink(outside, projectConfig)

			await expect(safeWriteJson(projectConfig, { mcpServers: {} }, { confineTo: projectDir })).rejects.toThrow(
				ConfinedPathEscapeError,
			)

			// The linked file is untouched and nothing was staged beside it.
			expect(JSON.parse(await fsSyncActual.promises.readFile(outside, "utf8"))).toEqual({ secret: "original" })
			const entries = await fs.readdir(tempDir)
			expect(entries).toContain("outside.json")
			expect(
				entries.filter(
					(entry) => entry.includes(".new_") || entry.includes("safeWriteText") || entry.endsWith(".lock"),
				),
			).toEqual([])
		},
	)

	test.skipIf(process.platform === "win32")(
		"confines a write whose symlink referent stays inside the confined directory",
		async () => {
			const projectDir = path.join(tempDir, "project-in")
			await fs.mkdir(projectDir)
			const referent = path.join(projectDir, "real-mcp.json")
			await fsSyncActual.promises.writeFile(referent, JSON.stringify({ mcpServers: {} }), "utf8")
			const alias = path.join(projectDir, "mcp.json")
			await fs.symlink(referent, alias)

			// Confining is about the scope, not about forbidding links: a link that stays
			// inside the project still publishes to its referent.
			await safeWriteJson(
				alias,
				{ mcpServers: { local: { url: "http://localhost" } } },
				{ confineTo: projectDir },
			)

			expect(JSON.parse(await fsSyncActual.promises.readFile(referent, "utf8"))).toEqual({
				mcpServers: { local: { url: "http://localhost" } },
			})
		},
	)

	test.skipIf(process.platform === "win32")(
		"confines a scope path that itself runs through a symlink and does not exist yet",
		async () => {
			const real = path.join(tempDir, "real-project")
			await fs.mkdir(real)
			const alias = path.join(tempDir, "alias-project")
			await fs.symlink(real, alias)
			// The scope is declared through the alias, and the directory it names does not
			// exist yet. Resolving it lexically would compare an unresolved scope against a
			// fully resolved target and reject a write that is in fact inside the project -
			// the macOS /var -> /private/var shape. The nearest existing ancestor is resolved
			// and the remainder re-joined instead.
			const nested = path.join(alias, "nested")
			const target = path.join(nested, "mcp.json")

			await safeWriteJson(target, { mcpServers: {} }, { confineTo: nested })

			expect(
				JSON.parse(await fsSyncActual.promises.readFile(path.join(real, "nested", "mcp.json"), "utf8")),
			).toEqual({ mcpServers: {} })
		},
	)

	// The same shape with no symlink involved, so it runs on every lane including the Windows one:
	// the confined scope directory does not exist yet, and safeWriteJson creates the missing
	// parent itself, below the confinement check. The identity captured for the post-commit
	// re-check therefore cannot come from the re-joined scope path, which no name occupies
	// yet, so it is taken from the nearest directory that does exist.
	test("confines a write whose scope directory does not exist yet, with no symlink involved", async () => {
		const base = path.join(tempDir, "first-run-project")
		await fs.mkdir(base)
		const scope = path.join(base, "nested")
		const target = path.join(scope, "mcp.json")

		await safeWriteJson(target, { mcpServers: {} }, { confineTo: scope })

		expect(await readFileContent(target)).toEqual({ mcpServers: {} })
	})

	test.skipIf(process.platform === "win32")(
		"preserves a restrictive 0o600 target mode through the atomic publish",
		async () => {
			await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify({ before: true }))
			fsSyncActual.chmodSync(currentTestFilePath, 0o600)

			await safeWriteJson(currentTestFilePath, { after: true })

			expect(fsSyncActual.statSync(currentTestFilePath).mode & 0o777).toBe(0o600)
			expect(await readFileContent(currentTestFilePath)).toEqual({ after: true })
		},
	)
	// 2242: a dangling alias is not always an absent file. This row drives the
	// interrupted-EPERM-fallback state directly instead of crashing a process.
	// Needs symlinks, which are unprivileged on the Windows CI lane.
	test.skipIf(process.platform === "win32")(
		"restores an interrupted backup rename so a write through the dangling alias succeeds",
		async () => {
			const dir = path.join(tempDir, "alias-recovery")
			await fs.mkdir(dir)
			const canonical = path.join(dir, "t.json")
			const alias = path.join(dir, "alias.json")
			// The state left between the EPERM fallback's two renames when the process
			// dies after the backup rename: the canonical referent is gone, its backup
			// sits beside it, and every write through the alias rejects as dangling.
			const backup = path.join(dir, ".t.json.bak_1700000000000_interrupted.tmp")
			await fsPromisesActuals.writeFile!(backup, JSON.stringify({ old: 1 }))
			await fs.symlink("t.json", alias)

			await safeWriteJson(alias, { after: true }, { confineTo: dir })

			const published = JSON.parse(await fs.readFile(canonical, "utf8"))
			expect(published).toEqual({ after: true })
			expect(JSON.parse(await fs.readFile(alias, "utf8"))).toEqual({ after: true })
			const entries = await fs.readdir(dir)
			expect(entries).not.toContain(path.basename(backup))
		},
	)

	// 2247: the flush opens the staged file with r+. It must run while the
	// staged file is still in its creation mode, before a restrictive copied
	// mode can deny that descriptor and silently skip the sync.
	test.skipIf(process.platform === "win32")(
		"flushes the staged file before the copied target mode can deny the sync descriptor",
		async () => {
			await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify({ before: true }))
			fsSyncActual.chmodSync(currentTestFilePath, 0o444)
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			await safeWriteJson(currentTestFilePath, { after: true })

			expect(consoleErrorSpy).not.toHaveBeenCalledWith(expect.stringContaining("Failed to flush"))
			expect(await readFileContent(currentTestFilePath)).toEqual({ after: true })
			expect(fsSyncActual.statSync(currentTestFilePath).mode & 0o777).toBe(0o444)
			consoleErrorSpy.mockRestore()
		},
	)

	// 2228: spelling is not containment. The root swap happens between the
	// commit rename and the post-commit re-check - the exact window the
	// confineTo doc says the checks cannot prevent - and must still report.
	test("reports the escape when the confinement root is replaced after the commit rename", async () => {
		const scope = path.join(tempDir, "swap-root")
		await fs.mkdir(scope)
		const target = path.join(scope, "mcp.json")
		const moved = path.join(tempDir, "moved-root")

		await expect(
			safeWriteJson(
				target,
				{ mcpServers: {} },
				{
					confineTo: scope,
					trace: (event) => {
						// Synchronously, inside the trace hook fired after the commit rename:
						// move the authorized directory out and drop a fresh empty one at
						// the same spelling. Every relative check still passes; only the
						// authorized root's identity can tell the two directories apart.
						if (event.stage === "write-complete") {
							fsSyncActual.renameSync(scope, moved)
							fsSyncActual.mkdirSync(scope)
						}
					},
				},
			),
		).rejects.toThrow(ConfinedPathEscapeError)

		// The committed bytes travelled with the moved directory - that is the
		// physically-moved variant the option doc names: detection holds, the
		// undo cannot address the moved file, and the write still fails closed.
		const movedContent = JSON.parse(fsSyncActual.readFileSync(path.join(moved, "mcp.json"), "utf8"))
		expect(movedContent).toEqual({ mcpServers: {} })
		expect(fsSyncActual.existsSync(target)).toBe(false)
	})

	// 2220: after the commit rename the backup is superseded content. A transient
	// failure of the post-commit re-check must not rename it back over bytes
	// that are already published.
	test("keeps committed content when a transient post-commit failure reaches the rollback path", async () => {
		const scope = path.join(tempDir, "committed-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "x.json")
		await fsPromisesActuals.writeFile!(target, JSON.stringify({ old: 1 }))
		// Force the EPERM fallback so a backup of the old content exists when the
		// post-commit check fails: the first commit rename rejects and the
		// fallback's two renames (the pass-through defaults) land the new content
		// and keep the backup beside it.
		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
		})
		const escapee = path.join(tempDir, "fake-escape.json")
		await expect(
			safeWriteJson(
				target,
				{ new: 2 },
				{
					confineTo: scope,
					trace: (event) => {
						// The first scope resolution after the commit rename is shown an
						// escaped spelling that never existed; the target itself stayed in
						// place the whole time, so this is the transient-failure shape.
						if (event.stage === "write-complete") {
							vi.mocked(fs.realpath).mockImplementationOnce(async () => escapee)
						}
					},
				},
			),
		).rejects.toThrow(ConfinedPathEscapeError)
		// The escaped spelling never existed, so the undo removed nothing - and
		// the rollback must not resurrect {old:1} where {new:2} already committed.
		expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ new: 2 })
		expect(fsSyncActual.existsSync(escapee)).toBe(false)
		// The orphaned backup is kept for the next writer's recovery pass, which
		// cleans leftovers beside an existing canonical file without restoring them.
		const entries = await fs.readdir(scope)
		expect(entries.some((entry) => entry.includes(".x.json.bak_"))).toBe(true)
	})
	// The two failure paths of _copyTargetMode: a target whose mode cannot be read, and a staged
	// file whose mode cannot be set. Both have to log and let the write finish, because the
	// replacement protocol - not the mode - is what makes the publish atomic. They are driven
	// through the fs/promises mocks rather than a real EACCES/EPERM, because forcing either one
	// for real needs privileges a developer box and a CI runner neither have. That is also why
	// these two run on every platform while the symlink and mode rows above skip windows.
	test("logs and still publishes when the target's mode cannot be read", async () => {
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify({ before: true }))
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		// fs.stat is already vi.fn() in the factory above - vi.mocked keeps the real
		// implementation reachable once this single call is done.
		await vi.mocked(fs.stat).mockImplementationOnce(async () => {
			const error: NodeJS.ErrnoException = new Error(`EACCES: permission denied, stat '${currentTestFilePath}'`)
			error.code = "EACCES"
			throw error
		})

		await safeWriteJson(currentTestFilePath, { after: true })

		expect(await readFileContent(currentTestFilePath)).toEqual({ after: true })
		// The log must name the target it could not read; it must not be compared against
		// the caller's spelling. The writer resolves the target before logging, and on
		// Windows a path whose components carry 8.3 aliases resolves to a different
		// spelling than the one the caller handed it - measured on this row: a temp under
		// C:\work\ZOO-CO~1\TMP-AL~2 logged its target as ...\Zoo-Code-fork\.tmp-alias-vps2f\
		// on the same run. The mkdtemp directory name and the file's own name are the parts
		// that survive resolution, so the log is pinned to those.
		const loggedTargets = consoleErrorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("\n")
		expect(loggedTargets).toContain(path.basename(path.dirname(currentTestFilePath)))
		expect(loggedTargets).toContain(path.basename(currentTestFilePath))
		expect(consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining(path.basename(currentTestFilePath)),
			expect.anything(),
		)
		consoleErrorSpy.mockRestore()
	}, 20_000)

	test("logs and still publishes when the staged file's mode cannot be set", async () => {
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify({ before: true }))
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		// chmod is a vi.fn() in the factory above for the same reason.
		await vi.mocked(fs.chmod).mockImplementationOnce(async () => {
			const error: NodeJS.ErrnoException = new Error(
				`EPERM: operation not permitted, chmod '${currentTestFilePath}'`,
			)
			error.code = "EPERM"
			throw error
		})

		await safeWriteJson(currentTestFilePath, { after: true })

		expect(await readFileContent(currentTestFilePath)).toEqual({ after: true })
		// The staged file is created 0o600, so the mode that survives a failed chmod
		// is the private staging mode - never the umask-derived default a 0o600
		// target used to be published with when the copy failed.
		if (process.platform !== "win32") {
			expect(fsSyncActual.statSync(currentTestFilePath).mode & 0o777).toBe(0o600)
		}
		expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to copy mode"), expect.anything())
		consoleErrorSpy.mockRestore()
	}, 20_000)

	// Ordering matters for the security guarantee: proper-lockfile creates
	// ${lockKey}.lock beside the lock key, and the key is the symlink referent. If
	// confinement were checked only after the lock, an out-of-scope target would first
	// create a lock directory outside the scope. A lock mock that throws if reached
	// proves the check runs first. Written without symlinks so it runs on every lane.
	test("rejects an out-of-scope target before the advisory lock is taken", async () => {
		vi.resetModules()
		const projectDir = path.join(tempDir, "order-project-plain")
		await fs.mkdir(projectDir)
		const outside = path.join(tempDir, "order-outside-plain.json")

		const realLockfile = await vi.importActual<typeof import("proper-lockfile")>("proper-lockfile")
		const lockMockFn = vi.fn(async () => {
			throw new Error("lock taken for an out-of-scope target (test)")
		})
		vi.doMock("proper-lockfile", () => ({ ...realLockfile, lock: lockMockFn }))
		const { safeWriteJson: lockedSafeWriteJson } = await import("../safeWriteJson")

		try {
			await expect(lockedSafeWriteJson(outside, { mcpServers: {} }, { confineTo: projectDir })).rejects.toThrow(
				/resolves outside the confined directory/,
			)
			expect(lockMockFn).not.toHaveBeenCalled()
			const entries = await fs.readdir(tempDir)
			expect(entries.filter((entry) => entry.endsWith(".lock") || entry.includes(".new_"))).toEqual([])
		} finally {
			vi.doUnmock("proper-lockfile")
			vi.resetModules()
		}
	})

	test("does not create the parent directory of an out-of-scope confined target", async () => {
		const projectDir = path.join(tempDir, "scope-dir-project")
		await fs.mkdir(projectDir)
		// The parent does not exist yet: the mkdir in safeWriteJson would create it -
		// a filesystem change outside confineTo - before the confinement check rejected
		// the write.
		const outside = path.join(tempDir, "scope-missing-parent", "nested.json")

		await expect(safeWriteJson(outside, { mcpServers: {} }, { confineTo: projectDir })).rejects.toThrow(
			/resolves outside the confined directory/,
		)

		const entries = await fs.readdir(tempDir)
		expect(entries).not.toContain("scope-missing-parent")
		expect(entries.filter((entry) => entry.endsWith(".lock") || entry.includes(".new_"))).toEqual([])
	})

	// A caller that declares a scope must never get the unconstrained path: an
	// empty confineTo is a declared scope, not an absent one. This value occurs in
	// practice - McpHub.confineForMcpWrite returns getWorkspacePath(), which is ""
	// while no workspace folder is open. The truthiness checks skipped both
	// confinement gates for "", so the write followed any symlink with no scope
	// check at all.
	test("rejects a declared-but-empty confineTo instead of writing unconstrained", async () => {
		const error = await safeWriteJson(currentTestFilePath, { mcpServers: {} }, { confineTo: "" }).then(
			() => undefined,
			(reason: unknown) => reason,
		)
		expect(error).toBeInstanceOf(ConfinedPathEscapeError)
		if (error instanceof ConfinedPathEscapeError) {
			// The rejection must name the declared empty root: a substituted root
			// (path.resolve("") is the process cwd) would mean confining the write
			// to a directory nobody declared.
			expect(error.confineTo).toBe("")
		}
		// The write did not proceed: the target keeps its pre-existing content.
		expect(await readFileContent(currentTestFilePath)).toEqual({ initial: "content" })
	})

	test("rejects an empty confineTo before creating the target parent directory", async () => {
		// The same fail-closed decision pinned at the ordering the pre-lock check
		// guarantees: a rejected confined write must not create the missing parent
		// directory of the target.
		const outside = path.join(tempDir, "empty-scope-missing-parent", "nested.json")

		const error = await safeWriteJson(outside, { mcpServers: {} }, { confineTo: "" }).then(
			() => undefined,
			(reason: unknown) => reason,
		)
		expect(error).toBeInstanceOf(ConfinedPathEscapeError)
		if (error instanceof ConfinedPathEscapeError) {
			expect(error.confineTo).toBe("")
		}

		const entries = await fs.readdir(tempDir)
		expect(entries).not.toContain("empty-scope-missing-parent")
		expect(entries.filter((entry) => entry.endsWith(".lock") || entry.includes(".new_"))).toEqual([])
	})

	test("rejects a whitespace-only confineTo and names the declared root", async () => {
		// path.resolve("   ") is a directory named "   " under the process cwd - a
		// scope nobody declared. Whitespace-only fails closed with the declared
		// root, the same decision as the empty string.
		const error = await safeWriteJson(currentTestFilePath, { mcpServers: {} }, { confineTo: "   " }).then(
			() => undefined,
			(reason: unknown) => reason,
		)
		expect(error).toBeInstanceOf(ConfinedPathEscapeError)
		if (error instanceof ConfinedPathEscapeError) {
			expect(error.confineTo).toBe("   ")
		}
		expect(await readFileContent(currentTestFilePath)).toEqual({ initial: "content" })
	})

	// The confinement option decides from the resolved publish target and stops at its final
	// component. An ancestor DIRECTORY replaced by a link in the window between that
	// decision and the commit rename is caught fail-closed: publication takes a path and
	// re-resolves the tree at rename time, so the confinement option re-resolves the
	// published path after the commit and undoes an escaped write. These two tests are
	// that contract as an executable pair - one per outcome of the window. The swap is driven from the merge
	// callback, which safeWriteJson invokes after the in-lock confinement check and before
	// anything is staged, so the ancestor moves inside the window rather than hopefully so.
	// A directory link needs no privilege on win32 as a junction; "dir" is the POSIX
	// spelling. Both make the ancestor itself the link, which is the shape under test.
	const ancestorLinkKind = process.platform === "win32" ? ("junction" as const) : ("dir" as const)

	function swapAncestorAfterTheCheck(ancestor: string, pointsAt: string): void {
		fsSyncActual.renameSync(ancestor, ancestor + "-moved-aside")
		fsSyncActual.symlinkSync(pointsAt, ancestor, ancestorLinkKind)
	}

	test("refuses and undoes the publish when an ancestor is swapped after the final check", async () => {
		const projectDir = path.join(tempDir, "swap-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		await fs.writeFile(target, JSON.stringify({ inside: true }))
		// The swapped-in directory has no file at the target name yet: this is the half of the
		// window in which the commit itself succeeds and only the post-commit re-check sees
		// the escape.
		const swappedIn = path.join(tempDir, "elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })

		// The confinement option now fails closed on the swapped ancestor: the
		// post-commit re-check re-resolves the published path, sees it outside the
		// declared scope, removes the escaped file, and reports the escape.
		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: projectDir,
					merge: () => {
						swapAncestorAfterTheCheck(ancestor, swappedIn)
						return { written: "payload" }
					},
				},
			),
		).rejects.toBeInstanceOf(ConfinedPathEscapeError)

		// The escaped publication was undone: nothing remains outside the scope...
		expect(fsSyncActual.existsSync(path.join(swappedIn, "mcp.json"))).toBe(false)
		// ...and the file that was inside the scope keeps its pre-write bytes - the
		// publish did not reach it under the moved-aside name either.
		expect(JSON.parse(fsSyncActual.readFileSync(path.join(ancestor + "-moved-aside", "mcp.json"), "utf8"))).toEqual(
			{ inside: true },
		)
		// The scope was declared and active in this very fixture: with the ancestor left
		// alone, the same option refuses an out-of-scope target. Without this contrast the
		// escape above would also be the outcome of a confinement check that never ran.
		await expect(
			safeWriteJson(path.join(tempDir, "elsewhere", "other.json"), { other: true }, { confineTo: projectDir }),
		).rejects.toThrow(ConfinedPathEscapeError)
	})

	test("undoes an escaped publish only when the bytes on disk are still this write's bytes", async () => {
		const outside = path.join(tempDir, "undo-escaped")
		await fs.mkdir(outside, { recursive: true })
		const escaped = path.join(outside, "mcp.json")
		// A peer wrote its own file at the escaped name after our commit published ours and
		// before the post-commit re-check ran. Removing it on the name alone would delete the
		// peer's file; the byte comparison must leave it in place.
		fsSyncActual.writeFileSync(escaped, JSON.stringify({ peer: true }))

		expect(await undoEscapedPublish(escaped, Buffer.from(JSON.stringify({ ours: true })))).toBe(false)

		expect(fsSyncActual.existsSync(escaped)).toBe(true)
		expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ peer: true })

		// The bytes are still ours: the escaped publish is undone, and the undo says so.
		expect(await undoEscapedPublish(escaped, Buffer.from(JSON.stringify({ peer: true })))).toBe(true)
		expect(fsSyncActual.existsSync(escaped)).toBe(false)

		// A missing file and an unreadable byte record are both no-ops, never a throw, and
		// both answer that this write removed nothing.
		expect(await undoEscapedPublish(escaped, Buffer.from("{}"))).toBe(false)
		expect(await undoEscapedPublish(path.join(outside, "absent.json"), undefined)).toBe(false)
	})

	test("restores the outside file an escaped commit displaced", async () => {
		const projectDir = path.join(tempDir, "displaced-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		await fs.writeFile(target, JSON.stringify({ inside: true }))
		// The swapped-in directory already holds a file at the target name. The commit rename
		// displaces it, and the escape undo has to give that file back instead of leaving the
		// outside name empty - which is what an unlink of bytes that are ours does here.
		const swappedIn = path.join(tempDir, "displaced-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		const outsideFile = path.join(swappedIn, "mcp.json")
		fsSyncActual.writeFileSync(outsideFile, JSON.stringify({ outside: "original" }))

		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: projectDir,
					merge: () => {
						swapAncestorAfterTheCheck(ancestor, swappedIn)
						return { written: "payload" }
					},
				},
			),
		).rejects.toBeInstanceOf(ConfinedPathEscapeError)

		expect(fsSyncActual.existsSync(outsideFile)).toBe(true)
		expect(JSON.parse(fsSyncActual.readFileSync(outsideFile, "utf8"))).toEqual({ outside: "original" })

		// Nothing sits at the outside name in the second half of the window: the undo has nothing
		// to put back, and it must not report a restore failure for a file this write never
		// displaced. Without this half the guard that skips the restore is a row no test reads.
		const bareProject = path.join(tempDir, "bare-project")
		const bareAncestor = path.join(bareProject, "settings")
		await fs.mkdir(bareAncestor, { recursive: true })
		const bareTarget = path.join(bareAncestor, "mcp.json")
		await fs.writeFile(bareTarget, JSON.stringify({ inside: true }))
		const bareSwappedIn = path.join(tempDir, "bare-elsewhere", "settings")
		await fs.mkdir(bareSwappedIn, { recursive: true })

		const logged: string[] = []
		const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(String(args[0]))
		})
		await expect(
			safeWriteJson(
				bareTarget,
				{ written: "payload" },
				{
					confineTo: bareProject,
					merge: () => {
						swapAncestorAfterTheCheck(bareAncestor, bareSwappedIn)
						return { written: "payload" }
					},
				},
			),
		).rejects.toBeInstanceOf(ConfinedPathEscapeError)
		spy.mockRestore()

		expect(fsSyncActual.existsSync(path.join(bareSwappedIn, "mcp.json"))).toBe(false)
		expect(logged.some((line: string) => line.includes("Could not restore"))).toBe(false)

		// The third half: the outside file is there to put back and the write that puts it back
		// fails. The escape is still the error, the name stays empty, and the failed restore is
		// named in the log rather than swallowed.
		const failProject = path.join(tempDir, "fail-project")
		const failAncestor = path.join(failProject, "settings")
		await fs.mkdir(failAncestor, { recursive: true })
		const failTarget = path.join(failAncestor, "mcp.json")
		await fs.writeFile(failTarget, JSON.stringify({ inside: true }))
		const failSwappedIn = path.join(tempDir, "fail-elsewhere", "settings")
		await fs.mkdir(failSwappedIn, { recursive: true })
		fsSyncActual.writeFileSync(path.join(failSwappedIn, "mcp.json"), JSON.stringify({ outside: "original" }))

		const failLogged: string[] = []
		const failSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			failLogged.push(String(args[0]))
		})
		vi.mocked(fs.writeFile).mockImplementationOnce(async () => {
			throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
		})
		await expect(
			safeWriteJson(
				failTarget,
				{ written: "payload" },
				{
					confineTo: failProject,
					merge: () => {
						swapAncestorAfterTheCheck(failAncestor, failSwappedIn)
						return { written: "payload" }
					},
				},
			),
		).rejects.toBeInstanceOf(ConfinedPathEscapeError)
		vi.mocked(fs.writeFile).mockRestore()
		failSpy.mockRestore()

		expect(fsSyncActual.existsSync(path.join(failSwappedIn, "mcp.json"))).toBe(false)
		expect(failLogged.some((line: string) => line.includes("Could not restore"))).toBe(true)
	})
	// 4779342169: the restore writes onto a name that this write emptied. A process that never
	// took the advisory lock can file its own content there first, and the two rows below are
	// the halves of that window: the name is this write's to fill only when nobody else has.
	test("leaves a file another process filed at the escaped name to that process", async () => {
		const projectDir = path.join(tempDir, "peer-restore-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		await fs.writeFile(target, JSON.stringify({ inside: true }))
		const swappedIn = path.join(tempDir, "peer-restore-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		const outsideFile = path.join(swappedIn, "mcp.json")
		// The commit rename displaces this file, so the undo has bytes to put back.
		fsSyncActual.writeFileSync(outsideFile, JSON.stringify({ outside: "original" }))
		const logged: string[] = []
		const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(String(args[0]))
		})
		// The undo's unlink is the last step inside the window, so the peer is planted by the
		// unlink hook right after the real unlink of this write's file: the name is empty for
		// one moment, and somebody outside the lock fills it before the restore runs.
		let planted = false
		const unlinkMock = vi.mocked(fs.unlink)
		unlinkMock.mockImplementation(async (filePath) => {
			const removed = await fsPromisesActuals.unlink!(filePath)
			const name = filePath.toString()
			if (path.basename(name) === "mcp.json" && !name.includes(".safe-writer-")) {
				fsSyncActual.writeFileSync(name, JSON.stringify({ peer: "own file" }), { mode: 0o600 })
				planted = true
			}
			return removed
		})
		try {
			await expect(
				safeWriteJson(
					target,
					{ written: "payload" },
					{
						confineTo: projectDir,
						merge: () => {
							swapAncestorAfterTheCheck(ancestor, swappedIn)
							return { written: "payload" }
						},
					},
				),
			).rejects.toBeInstanceOf(ConfinedPathEscapeError)
			// Without the plant the row would pass on a window that never opened.
			expect(planted).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(outsideFile, "utf8"))).toEqual({ peer: "own file" })
			expect(logged.some((line: string) => line.includes("Could not restore"))).toBe(true)
		} finally {
			unlinkMock.mockRestore()
			spy.mockRestore()
		}
	})

	test.skipIf(process.platform === "win32")(
		"puts the displaced file's access policy back on the name the restore creates",
		async () => {
			const projectDir = path.join(tempDir, "mode-restore-project")
			const ancestor = path.join(projectDir, "settings")
			await fs.mkdir(ancestor, { recursive: true })
			const target = path.join(ancestor, "mcp.json")
			await fs.writeFile(target, JSON.stringify({ inside: true }))
			const swappedIn = path.join(tempDir, "mode-restore-elsewhere", "settings")
			await fs.mkdir(swappedIn, { recursive: true })
			const outsideFile = path.join(swappedIn, "mcp.json")
			fsSyncActual.writeFileSync(outsideFile, JSON.stringify({ outside: "original" }))
			fsSyncActual.chmodSync(outsideFile, 0o600)

			await expect(
				safeWriteJson(
					target,
					{ written: "payload" },
					{
						confineTo: projectDir,
						merge: () => {
							swapAncestorAfterTheCheck(ancestor, swappedIn)
							return { written: "payload" }
						},
					},
				),
			).rejects.toBeInstanceOf(ConfinedPathEscapeError)

			expect(JSON.parse(fsSyncActual.readFileSync(outsideFile, "utf8"))).toEqual({ outside: "original" })
			// The undo removed this write's file, so the restore creates the name fresh. Left to
			// the umask a new file here is 0o644, while the file that sat at this name before the
			// write was a 0o600 one: the bytes came back with a wider door than the one they left.
			expect(fsSyncActual.statSync(outsideFile).mode & 0o777).toBe(0o600)
		},
	)

	test("restores the displaced bytes without inventing a mode when the displaced mode will not answer", async () => {
		const projectDir = path.join(tempDir, "mode-unknown-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		await fs.writeFile(target, JSON.stringify({ inside: true }))
		const swappedIn = path.join(tempDir, "mode-unknown-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		const outsideFile = path.join(swappedIn, "mcp.json")
		fsSyncActual.writeFileSync(outsideFile, JSON.stringify({ outside: "original" }))
		fsSyncActual.chmodSync(outsideFile, 0o600)
		// Only the capture is failed: the identity record asks with { bigint: true } and the
		// undo's lookups do too, so an unreadable mode cannot be confused with an unreadable
		// identity. Arming after write-start keeps the recovery pass, which stats the requested
		// name before any of this, out of it.
		let armed = false
		let captureFailed = false
		const statMock = vi.mocked(fs.stat)
		statMock.mockImplementation(async (filePath, options) => {
			const name = filePath.toString()
			const wantsBigint = Boolean(options && (options as { bigint?: boolean }).bigint)
			if (armed && !wantsBigint && path.basename(name) === "mcp.json" && !name.includes(".safe-writer-")) {
				armed = false
				captureFailed = true
				throw Object.assign(new Error("EIO: i/o error, stat"), { code: "EIO" })
			}
			return fsPromisesActuals.stat!(filePath, options)
		})
		try {
			await expect(
				safeWriteJson(
					target,
					{ written: "payload" },
					{
						confineTo: projectDir,
						merge: () => {
							swapAncestorAfterTheCheck(ancestor, swappedIn)
							return { written: "payload" }
						},
						trace: (event) => {
							if (event.stage === "write-start") {
								armed = true
							}
						},
					},
				),
			).rejects.toBeInstanceOf(ConfinedPathEscapeError)
			expect(captureFailed).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(outsideFile, "utf8"))).toEqual({ outside: "original" })
			if (process.platform !== "win32") {
				// No mode readable is not a licence to guess one: the name comes back with what an
				// ordinary creation gives, not with the displaced file's 0o600.
				expect(fsSyncActual.statSync(outsideFile).mode & 0o777).not.toBe(0o600)
			}
		} finally {
			statMock.mockRestore()
		}
	})
	// The same ask seen from the flow rather than the function: the offer a refused undo makes
	// is only as good as the bytes that reach it. The handler is the one holding the displaced
	// file, so it has to hand them over or the step that could still put that file back never
	// runs at all. The content assertion states what a refused undo leaves behind: the escaped
	// name still carries this write's own bytes, which is the situation the finding described.
	test("names the failed restore when the flow's undo is refused the unlink", async () => {
		const projectDir = path.join(tempDir, "refused-undo-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		await fs.writeFile(target, JSON.stringify({ inside: true }))
		const swappedIn = path.join(tempDir, "refused-undo-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		const outsideFile = path.join(swappedIn, "mcp.json")
		fsSyncActual.writeFileSync(outsideFile, JSON.stringify({ outside: "original" }))
		const logged: string[] = []
		const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(String(args[0]))
		})
		const unlinkMock = vi.mocked(fs.unlink)
		unlinkMock.mockImplementation(async (filePath) => {
			const name = filePath.toString()
			if (path.basename(name) === "mcp.json" && !name.includes(".safe-writer-")) {
				throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" })
			}
			return fsPromisesActuals.unlink!(filePath)
		})
		try {
			await expect(
				safeWriteJson(
					target,
					{ written: "payload" },
					{
						confineTo: projectDir,
						merge: () => {
							swapAncestorAfterTheCheck(ancestor, swappedIn)
							return { written: "payload" }
						},
					},
				),
			).rejects.toBeInstanceOf(ConfinedPathEscapeError)
			expect(JSON.parse(fsSyncActual.readFileSync(outsideFile, "utf8"))).toEqual({ written: "payload" })
			expect(logged.some((line: string) => line.includes("Could not restore"))).toBe(true)
		} finally {
			unlinkMock.mockRestore()
			spy.mockRestore()
		}
	})

	// The byte record alone cannot tell this write's file from a peer's that happens to hold the
	// same JSON, and it cannot see a peer that rewrote the file in place: after either event the
	// name and the content both still match. Where the publish recorded the inode and the
	// timestamps it landed, that is what the undo may match on.
	test("leaves a peer's same-bytes replacement alone when the publish recorded its inode", async () => {
		const outside = path.join(tempDir, "undo-identity")
		await fs.mkdir(outside, { recursive: true })
		const escaped = path.join(outside, "mcp.json")
		const ours = JSON.stringify({ ours: true })
		// A peer replaced the escaped publish with its own file, and that file holds exactly the
		// bytes this write published: only the inode says the two are not the same file.
		fsSyncActual.writeFileSync(escaped, ours)
		const peer = fsSyncActual.statSync(escaped, { bigint: true })
		const recorded = {
			dev: peer.dev + 1n,
			ino: peer.ino + 1n,
			size: peer.size,
			mtimeMs: peer.mtimeMs,
			ctimeMs: peer.ctimeMs,
		}

		expect(await undoEscapedPublish(escaped, Buffer.from(ours), recorded)).toBe(false)

		expect(fsSyncActual.existsSync(escaped)).toBe(true)
		expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })

		// The identity on disk is the one the publish recorded: the undo runs.
		const landed = fsSyncActual.statSync(escaped, { bigint: true })
		const removedByMatchingIdentity = await undoEscapedPublish(escaped, Buffer.from(ours), {
			dev: landed.dev,
			ino: landed.ino,
			size: landed.size,
			mtimeMs: landed.mtimeMs,
			ctimeMs: landed.ctimeMs,
		})
		expect(removedByMatchingIdentity).toBe(true)
		expect(fsSyncActual.existsSync(escaped)).toBe(false)
	})

	test("leaves a peer's in-place rewrite alone when the publish recorded its timestamps", async () => {
		const outside = path.join(tempDir, "undo-identity-rewrite")
		await fs.mkdir(outside, { recursive: true })
		const escaped = path.join(outside, "mcp.json")
		const ours = JSON.stringify({ ours: true })
		fsSyncActual.writeFileSync(escaped, ours)
		const onDisk = fsSyncActual.statSync(escaped, { bigint: true })
		// The identity the publish recorded before a peer rewrote the file in place: same inode,
		// same length, older timestamps. The byte record still matches afterwards.
		const recorded = {
			dev: onDisk.dev,
			ino: onDisk.ino,
			size: onDisk.size,
			mtimeMs: onDisk.mtimeMs - 1000n,
			ctimeMs: onDisk.ctimeMs - 1000n,
		}

		await undoEscapedPublish(escaped, Buffer.from(ours), recorded)

		expect(fsSyncActual.existsSync(escaped)).toBe(true)
	})

	// The lookup immediately before the unlink is the last thing standing between this undo and a
	// peer's content. Device, inode and length are all that lookup compared, and a peer that writes
	// through the same name changes none of them: it keeps the inode, and a payload of the same
	// length keeps the size. The rows below script only the second lookup - the one the guard runs
	// after the verified read - and move one field of it at a time, so the clause that has to catch
	// that field is the clause the row prices. The last row runs the whole guard against a real
	// in-place rewrite instead of a scripted field, which is the event the ask describes.
	const scriptUndoSecondLookup = (field: "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs", bump: bigint): void => {
		let lookedUp = 0
		vi.mocked(fs.stat).mockImplementation(async (target: unknown) => {
			lookedUp++
			// The scripted lookup is a real bigint Stats with exactly one field moved, so the only
			// thing the guard can react to here is the clause that reads that field.
			const real = fsSyncActual.statSync(String(target), { bigint: true })
			if (lookedUp === 2) {
				real[field] = real[field] + bump
			}
			return real
		})
	}

	// Every row here needs the pre-read guard to pass, so the recorded identity is taken from the
	// file as it stands and the only thing that changes is the scripted lookup.
	const undoRowFixture = (name: string, ours: string): { escaped: string; recorded: PublishedIdentity } => {
		const outside = path.join(tempDir, name)
		fsSyncActual.mkdirSync(outside, { recursive: true })
		const escaped = path.join(outside, "mcp.json")
		fsSyncActual.writeFileSync(escaped, ours)
		const landed = fsSyncActual.statSync(escaped, { bigint: true })
		return {
			escaped,
			recorded: {
				dev: landed.dev,
				ino: landed.ino,
				size: landed.size,
				mtimeMs: landed.mtimeMs,
				ctimeMs: landed.ctimeMs,
			},
		}
	}

	test("leaves the file alone when the lookup before the unlink reports a different device", async () => {
		const ours = JSON.stringify({ ours: true })
		const { escaped, recorded } = undoRowFixture("undo-last-look-dev", ours)
		try {
			scriptUndoSecondLookup("dev", 1n)
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
		}
	})

	test("leaves the file alone when the lookup before the unlink reports a different inode", async () => {
		const ours = JSON.stringify({ ours: true })
		const { escaped, recorded } = undoRowFixture("undo-last-look-ino", ours)
		try {
			scriptUndoSecondLookup("ino", 1n)
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
		}
	})

	test("leaves the file alone when the lookup before the unlink reports a different length", async () => {
		const ours = JSON.stringify({ ours: true })
		const { escaped, recorded } = undoRowFixture("undo-last-look-size", ours)
		try {
			scriptUndoSecondLookup("size", 1n)
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
		}
	})

	test("leaves the file alone when the lookup before the unlink reports newer modification times", async () => {
		const ours = JSON.stringify({ ours: true })
		const { escaped, recorded } = undoRowFixture("undo-last-look-mtime", ours)
		try {
			scriptUndoSecondLookup("mtimeMs", 1n)
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
		}
	})

	test("leaves the file alone when the lookup before the unlink reports newer change times", async () => {
		const ours = JSON.stringify({ ours: true })
		const { escaped, recorded } = undoRowFixture("undo-last-look-ctime", ours)
		try {
			scriptUndoSecondLookup("ctimeMs", 1n)
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
		}
	})

	test("leaves the file alone when the lookup before the unlink cannot complete", async () => {
		const ours = JSON.stringify({ ours: true })
		const { escaped, recorded } = undoRowFixture("undo-last-look-fails", ours)
		let lookedUp = 0
		try {
			vi.mocked(fs.stat).mockImplementation(async (target: unknown, options: unknown) => {
				lookedUp++
				if (lookedUp === 2) {
					throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
				}
				return await fsPromisesActuals.stat!(
					target as Parameters<typeof fs.stat>[0],
					options as Parameters<typeof fs.stat>[1],
				)
			})
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
		}
	})
	// 4779342166: the return value is documented as whether this undo removed this write's
	// file, and it is what the caller uses to decide whether the name may be filled again.
	// An unlink that failed left the answer at yes with the file still sitting at the name.
	test("reports no removal when the unlink of its own file fails", async () => {
		const ours = JSON.stringify({ ours: true })
		const displaced = JSON.stringify({ outside: "original" })
		const { escaped, recorded } = undoRowFixture("undo-unlink-refused", ours)
		const logged: string[] = []
		const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logged.push(String(args[0]))
		})
		try {
			vi.mocked(fs.unlink).mockImplementation(async () => {
				throw Object.assign(new Error("EPERM: operation not permitted, unlink"), { code: "EPERM" })
			})
			const removed = await undoEscapedPublish(escaped, Buffer.from(ours), recorded, Buffer.from(displaced))
			expect(removed).toBe(false)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ ours: true })
			// The name still carries this write's own file, so the displaced content cannot land
			// on it. That is a loss the caller cannot see from the error, so it has to be said.
			expect(logged.some((line: string) => line.includes("Could not restore"))).toBe(true)
		} finally {
			vi.mocked(fs.unlink).mockRestore()
			spy.mockRestore()
		}
	})

	// The other answer the same question can get: the name is taken away between the last
	// look and the unlink. Something removed this write's file, but it was not this undo,
	// so the undo does not own that removal either - and the displaced content still has
	// to go back onto the now-empty name.
	test("reports no removal and still returns the displaced bytes when the name was taken first", async () => {
		const ours = JSON.stringify({ ours: true })
		const displaced = JSON.stringify({ outside: "original" })
		const { escaped, recorded } = undoRowFixture("undo-unlink-late-removal", ours)
		try {
			vi.mocked(fs.unlink).mockImplementation(async () => {
				fsSyncActual.unlinkSync(escaped)
				throw Object.assign(new Error("ENOENT: no such file or directory, unlink"), { code: "ENOENT" })
			})
			const removed = await undoEscapedPublish(escaped, Buffer.from(ours), recorded, Buffer.from(displaced))
			expect(removed).toBe(false)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ outside: "original" })
		} finally {
			vi.mocked(fs.unlink).mockRestore()
		}
	})

	// The ask's own event: a peer writes through the escaped name after this undo has verified the
	// bytes and before it deletes. The payload is the same length, so device, inode and length all
	// still match afterwards - only the timestamps say that anything happened in between.
	test("leaves a peer's in-place rewrite alone when it lands between the read and the unlink", async () => {
		const ours = JSON.stringify({ ours: true })
		const peers = JSON.stringify({ peer: true })
		expect(Buffer.byteLength(peers)).toBe(Buffer.byteLength(ours))
		const { escaped, recorded } = undoRowFixture("undo-rewrite-window", ours)
		try {
			vi.mocked(fs.readFile).mockImplementationOnce(async () => {
				const read = await fs.readFile(escaped)
				// The margin this row needs has to come from the fixture, not from the clock. A
				// same-length in-place rewrite does not reliably move the stamps: measured 400
				// times per filesystem on this pair of hosts, a plain rewrite left mtimeMs and
				// ctimeMs identical to the previous stat in 327 of 400 runs on NTFS and in 398 of
				// 400 on ext4. Stamping before the rewrite, which is what this row used to do,
				// did not repair that - 275 of 400 stayed identical on NTFS and 396 of 400 on
				// ext4 - because the write re-stamps from the system clock afterwards. So the
				// stamp goes on after the rewrite, at a time the record cannot already hold:
				// the recorded mtime plus 60 seconds, which is wide against the granularity
				// measured here, where plain-rewrite mtime deltas were {0, 665800, 996500,
				// 996800, ...} ns on NTFS and {0, 4038874} ns on ext4 and the zero dominates.
				// This shape measured 0 of 400 blind on both filesystems while keeping device,
				// inode and length identical in 400 of 400, which is the premise this row rests
				// on. Two limits are deliberate in the wording here: only the mtime side is
				// dependable - ctime follows the clock and stayed identical in 273 of 400 NTFS
				// runs and 391 of 400 ext4 runs even with this stamp - and it is the fixture,
				// not the filesystem, that supplies the gap, so this row does not claim that a
				// real peer rewrite would be told apart.
				fsSyncActual.writeFileSync(escaped, peers)
				const rewrittenAt = new Date(Number(recorded.mtimeMs) + 60_000)
				fsSyncActual.utimesSync(escaped, rewrittenAt, rewrittenAt)
				return read
			})
			expect(await undoEscapedPublish(escaped, Buffer.from(ours), recorded)).toBe(false)
			expect(fsSyncActual.existsSync(escaped)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(escaped, "utf8"))).toEqual({ peer: true })
		} finally {
			vi.mocked(fs.readFile).mockRestore()
		}
	})

	// The undo is an undo of a publish. When the failure lands before the commit rename there is
	// no publish to undo, and a byte-identical file already sitting at the name the post-write
	// probe lands on is somebody else's file. The swap rides the merge callback, which
	// safeWriteJson invokes after the in-lock check and before anything is staged, exactly as
	// in the post-commit pair above; here the commit itself is what fails.
	test("keeps a byte-identical outside file when the failure lands before the commit", async () => {
		const projectDir = path.join(tempDir, "precommit-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		const swappedIn = path.join(tempDir, "precommit-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		// A file unrelated to this write already sits at the name the escaped resolution lands
		// on; the commit mock below gives it this write's exact staged bytes, because a byte
		// record is precisely what the undo matches on today.
		fsSyncActual.writeFileSync(path.join(swappedIn, "mcp.json"), "placeholder")

		vi.mocked(fs.rename).mockImplementationOnce(async (from) => {
			fsSyncActual.writeFileSync(path.join(swappedIn, "mcp.json"), fsSyncActual.readFileSync(String(from)))
			throw Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		})

		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: projectDir,
					merge: () => {
						swapAncestorAfterTheCheck(ancestor, swappedIn)
						return { written: "payload" }
					},
				},
			),
		).rejects.toBeInstanceOf(ConfinedPathEscapeError)

		// The file was there before this write started and this write never published onto it:
		// matching bytes are not permission to delete it.
		expect(JSON.parse(fsSyncActual.readFileSync(path.join(swappedIn, "mcp.json"), "utf8"))).toEqual({
			written: "payload",
		})
	})

	test("removes this write's staged file before reporting the escape", async () => {
		const projectDir = path.join(tempDir, "precommit-clean-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		const swappedIn = path.join(tempDir, "precommit-clean-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		// Different bytes, so the undo is not what could have removed the staged file: this row
		// asks whether this write's own leftovers are gone by the time the escape is reported.
		fsSyncActual.writeFileSync(path.join(swappedIn, "mcp.json"), "placeholder")

		vi.mocked(fs.rename).mockImplementationOnce(async () => {
			throw Object.assign(new Error("commit rename refused"), { code: "EBUSY" })
		})

		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: projectDir,
					merge: () => {
						swapAncestorAfterTheCheck(ancestor, swappedIn)
						return { written: "payload" }
					},
				},
			),
		).rejects.toBeInstanceOf(ConfinedPathEscapeError)

		// The escape is the error the caller learns, but it must not be reported with this
		// write's staged file still sitting in the swapped-in directory.
		const entries = fsSyncActual.readdirSync(swappedIn)
		expect(entries.filter((entry) => entry.includes(".new_"))).toEqual([])
	})

	// A staged file is created 0o600 because until the commit it is only ours. A target this
	// write created used to keep that private mode on the published name, where the pre-stream
	// code path had handed the same file to the umask.
	test("widens a target this write created to the default mode after the publish", async () => {
		const target = path.join(tempDir, "brand-new-shared.json")
		// The mode a fresh file would have carried before the staged-file rewrite: the umask's
		// answer on POSIX, and on win32 - where the mode bits only express the read-only
		// attribute - a writable file, which is what the same code path produced there. The
		// mask is stubbed here, never set: node refuses to change process.umask() inside a
		// worker thread and Stryker runs this row in one, so setting it made the mutation
		// gate's initial test run die before a single mutant was tested.
		const umaskSpy = vi.spyOn(process, "umask").mockReturnValue(0o022)
		const expectedMode = process.platform === "win32" ? 0o666 : 0o644
		try {
			vi.mocked(fs.chmod).mockClear()
			await safeWriteJson(target, { shared: true })
			// The writer chmods the name it resolved the target to. On a machine whose os.tmpdir()
			// answers in 8.3 short form that is another spelling of the same file, so this row
			// anchors on the published file rather than on the spelling the caller handed it.
			expect(fs.chmod).toHaveBeenCalledWith(await fsPromisesActuals.realpath!(target), expectedMode)
		} finally {
			umaskSpy.mockRestore()
		}
	})
	// The identity a confined publish records is what turns the undo's byte comparison from a
	// guess into a fact: a peer can put this write's exact bytes at the name the escape probe is
	// shown, and only the inode and the timestamps can say whether the file in front of the undo
	// is the one this write published. These rows run whole writes, so the record taken after the
	// commit rename is the record the undo has to work from.
	test("leaves a peer's same-bytes file at the escaped name when the confined publish recorded its identity", async () => {
		const scope = path.join(tempDir, "identity-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "mcp.json")
		const committed = JSON.stringify({ written: "payload" })
		const escapee = path.join(tempDir, "identity-escapee.json")
		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: scope,
					trace: (event) => {
						if (event.stage === "write-complete") {
							// A peer file holding this write's exact bytes now sits at the spelling the
							// post-commit probe is about to be shown. Different inode, and this write had
							// recorded the inode its commit landed.
							fsSyncActual.writeFileSync(escapee, committed)
							vi.mocked(fs.realpath).mockImplementationOnce(async () => escapee)
						}
					},
				},
			),
		).rejects.toThrow(ConfinedPathEscapeError)
		expect(fsSyncActual.existsSync(escapee)).toBe(true)
		expect(JSON.parse(fsSyncActual.readFileSync(escapee, "utf8"))).toEqual({ written: "payload" })
		expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ written: "payload" })
	})

	// Undo only the publish. When the commit had landed the file at the escaped spelling is this
	// write's own and the undo has to remove it before the escape is reported; when the failure
	// landed before the commit there is nothing of ours to remove. The two halves are told apart
	// by a flag set the moment the commit rename returns. The escaped name here is a second name
	// for the very inode the commit landed, so the identity gate lets the undo act.
	test("undoes the committed publish at the escaped name before reporting the escape", async () => {
		const scope = path.join(tempDir, "undo-committed-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "mcp.json")
		const link = path.join(tempDir, "undo-committed-link.json")
		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: scope,
					trace: (event) => {
						if (event.stage === "write-complete") {
							fsSyncActual.linkSync(target, link)
							vi.mocked(fs.realpath).mockImplementationOnce(async () => link)
						}
					},
				},
			),
		).rejects.toThrow(ConfinedPathEscapeError)
		expect(fsSyncActual.existsSync(link)).toBe(false)
		expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ written: "payload" })
	})

	// Each field of the recorded identity is a separate way a peer can prove the file under the
	// escaped name is not this write's. One case per field, each differing in that field only, so
	// no case can pass because a second field happens to disagree as well.
	test("leaves the file alone when any single recorded identity field differs", async () => {
		const outside = path.join(tempDir, "undo-identity-fields")
		await fs.mkdir(outside, { recursive: true })
		const escaped = path.join(outside, "mcp.json")
		const ours = JSON.stringify({ ours: true })
		for (const field of ["dev", "ino", "size", "mtimeMs", "ctimeMs"] as const) {
			fsSyncActual.writeFileSync(escaped, ours)
			const onDisk = fsSyncActual.statSync(escaped, { bigint: true })
			const recorded = {
				dev: onDisk.dev,
				ino: onDisk.ino,
				size: onDisk.size,
				mtimeMs: onDisk.mtimeMs,
				ctimeMs: onDisk.ctimeMs,
			}
			recorded[field] = onDisk[field] + 1n
			await undoEscapedPublish(escaped, Buffer.from(ours), recorded)
			expect({ field, kept: fsSyncActual.existsSync(escaped) }).toEqual({ field, kept: true })
			await fs.unlink(escaped)
		}
	})

	// A stat that will not answer costs the undo its strongest record and must not cost the
	// publish: the log is the only trace left that the identity was unavailable, so it has to name
	// the published file.
	test("logs the lost identity record and still publishes when the confined post-commit stat fails", async () => {
		const scope = path.join(tempDir, "record-fail-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "x.json")
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			await safeWriteJson(
				target,
				{ recorded: true },
				{
					confineTo: scope,
					trace: (event) => {
						if (event.stage === "write-complete") {
							// The identity record is the first thing this write does with the published
							// name after the commit, so the failure lands on the record and nowhere else.
							vi.mocked(fs.stat).mockRejectedValueOnce(
								Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }),
							)
						}
					},
				},
			)
			expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ recorded: true })
			const logged = consoleErrorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join(" | ")
			expect(logged).toContain("Could not record the identity of the published")
			expect(logged).toContain(path.basename(target))
		} finally {
			consoleErrorSpy.mockRestore()
		}
	})

	// An unconstrained write never takes the identity record, so it has no reason to look at the
	// published name after the commit at all. This is the side of the record gate that the
	// confined rows cannot show: the record is scoped to confinement, not run on every publish.
	test("does not look up an identity it will not use when the write is not confined", async () => {
		const scope = path.join(tempDir, "unconfined-record-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "plain.json")
		let statCallsAtCommit = 0
		await safeWriteJson(
			target,
			{ plain: true },
			{
				trace: (event) => {
					if (event.stage === "write-complete") {
						statCallsAtCommit = vi.mocked(fs.stat).mock.calls.length
					}
				},
			},
		)
		const afterCommit = vi
			.mocked(fs.stat)
			.mock.calls.slice(statCallsAtCommit)
			.map((call: unknown[]) => String(call[0]))
		expect(afterCommit).not.toContain(target)
		expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ plain: true })
	})

	// A target whose stat answers ENOENT is the one state _copyTargetMode reports that the caller
	// acts on: it is the difference between a file this write created getting the mode a new file
	// would have had and keeping the staged 0o600. The assertion is on the chmod the code asks for,
	// because the win32 mode bits a stat reports carry only the read-only flag.
	test("gives a created target the new-file mode when its stat answers ENOENT", async () => {
		const scope = path.join(tempDir, "absent-target-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "new.json")
		const umaskSpy = vi.spyOn(process, "umask").mockReturnValue(0o022)
		const expectedMode = process.platform === "win32" ? 0o666 : 0o644
		try {
			vi.mocked(fs.chmod).mockClear()
			await safeWriteJson(target, { created: true })
			const chmodCalls = vi
				.mocked(fs.chmod)
				.mock.calls.map((call: unknown[]) => [String(call[0]), Number(call[1])])
			// Anchored on the resolved name for the same reason as the widening row above: the two
			// spellings name one file, and the claim is about the file.
			expect(chmodCalls).toContainEqual([await fsPromisesActuals.realpath!(target), expectedMode])
			expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ created: true })
		} finally {
			umaskSpy.mockRestore()
		}
	})

	// A stat failure with no code at all is not a mode read this write can explain: it falls
	// through to the staged file's own mode without logging the could-not-read-mode line, which is
	// the log the neighbour row pins. Logging it unconditionally would put a claim about the
	// target's permissions on the record for a failure that named no permission at all.
	test("does not log a target mode failure that carries no error code", async () => {
		await fsPromisesActuals.writeFile!(currentTestFilePath, JSON.stringify({ before: true }))
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			vi.mocked(fs.stat).mockImplementationOnce(async () => {
				throw new Error("a stat that reports no error code")
			})
			await safeWriteJson(currentTestFilePath, { after: true })
			expect(await readFileContent(currentTestFilePath)).toEqual({ after: true })
			const logged = consoleErrorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join(" | ")
			expect(logged).not.toContain("Could not read the mode of")
		} finally {
			consoleErrorSpy.mockRestore()
		}
	})

	// The widening on line 556 is the difference between a file this write created and a file it
	// replaced: the first gets the mode a new file would have had, the second keeps the mode
	// _copyTargetMode copied onto the staged bytes. A write onto a target that was already there
	// must therefore touch no permission on the published name at all, which is the half of the
	// gate the created-target rows cannot show.
	test("leaves a target that was already there without a permission change of its own", async () => {
		const scope = path.join(tempDir, "existing-mode-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "already.json")
		await fs.writeFile(target, JSON.stringify({ before: true }))
		const umaskSpy = vi.spyOn(process, "umask").mockReturnValue(0o022)
		try {
			vi.mocked(fs.chmod).mockClear()
			await safeWriteJson(target, { after: true })
			const chmodded = vi.mocked(fs.chmod).mock.calls.map((call: unknown[]) => String(call[0]))
			expect(chmodded).not.toContain(target)
			expect(chmodded.length).toBeGreaterThan(0)
			expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ after: true })
		} finally {
			umaskSpy.mockRestore()
		}
	})

	// A stat that answers ENOTDIR is the other spelling of "there is no mode to inherit": the
	// target's ancestor turned into a file between the check and the commit, so nothing is
	// published yet and the staged 0o600 is still the right floor while the bytes are only ours.
	// The row arms the failure on the target's own lookup and leaves every other lookup with the
	// real filesystem, because the recovery pass and the lock look at the same spelling first.
	test("treats a target whose lookup answers ENOTDIR as one this write created", async () => {
		const scope = path.join(tempDir, "enotdir-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "new-after-enotdir.json")
		const umaskSpy = vi.spyOn(process, "umask").mockReturnValue(0o022)
		const expectedMode = process.platform === "win32" ? 0o666 : 0o644
		// Armed on the name the writer looks at, which is the resolved one wherever the tmpdir
		// carries an 8.3 alias: the file, not its spelling, is what this row names.
		const resolvedTarget = path.join(await fsPromisesActuals.realpath!(scope), path.basename(target))
		let failed = false
		try {
			vi.mocked(fs.chmod).mockClear()
			vi.mocked(fs.stat).mockImplementation(async (path: unknown) => {
				if (!failed && String(path) === resolvedTarget) {
					failed = true
					throw Object.assign(new Error("ENOTDIR: not a directory"), { code: "ENOTDIR" })
				}
				return await fsPromisesActuals.stat!(path as Parameters<typeof fs.stat>[0])
			})
			await safeWriteJson(target, { created: true })
			const chmodCalls = vi
				.mocked(fs.chmod)
				.mock.calls.map((call: unknown[]) => [String(call[0]), Number(call[1])])
			expect(failed).toBe(true)
			expect(chmodCalls).toContainEqual([resolvedTarget, expectedMode])
			expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ created: true })
		} finally {
			vi.mocked(fs.stat).mockRestore()
			umaskSpy.mockRestore()
		}
	})

	// The widening is best effort: when it fails the content is still published and durable, and
	// the only trace left is the log that names the file and the mode this write could not apply.
	// That log is the row's subject, because a silent permission miss would leave a reader
	// believing a new file carried the creation mask's mode.
	test("logs the mode it could not apply and still publishes when the widening chmod fails", async () => {
		const scope = path.join(tempDir, "widen-fail-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "widened.json")
		const expectedMode = process.platform === "win32" ? 0o666 : 0o644
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			// The failure is armed on the name the writer widens, which is the resolved one on a
			// machine whose tmpdir answers in 8.3 short form; the claim is about this file.
			const resolvedTarget = path.join(await fsPromisesActuals.realpath!(scope), path.basename(target))
			vi.mocked(fs.chmod).mockImplementation(async (path: unknown, mode: unknown) => {
				if (String(path) === resolvedTarget) {
					throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
				}
				return await fsPromisesActuals.chmod!(path as Parameters<typeof fs.chmod>[0], Number(mode))
			})
			await safeWriteJson(target, { widened: true })
			expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ widened: true })
			const logged = consoleErrorSpy.mock.calls.map((call: unknown[]) => String(call[0])).join(" | ")
			expect(logged).toContain("but could not apply the mode a new file would have had")
			expect(logged).toContain("(" + expectedMode.toString(8) + ")")
			expect(logged).toContain(path.basename(target))
		} finally {
			vi.mocked(fs.chmod).mockRestore()
			consoleErrorSpy.mockRestore()
		}
	})

	// The outer teardown re-check needs its own row. The post-commit re-check at the publish site
	// undoes an escaped publish on the spot; the catch further down runs when the escape surfaces
	// there instead - here because the trace hook reports the failure right after the commit - and
	// there the undo is conditional on the commit having landed, because a pre-commit failure has
	// published nothing and a byte-identical file at the escaped name belongs to somebody else.
	test("undoes the committed publish when the escape surfaces in the teardown re-check", async () => {
		const scope = path.join(tempDir, "teardown-undo-scope")
		await fs.mkdir(scope)
		const target = path.join(scope, "mcp.json")
		const link = path.join(tempDir, "teardown-undo-link.json")
		await expect(
			safeWriteJson(
				target,
				{ written: "payload" },
				{
					confineTo: scope,
					trace: (event) => {
						if (event.stage === "write-complete") {
							// A second name for the inode the commit landed on, and the spelling the
							// teardown re-check is about to resolve. The hook then fails the write itself,
							// so the escape verdict comes from the teardown and not from the publish site.
							fsSyncActual.linkSync(target, link)
							vi.mocked(fs.realpath).mockImplementationOnce(async () => link)
							throw new Error("a hook that fails the write after the commit landed")
						}
					},
				},
			),
		).rejects.toThrow(ConfinedPathEscapeError)
		expect(fsSyncActual.existsSync(link)).toBe(false)
		expect(JSON.parse(fsSyncActual.readFileSync(target, "utf8"))).toEqual({ written: "payload" })
	})
	// 4779349395: the teardown's second undo and the publish site's undo ask the same question
	// about the same name, and the comment there claims the second one answers no. It does not
	// always: once the publish site has undone and restored, the file at the name is the one the
	// restore put back, and a restore of content that happens to equal what this write staged
	// still matches this write's bytes. Only the recorded identity has been stopping the second
	// undo from deleting the file the first one restored, and an identity record is a best
	// effort: this row fails it on purpose, which is the shape the comment describes as safe.
	test("keeps the file the publish site restored when the teardown asks the same name again", async () => {
		const projectDir = path.join(tempDir, "double-undo-project")
		const ancestor = path.join(projectDir, "settings")
		await fs.mkdir(ancestor, { recursive: true })
		const target = path.join(ancestor, "mcp.json")
		const payload = { written: "payload" }
		await fs.writeFile(target, JSON.stringify(payload))
		const swappedIn = path.join(tempDir, "double-undo-elsewhere", "settings")
		await fs.mkdir(swappedIn, { recursive: true })
		const outsideFile = path.join(swappedIn, "mcp.json")
		// The outside file already holds exactly what this write is about to stage: the same
		// payload written here before the ancestor moved. It is the case where the second undo
		// cannot tell the restored file from this write's own, because the bytes do match.
		fsSyncActual.writeFileSync(outsideFile, JSON.stringify(payload))
		let armed = false
		let identitySuppressed = false
		const statMock = vi.mocked(fs.stat)
		statMock.mockImplementation(async (filePath, options) => {
			const wantsBigint = Boolean(options && (options as { bigint?: boolean }).bigint)
			if (armed && wantsBigint) {
				armed = false
				identitySuppressed = true
				throw Object.assign(new Error("EIO: i/o error, identity record"), { code: "EIO" })
			}
			return fsPromisesActuals.stat!(filePath, options)
		})
		try {
			await expect(
				safeWriteJson(target, payload, {
					confineTo: projectDir,
					merge: () => {
						swapAncestorAfterTheCheck(ancestor, swappedIn)
						return payload
					},
					trace: (event) => {
						if (event.stage === "write-complete") {
							armed = true
						}
					},
				}),
			).rejects.toBeInstanceOf(ConfinedPathEscapeError)
			// The record is taken right after the write-complete trace, so the armed failure is
			// that one and not some later lookup: without this the row would pass on a shape it
			// never entered.
			expect(identitySuppressed).toBe(true)
			expect(fsSyncActual.existsSync(outsideFile)).toBe(true)
			expect(JSON.parse(fsSyncActual.readFileSync(outsideFile, "utf8"))).toEqual(payload)
		} finally {
			statMock.mockRestore()
		}
	})

	it("refuses to publish a captured target whose own key is not the key it holds", async () => {
		// The kept-changing check compares two derivations of the path the caller named, so an alias that moves to
		// a different referent and back while the lock is held passes both of them: the pre-lock key, the
		// re-derivation and the last check all report the alias's own key, while the publish target resolved in
		// between still names the other file. The write would then rename onto a file whose lock it never took.
		const aliasPath = path.join(tempDir, "alias-spelling.json")
		const referentPath = path.join(tempDir, "referent.json")
		await fs.writeFile(aliasPath, JSON.stringify({ heldByAlias: true }), "utf8")
		await fs.writeFile(referentPath, JSON.stringify({ heldByReferent: true }), "utf8")
		type RealpathFn = (typeof fs)["realpath"]
		const realpathMock = vi.mocked(fs.realpath)
		const delegate = realpathMock.getMockImplementation() as RealpathFn | undefined
		const handBack = async (args: Parameters<RealpathFn>): Promise<string> =>
			String(delegate ? await delegate(...args) : await fsPromisesActuals.realpath!(...args))
		// The script keys on the name the writer resolves, so it has to recognise both
		// spellings of this one file: the name the caller handed the writer, and the canonical
		// name a realpath look on it answers back.
		const canonicalAlias = await fsPromisesActuals.realpath!(aliasPath)
		let aliasLooks = 0
		realpathMock.mockImplementation(async (...args: Parameters<RealpathFn>) => {
			if (args[0] === aliasPath || args[0] === canonicalAlias) {
				aliasLooks += 1
				// Look 3 is the publish-target resolution under the lock: the alias names the referent for that
				// one look and is back to its own spelling for every look before it and after it.
				if (aliasLooks === 3) {
					return referentPath
				}
			}
			return handBack(args)
		})
		try {
			await expect(safeWriteJson(aliasPath, { written: true })).rejects.toThrow(
				/captured target .* is not locked under/,
			)
		} finally {
			realpathMock.mockImplementation(
				delegate ??
					(async (lookup: Parameters<RealpathFn>[0]) => String(await fsPromisesActuals.realpath!(lookup))),
			)
		}
		expect(JSON.parse(fsSyncActual.readFileSync(aliasPath, "utf8"))).toEqual({ heldByAlias: true })
		expect(JSON.parse(fsSyncActual.readFileSync(referentPath, "utf8"))).toEqual({ heldByReferent: true })
		expect(fsSyncActual.readdirSync(tempDir).filter((name: string) => name.includes(".tmp"))).toEqual([])
	})

	it("publishes a target whose key is the key the write holds", async () => {
		// The refusal above has to be a refusal of one shape and not of every write: an ordinary target that
		// resolves to the same key the lock was taken under still publishes.
		const plainPath = path.join(tempDir, "plain-target.json")
		await fs.writeFile(plainPath, JSON.stringify({ before: true }), "utf8")
		await safeWriteJson(plainPath, { after: true })
		expect(JSON.parse(fsSyncActual.readFileSync(plainPath, "utf8"))).toEqual({ after: true })
	})
})
