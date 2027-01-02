import * as fs from "fs"
import * as path from "path"
import * as os from "node:os"
import { Writable } from "node:stream"
import { vi, describe, it, expect, beforeEach, afterEach, type MockInstance } from "vitest"

import { clearAllMocks, restoreGlobals } from "../../../test-utils/reset"
import { OutputInterceptor } from "../OutputInterceptor"

// Mock filesystem operations
vi.mock("fs", () => ({
	default: {
		existsSync: vi.fn(),
		mkdirSync: vi.fn(),
		createWriteStream: vi.fn(),
		promises: {
			rename: vi.fn(),
			readdir: vi.fn(),
			unlink: vi.fn(),
		},
	},
	existsSync: vi.fn(),
	mkdirSync: vi.fn(),
	createWriteStream: vi.fn(),
	promises: {
		rename: vi.fn(),
		link: vi.fn(),
		readdir: vi.fn(),
		unlink: vi.fn(),
	},
}))

describe("OutputInterceptor", () => {
	let writeSpy: MockInstance<Writable["write"]>
	let endSpy: MockInstance<Writable["end"]>
	let storageDir: string

	beforeEach(() => {
		clearAllMocks()

		storageDir = path.normalize("/tmp/test-storage")

		const stream = new Writable({ write: (_data, _encoding, callback) => callback() })
		writeSpy = vi.spyOn(stream, "write")
		endSpy = vi.spyOn(stream, "end")
		vi.mocked(fs.existsSync).mockReturnValue(true)
		// Match Node's writable-stream behavior without allocating a file for each buffer test.
		vi.mocked(fs.createWriteStream).mockReturnValue(stream as fs.WriteStream)
	})

	afterEach(() => {
		restoreGlobals()
	})

	describe("Buffering behavior", () => {
		it("should keep small output in memory without spilling to disk", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small", // 5KB
			})

			const smallOutput = "Hello World\n"
			interceptor.write(smallOutput)

			expect(interceptor.hasSpilledToDisk()).toBe(false)
			expect(fs.createWriteStream).not.toHaveBeenCalled()

			const result = await interceptor.finalize()
			expect(result.preview).toBe(smallOutput)
			expect(result.truncated).toBe(false)
			expect(result.artifactPath).toBe(null)
			expect(result.totalBytes).toBe(Buffer.byteLength(smallOutput, "utf8"))
		})

		it("should spill to disk when output exceeds threshold", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small", // 5KB = 5120 bytes
			})

			// Write enough data to exceed 5KB threshold
			const chunk = "x".repeat(2 * 1024) // 2KB chunk
			interceptor.write(chunk) // 2KB - should stay in memory
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			interceptor.write(chunk) // 4KB - should stay in memory
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			interceptor.write(chunk) // 6KB - should trigger spill
			expect(interceptor.hasSpilledToDisk()).toBe(true)
			expect(fs.createWriteStream).toHaveBeenCalledWith(path.join(storageDir, "cmd-12345.txt"), { flags: "wx" })
			expect(writeSpy).toHaveBeenCalled()
		})

		it("should truncate preview after spilling to disk using head/tail split", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small", // 5KB
			})

			// Write data that exceeds threshold
			const chunk = "x".repeat(6000)
			interceptor.write(chunk)

			expect(interceptor.hasSpilledToDisk()).toBe(true)

			const result = await interceptor.finalize()
			expect(result.truncated).toBe(true)
			expect(result.artifactPath).toBe(path.join(storageDir, "cmd-12345.txt"))
			// Preview is head (1024) + omission indicator + tail (1024)
			// The omission indicator adds some extra bytes
			expect(result.preview).toContain("[...")
			expect(result.preview).toContain("bytes omitted...]")
		})

		it("should write subsequent chunks directly to disk after spilling", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			const largeChunk = "x".repeat(6000)
			interceptor.write(largeChunk)
			expect(interceptor.hasSpilledToDisk()).toBe(true)

			// Clear mock to track next write
			writeSpy.mockClear()

			// Write another chunk - should go directly to disk
			const nextChunk = "y".repeat(1000)
			interceptor.write(nextChunk)

			expect(writeSpy).toHaveBeenCalledWith(nextChunk)
		})
	})

	describe("Threshold settings", () => {
		it("should handle small (5KB) threshold correctly", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Write exactly 5KB
			interceptor.write("x".repeat(5 * 1024))
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			// Write more to exceed 5KB
			interceptor.write("x")
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})

		it("should handle medium (10KB) threshold correctly", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "medium",
			})

			// Write exactly 10KB
			interceptor.write("x".repeat(10 * 1024))
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			// Write more to exceed 10KB
			interceptor.write("x")
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})

		it("should handle large (20KB) threshold correctly", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "large",
			})

			// Write exactly 20KB
			interceptor.write("x".repeat(20 * 1024))
			expect(interceptor.hasSpilledToDisk()).toBe(false)

			// Write more to exceed 20KB
			interceptor.write("x")
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})
	})

	describe("Artifact creation", () => {
		it("should create directory if it doesn't exist", () => {
			vi.mocked(fs.existsSync).mockReturnValue(false)

			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			interceptor.write("x".repeat(6000))

			expect(fs.mkdirSync).toHaveBeenCalledWith(storageDir)
		})

		it("should create artifact file with correct naming pattern", () => {
			const executionId = "1706119234567"
			const interceptor = new OutputInterceptor({
				executionId,
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			interceptor.write("x".repeat(6000))

			expect(fs.createWriteStream).toHaveBeenCalledWith(path.join(storageDir, `cmd-${executionId}.txt`), {
				flags: "wx",
			})
		})

		it("should write head and tail buffers to artifact when spilling", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120 bytes, so head=2560, tail=2560
			})

			const fullOutput = "x".repeat(10000)
			interceptor.write(fullOutput)

			// The write stream should receive the head buffer content first
			// (spillToDisk writes head + tail that existed at spill time)
			expect(writeSpy).toHaveBeenCalled()
			// Verify that we're writing to disk
			expect(interceptor.hasSpilledToDisk()).toBe(true)
		})

		it("should get artifact path from getArtifactPath() method", () => {
			const executionId = "12345"
			const interceptor = new OutputInterceptor({
				executionId,
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			const expectedPath = path.join(storageDir, `cmd-${executionId}.txt`)
			expect(interceptor.getArtifactPath()).toBe(expectedPath)
		})
	})

	it("keeps complete UTF-8 characters and accurate omission counts at both preview edges", async () => {
		const interceptor = new OutputInterceptor({
			executionId: "12345",
			taskId: "task-1",
			command: "test",
			storageDir,
			previewSize: "small",
		})
		const emoji = String.fromCodePoint(0x1f642)
		const head = "a".repeat(2559)
		const tail = "b".repeat(2557)
		const dropped = emoji + "middle" + emoji
		interceptor.write(head + dropped + tail)
		interceptor.write("z")
		const result = await interceptor.finalize()
		expect(result.preview).toBe(head + "\n[..." + Buffer.byteLength(dropped) + " bytes omitted...]\n" + tail + "z")
		expect(result.totalBytes).toBe(Buffer.byteLength(head + dropped + tail + "z"))
	})

	it("evicts complete UTF-8 characters when an incremental write rolls the preview tail", async () => {
		const interceptor = new OutputInterceptor({
			executionId: "12345",
			taskId: "task-1",
			command: "test",
			storageDir,
			previewSize: "small",
		})
		const head = "a".repeat(2560)
		const tail = "b".repeat(2556)
		interceptor.write(head + String.fromCodePoint(0x1f642) + tail)
		interceptor.write("z")
		const result = await interceptor.finalize()
		expect(result.preview).toBe(head + "\n[...4 bytes omitted...]\n" + tail + "z")
	})

	it.each([false, true, "failed", "replaced", "locked", "unknown", "busy", "retryRename", "ownerChanged"] as const)(
		"closes the staged capture before recovery (discard: %s)",
		async (discard) => {
			const realFs = await vi.importActual<typeof fs>("fs")
			const folder = await realFs.promises.mkdtemp(path.join(os.tmpdir(), "zoo-command-interrupted-"))
			try {
				vi.mocked(fs.promises.rename).mockReset()
				vi.mocked(fs.promises.link).mockReset()
				const interceptor = new OutputInterceptor({
					executionId: "123",
					taskId: "task",
					command: "test",
					storageDir: folder,
					stageOutput: true,
					previewSize: "small",
				})
				vi.mocked(fs.existsSync).mockReturnValueOnce(true)
				if (discard === "failed") vi.mocked(fs.promises.rename).mockRejectedValueOnce(new Error("denied"))
				else if (discard === "locked" || discard === "retryRename" || discard === "ownerChanged") {
					vi.mocked(fs.promises.rename).mockRejectedValueOnce(
						Object.assign(new Error("busy"), { code: "EBUSY" }),
					)
					if (discard === "locked") {
						vi.mocked(fs.promises.link).mockImplementationOnce(realFs.promises.link)
						vi.mocked(fs.promises.unlink).mockImplementationOnce(realFs.promises.unlink)
					} else {
						vi.mocked(fs.promises.link).mockRejectedValueOnce(
							Object.assign(new Error("unsupported"), { code: "EPERM" }),
						)
						if (discard === "retryRename")
							vi.mocked(fs.promises.rename).mockImplementationOnce(realFs.promises.rename)
					}
				} else if (discard && discard !== "unknown" && discard !== "busy")
					vi.mocked(fs.promises.unlink).mockImplementationOnce(realFs.promises.unlink)
				else vi.mocked(fs.promises.rename).mockImplementationOnce(realFs.promises.rename)
				vi.mocked(fs.createWriteStream).mockImplementationOnce(realFs.createWriteStream)
				const output = "z".repeat(60000)
				interceptor.write(output)
				let confirm!: (owned: boolean) => void
				const ownership = new Promise<boolean>((resolve) => {
					confirm = resolve
				})
				const check = vi.fn(() => ownership)
				const retry = vi
					.fn<() => Promise<boolean | undefined>>()
					.mockResolvedValueOnce(undefined)
					.mockResolvedValueOnce(true)
				const ownerCheck = vi
					.fn<() => Promise<boolean>>()
					.mockResolvedValueOnce(true)
					.mockResolvedValueOnce(true)
					.mockResolvedValueOnce(discard !== "ownerChanged")
				const capture = interceptor.finalize(
					discard === true,
					discard === "retryRename" || discard === "ownerChanged"
						? ownerCheck
						: discard === "busy"
							? retry
							: discard === "unknown"
								? async () => undefined
								: discard === "replaced"
									? check
									: undefined,
				)
				if (discard === "replaced") {
					try {
						await vi.waitFor(() => expect(check).toHaveBeenCalledOnce())
						expect((await realFs.promises.readdir(folder)).some((file) => file.endsWith(".ready"))).toBe(
							false,
						)
					} finally {
						confirm(false)
					}
				}
				const result = await capture
				if (discard === "ownerChanged") {
					expect(ownerCheck).toHaveBeenCalledTimes(3)
					expect(result.artifactPath).toBeNull()
					const entries = await realFs.promises.readdir(folder)
					expect(entries).toHaveLength(1)
					expect(entries[0]).toMatch(/\.partial$/)
					expect(await realFs.promises.readFile(path.join(folder, entries[0]), "utf8")).toBe(output)
				} else if (discard === "unknown") {
					expect(result.artifactPath).toBeNull()
					expect(interceptor.getArtifactPath()).toBeNull()
					const files = await realFs.promises.readdir(folder)
					expect(files).toHaveLength(1)
					expect(files[0]).toMatch(/\.partial$/)
					expect(await realFs.promises.readFile(path.join(folder, files[0]), "utf8")).toBe(output)
					expect((await interceptor.finalize()).artifactPath).toBeNull()
					vi.mocked(fs.promises.rename).mockImplementationOnce(realFs.promises.rename)
					const recheck = vi.fn(async () => true)
					const retried = await interceptor.finalize(false, recheck)
					expect(recheck).toHaveBeenCalledOnce()
					expect(retried.artifactPath).toMatch(/\.ready$/)
					expect(await realFs.promises.readFile(retried.artifactPath!, "utf8")).toBe(output)
				} else if (discard === "failed") {
					expect(result.artifactPath).toBeNull()
					expect(result.truncated).toBe(true)
					expect(interceptor.getArtifactPath()).toBeNull()
				} else if (discard && discard !== "locked" && discard !== "busy" && discard !== "retryRename") {
					expect(result.artifactPath).toBeNull()
					expect(await realFs.promises.readdir(folder)).toEqual([])
				} else {
					if (discard === "busy") expect(retry).toHaveBeenCalledTimes(2)
					if (discard === "retryRename") expect(ownerCheck).toHaveBeenCalledTimes(3)
					expect(result.artifactPath).toMatch(/\.ready$/)
					expect((await interceptor.finalize()).artifactPath).toBe(result.artifactPath)
					expect(interceptor.getArtifactPath()).toEqual(result.artifactPath)
					expect(await realFs.promises.readFile(result.artifactPath!, "utf8")).toBe(output)
					expect(await realFs.promises.readdir(folder)).toEqual([path.basename(result.artifactPath!)])
				}
			} finally {
				await realFs.promises.rm(folder, { recursive: true, force: true })
			}
		},
	)

	it("leaves an existing legacy artifact alone when an execution ID repeats", async () => {
		const realFs = await vi.importActual<typeof fs>("fs")
		const folder = await realFs.promises.mkdtemp(path.join(os.tmpdir(), "zoo-output-duplicate-"))
		const original = path.join(folder, "cmd-321.txt")
		const error = vi.spyOn(console, "warn").mockImplementation(() => {})
		try {
			await realFs.promises.writeFile(original, "earlier result")
			const interceptor = new OutputInterceptor({
				executionId: "321",
				taskId: "task",
				command: "test",
				storageDir: folder,
				previewSize: "small",
			})
			vi.mocked(fs.existsSync).mockReturnValueOnce(true)
			vi.mocked(fs.createWriteStream).mockImplementationOnce(realFs.createWriteStream)
			interceptor.write("b".repeat(60000))
			const result = await interceptor.finalize()
			expect(result.artifactPath).toBeNull()
			expect(result.truncated).toBe(true)
			expect(await realFs.promises.readFile(original, "utf8")).toBe("earlier result")
		} finally {
			error.mockRestore()
			await realFs.promises.rm(folder, { recursive: true, force: true })
		}
	})
	it("keeps the preview without recreating a deleted task directory on the first spill", async () => {
		const realFs = await vi.importActual<typeof fs>("fs")
		const base = await realFs.promises.mkdtemp(path.join(os.tmpdir(), "zoo-output-late-"))
		const task = path.join(base, "deleted")
		const interceptor = new OutputInterceptor({
			executionId: "123",
			taskId: "task",
			command: "test",
			storageDir: path.join(task, "command-output"),
			previewSize: "small",
		})
		vi.mocked(fs.existsSync).mockReturnValueOnce(false)
		vi.mocked(fs.mkdirSync).mockImplementationOnce((directory, options) => realFs.mkdirSync(directory, options))
		try {
			interceptor.write("late".repeat(10_000))
			await expect(interceptor.finalize()).resolves.toMatchObject({ artifactPath: null, totalBytes: 40_000 })
			await expect(realFs.promises.stat(task)).rejects.toMatchObject({ code: "ENOENT" })
		} finally {
			await realFs.promises.rm(base, { recursive: true, force: true })
		}
	})

	it("ignores late output after finalization without starting a spill stream", async () => {
		const interceptor = new OutputInterceptor({
			executionId: "123",
			taskId: "task",
			command: "test",
			storageDir,
			previewSize: "small",
		})
		interceptor.write("first")
		const result = await interceptor.finalize()
		interceptor.write("late".repeat(10_000))

		expect(await interceptor.finalize()).toEqual(result)
		expect(fs.createWriteStream).not.toHaveBeenCalled()
	})

	describe("failed artifact writes", () => {
		it.each(["create directory", "open stream", "write stream"] as const)(
			"keeps the preview when it cannot %s before command completion",
			async (operation) => {
				const realFs = await vi.importActual<typeof fs>("fs")
				const directory = await realFs.promises.mkdtemp(path.join(os.tmpdir(), "zoo-output-spill-"))
				try {
					const blocker = path.join(directory, "not-a-directory")
					await realFs.promises.writeFile(blocker, "keep this file")
					const outputDir =
						operation === "create directory"
							? path.join(blocker, "output")
							: operation === "write stream"
								? directory
								: blocker
					const interceptor = new OutputInterceptor({
						executionId: "12345",
						taskId: "task-1",
						command: "test",
						storageDir: outputDir,
						previewSize: "small",
					})
					let closed: Promise<void> | undefined
					if (operation === "create directory") {
						vi.mocked(fs.existsSync).mockReturnValueOnce(false)
						vi.mocked(fs.mkdirSync).mockImplementationOnce((directory, options) =>
							realFs.mkdirSync(directory, options),
						)
					} else {
						vi.mocked(fs.createWriteStream).mockImplementationOnce((file) => {
							const stream = realFs.createWriteStream(file)
							closed = new Promise<void>((resolve) => stream.once("close", resolve))
							if (operation === "write stream") {
								vi.mocked(fs.promises.unlink).mockImplementationOnce(realFs.promises.unlink)
								stream.once("open", () => stream.destroy(new Error("Disk became unavailable")))
							}
							return stream
						})
					}
					const output = "head " + "a".repeat(6000)
					expect(() => interceptor.write(output)).not.toThrow()
					await closed
					interceptor.write(" final line")
					const result = await interceptor.finalize()
					expect(result).toMatchObject({
						truncated: true,
						artifactPath: null,
						totalBytes: Buffer.byteLength(output + " final line"),
					})
					expect(result.preview).toContain("head ")
					expect(result.preview.endsWith(" final line")).toBe(true)
					expect(await realFs.promises.readFile(blocker, "utf8")).toBe("keep this file")
					expect(await realFs.promises.readdir(directory)).toEqual(["not-a-directory"])
				} finally {
					await realFs.promises.rm(directory, { recursive: true, force: true })
				}
			},
		)
	})

	describe("finalize() method", () => {
		it("should return preview output for small commands", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "echo hello",
				storageDir,
				previewSize: "small",
			})

			const output = "Hello World\n"
			interceptor.write(output)

			const result = await interceptor.finalize()

			expect(result.preview).toBe(output)
			expect(result.totalBytes).toBe(Buffer.byteLength(output, "utf8"))
			expect(result.artifactPath).toBe(null)
			expect(result.truncated).toBe(false)
		})

		it("should return PersistedCommandOutput for large commands with head/tail preview", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			const largeOutput = "x".repeat(10000)
			interceptor.write(largeOutput)

			const result = await interceptor.finalize()

			expect(result.truncated).toBe(true)
			expect(result.artifactPath).toBe(path.join(storageDir, "cmd-12345.txt"))
			expect(result.totalBytes).toBe(Buffer.byteLength(largeOutput, "utf8"))
			// Preview should contain head + omission indicator + tail
			expect(result.preview).toContain("[...")
			expect(result.preview).toContain("bytes omitted...]")
		})

		it("should close write stream when finalizing", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Trigger spill (must exceed 5KB = 5120 bytes)
			interceptor.write("x".repeat(6000))
			await interceptor.finalize()

			expect(endSpy).toHaveBeenCalled()
		})

		it("should include correct metadata (artifactId, size, truncated flag)", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			// Must exceed 5KB = 5120 bytes to trigger truncation
			const output = "x".repeat(6000)
			interceptor.write(output)

			const result = await interceptor.finalize()

			expect(result).toHaveProperty("preview")
			expect(result).toHaveProperty("totalBytes", 6000)
			expect(result).toHaveProperty("artifactPath")
			expect(result).toHaveProperty("truncated", true)
			expect(result.artifactPath).toMatch(/cmd-12345\.txt$/)
		})
	})

	describe("Cleanup methods", () => {
		it("should clean up all artifacts in directory", async () => {
			const mockFiles = ["cmd-12345.txt", "cmd-67890.txt", "other-file.txt", "cmd-11111.txt"]
			vi.mocked(fs.promises.readdir).mockResolvedValue(
				mockFiles as unknown as Awaited<ReturnType<typeof fs.promises.readdir>>,
			)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			await OutputInterceptor.cleanup(storageDir)

			expect(fs.promises.readdir).toHaveBeenCalledWith(storageDir)
			expect(fs.promises.unlink).toHaveBeenCalledTimes(3)
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-12345.txt"))
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-67890.txt"))
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-11111.txt"))
			expect(fs.promises.unlink).not.toHaveBeenCalledWith(path.join(storageDir, "other-file.txt"))
		})

		it("should handle cleanup when directory doesn't exist", async () => {
			vi.mocked(fs.promises.readdir).mockRejectedValue(new Error("ENOENT"))

			// Should not throw
			await expect(OutputInterceptor.cleanup(storageDir)).resolves.toBeUndefined()
		})

		it("should clean up specific artifacts by executionIds", async () => {
			const mockFiles = ["cmd-12345.txt", "cmd-67890.txt", "cmd-11111.txt"]
			vi.mocked(fs.promises.readdir).mockResolvedValue(
				mockFiles as unknown as Awaited<ReturnType<typeof fs.promises.readdir>>,
			)
			vi.mocked(fs.promises.unlink).mockResolvedValue(undefined)

			// Keep 12345 and 67890, delete 11111
			const keepIds = new Set(["12345", "67890"])
			await OutputInterceptor.cleanupByIds(storageDir, keepIds)

			expect(fs.promises.unlink).toHaveBeenCalledTimes(1)
			expect(fs.promises.unlink).toHaveBeenCalledWith(path.join(storageDir, "cmd-11111.txt"))
			expect(fs.promises.unlink).not.toHaveBeenCalledWith(path.join(storageDir, "cmd-12345.txt"))
			expect(fs.promises.unlink).not.toHaveBeenCalledWith(path.join(storageDir, "cmd-67890.txt"))
		})

		it("should handle unlink errors gracefully", async () => {
			const mockFiles = ["cmd-12345.txt", "cmd-67890.txt"]
			vi.mocked(fs.promises.readdir).mockResolvedValue(
				mockFiles as unknown as Awaited<ReturnType<typeof fs.promises.readdir>>,
			)
			vi.mocked(fs.promises.unlink).mockRejectedValue(new Error("Permission denied"))

			// Should not throw even if unlink fails
			await expect(OutputInterceptor.cleanup(storageDir)).resolves.toBeUndefined()
		})
	})

	describe("getBufferForUI() method", () => {
		it("should return current buffer for UI updates", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small",
			})

			const output = "Hello World"
			interceptor.write(output)

			expect(interceptor.getBufferForUI()).toBe(output)
		})

		it("should return head + tail buffer after spilling to disk", () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			// Trigger spill
			const largeOutput = "x".repeat(10000)
			interceptor.write(largeOutput)

			const buffer = interceptor.getBufferForUI()
			// Buffer for UI is head + tail (no omission indicator for smooth streaming)
			expect(Buffer.byteLength(buffer, "utf8")).toBeLessThanOrEqual(5120)
		})
	})

	describe("Head/Tail split behavior", () => {
		it("should preserve first 50% and last 50% of output", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			// Create identifiable head and tail content
			const headContent = "HEAD".repeat(750) // 3000 bytes
			const middleContent = "M".repeat(6000) // 6000 bytes (will be omitted)
			const tailContent = "TAIL".repeat(750) // 3000 bytes

			interceptor.write(headContent)
			interceptor.write(middleContent)
			interceptor.write(tailContent)

			const result = await interceptor.finalize()

			// Should start with HEAD content (first 2560 bytes of head budget)
			expect(result.preview.startsWith("HEAD")).toBe(true)
			// Should end with TAIL content (last 2560 bytes)
			expect(result.preview.endsWith("TAIL")).toBe(true)
			// Should have omission indicator
			expect(result.preview).toContain("[...")
			expect(result.preview).toContain("bytes omitted...]")
		})

		it("should not add omission indicator when output fits in budget", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB
			})

			const smallOutput = "Hello World\n"
			interceptor.write(smallOutput)

			const result = await interceptor.finalize()

			// No omission indicator for small output
			expect(result.preview).toBe(smallOutput)
			expect(result.preview).not.toContain("[...")
		})

		it("should handle output that exactly fills head budget", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560
			})

			// Write exactly 2560 bytes (head budget)
			const exactHeadContent = "x".repeat(2560)
			interceptor.write(exactHeadContent)

			const result = await interceptor.finalize()

			// Should fit entirely in head, no truncation
			expect(result.preview).toBe(exactHeadContent)
			expect(result.truncated).toBe(false)
		})

		it("should split single large chunk across head and tail", async () => {
			const interceptor = new OutputInterceptor({
				executionId: "12345",
				taskId: "task-1",
				command: "test",
				storageDir,
				previewSize: "small", // 5KB = 5120, head=2560, tail=2560
			})

			// Write a single chunk larger than preview budget
			// First 2560 chars go to head, last 2560 chars go to tail
			const content = "A".repeat(2560) + "B".repeat(4000) + "C".repeat(2560)
			interceptor.write(content)

			const result = await interceptor.finalize()

			// Head should have A's
			expect(result.preview.startsWith("A")).toBe(true)
			// Tail should have C's
			expect(result.preview.endsWith("C")).toBe(true)
			// Should have omission indicator
			expect(result.preview).toContain("[...")
		})
	})
})
