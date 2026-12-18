// npx vitest services/code-index/processors/__tests__/scanner.spec.ts

import { createHash } from "crypto"
import { DirectoryScanner } from "../scanner"
import { ProviderPacerRegistry } from "../../provider-pacer"
import { stat } from "fs/promises"

vi.mock("../../../../i18n", () => ({
	t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
}))

// Mock TelemetryService
vi.mock("../../../../../packages/telemetry/src/TelemetryService", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vi.fn(),
		},
	},
}))

vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn(),
		writeFile: vi.fn(),
		mkdir: vi.fn(),
		access: vi.fn(),
		rename: vi.fn(),
		constants: {},
	},
	stat: vi.fn(),
}))

// Create a simple mock for vscode since we can't access the real one
vi.mock("vscode", () => ({
	workspace: {
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
		getWorkspaceFolder: vi.fn().mockReturnValue({
			uri: {
				fsPath: "/mock/workspace",
			},
		}),
		fs: {
			readFile: vi.fn().mockResolvedValue(Buffer.from("test content")),
		},
	},
	Uri: {
		file: vi.fn().mockImplementation((path) => {
			return path
		}),
	},
	window: {
		activeTextEditor: {
			document: {
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		},
	},
}))

vi.mock("../../../../core/ignore/RooIgnoreController")
vi.mock("ignore")

// Override the Jest-based mock with a vitest-compatible version
vi.mock("../../../glob/list-files", () => ({
	listFiles: vi.fn(),
}))

describe("DirectoryScanner", () => {
	afterEach(() => vi.useRealTimers())

	let scanner: DirectoryScanner
	let mockEmbedder: any
	let mockVectorStore: any
	let mockCodeParser: any
	let mockCacheManager: any
	let mockIgnoreInstance: any
	let mockStats: any

	beforeEach(async () => {
		mockEmbedder = {
			createEmbeddings: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] }),
			embedderInfo: { name: "mock-embedder", dimensions: 384 },
			rateLimitScope: "openai:1",
		}
		mockVectorStore = {
			upsertPoints: vi.fn().mockResolvedValue(undefined),
			deletePointsByFilePath: vi.fn().mockResolvedValue(undefined),
			deletePointsByMultipleFilePaths: vi.fn().mockResolvedValue(undefined),
			initialize: vi.fn().mockResolvedValue(true),
			search: vi.fn().mockResolvedValue([]),
			clearCollection: vi.fn().mockResolvedValue(undefined),
			deleteCollection: vi.fn().mockResolvedValue(undefined),
			collectionExists: vi.fn().mockResolvedValue(true),
		}
		mockCodeParser = {
			parseFile: vi.fn().mockResolvedValue([]),
		}
		mockCacheManager = {
			getHash: vi.fn().mockReturnValue(undefined),
			getAllHashes: vi.fn().mockReturnValue({}),
			updateHash: vi.fn().mockResolvedValue(undefined),
			deleteHash: vi.fn().mockResolvedValue(undefined),
			initialize: vi.fn().mockResolvedValue(undefined),
			clearCacheFile: vi.fn().mockResolvedValue(undefined),
		}
		mockIgnoreInstance = {
			ignores: vi.fn().mockReturnValue(false),
		}

		scanner = new DirectoryScanner(
			mockEmbedder,
			mockVectorStore,
			mockCodeParser,
			mockCacheManager,
			mockIgnoreInstance,
		)

		// Mock default implementations - create proper Stats object
		mockStats = {
			size: 1024,
			isFile: () => true,
			isDirectory: () => false,
			isBlockDevice: () => false,
			isCharacterDevice: () => false,
			isSymbolicLink: () => false,
			isFIFO: () => false,
			isSocket: () => false,
			dev: 0,
			ino: 0,
			mode: 0,
			nlink: 0,
			uid: 0,
			gid: 0,
			rdev: 0,
			blksize: 0,
			blocks: 0,
			atimeMs: 0,
			mtimeMs: 0,
			ctimeMs: 0,
			birthtimeMs: 0,
			atime: new Date(),
			mtime: new Date(),
			ctime: new Date(),
			birthtime: new Date(),
			atimeNs: BigInt(0),
			mtimeNs: BigInt(0),
			ctimeNs: BigInt(0),
			birthtimeNs: BigInt(0),
		}
		vi.mocked(stat).mockResolvedValue(mockStats)

		// Get and mock the listFiles function
		const { listFiles } = await import("../../../glob/list-files")
		vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js"], false])
	})

	describe("scanDirectory", () => {
		it("should skip files larger than MAX_FILE_SIZE_BYTES", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])

			// Create large file mock stats
			const largeFileStats = {
				...mockStats,
				size: 2 * 1024 * 1024, // 2MB > 1MB limit
			}
			vi.mocked(stat).mockResolvedValueOnce(largeFileStats)

			const result = await scanner.scanDirectory("/test")
			expect(result.stats.skipped).toBe(1)
			expect(mockCodeParser.parseFile).not.toHaveBeenCalled()
		})

		it("should parse changed files and return empty codeBlocks array", async () => {
			// Create scanner without embedder to test the non-embedding path
			const scannerNoEmbeddings = new DirectoryScanner(
				null as any, // No embedder
				null as any, // No vector store
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
			)

			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "segment-hash",
				},
			]
			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			const result = await scannerNoEmbeddings.scanDirectory("/test")
			expect(result.stats.processed).toBe(1)
		})

		it("should process embeddings for new/changed files", async () => {
			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "segment-hash",
				},
			]
			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			await scanner.scanDirectory("/test")
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalled()
			expect(mockVectorStore.upsertPoints).toHaveBeenCalled()
		})

		it.each([1, 100])("passes the scan signal to the pacer and retries a 429 (threshold %s)", async (threshold) => {
			const controller = new AbortController()
			const pacers = new ProviderPacerRegistry()
			const run = vi.spyOn(pacers.get("openai:1"), "run")
			const pacedScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				threshold,
				pacers,
			)
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCodeParser.parseFile.mockResolvedValue([
				{ file_path: "test/file1.js", content: "c", start_line: 1, end_line: 2, segmentHash: "s" },
			])
			mockEmbedder.createEmbeddings
				.mockRejectedValueOnce(Object.assign(new Error("limited"), { status: 429, retryAfterMs: 5000 }))
				.mockResolvedValueOnce({ embeddings: [[0.5]] })

			vi.useFakeTimers()
			const pending = pacedScanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
			await vi.advanceTimersByTimeAsync(4999)
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(1)
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(1)
			const result = await pending

			expect(run).toHaveBeenCalledWith(undefined, controller.signal, expect.any(Function))
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(2)
			expect(result.totalBlockCount).toBe(1)
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledExactlyOnceWith([
				{
					id: expect.any(String),
					vector: [0.5],
					payload: expect.objectContaining({ codeChunk: "c", startLine: 1, endLine: 2, segmentHash: "s" }),
				},
			])
		})

		const createRetryScanner = async (threshold: number) => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCodeParser.parseFile.mockResolvedValue([
				{ file_path: "test/file1.js", content: "c", start_line: 1, end_line: 2, segmentHash: "s" },
			])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			return new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				threshold,
				new ProviderPacerRegistry(),
			)
		}

		// Matches the scanner's hash of the mocked vscode.workspace.fs.readFile content.
		const newFileHash = createHash("sha256").update("test content").digest("hex")

		const expectBatchError = (onError: ReturnType<typeof vi.fn>, cause: string) => {
			expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
			expect(onError.mock.calls[0][0].message).toBe(
				`embeddings:scanner.failedToProcessBatchWithError ${JSON.stringify({ maxRetries: 3, errorMessage: cause })}`,
			)
		}

		it("reports an error and keeps the cached hash when batch retries run out", async () => {
			const onError = vi.fn()
			const pacedScanner = await createRetryScanner(100)
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("down"))
			vi.useFakeTimers()
			const pending = pacedScanner.scanDirectory("/test", onError)
			await vi.advanceTimersByTimeAsync(600_000)
			await pending
			expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			expectBatchError(onError, "down")
		})

		it("keeps the cached hash when the point deletion fails", async () => {
			const onError = vi.fn()
			const pacedScanner = await createRetryScanner(100)
			mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValue(new Error("store down"))
			vi.useFakeTimers()
			const pending = pacedScanner.scanDirectory("/test", onError)
			await vi.advanceTimersByTimeAsync(600_000)
			await pending
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(1)
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			expectBatchError(onError, "Failed to delete points for 1 files. Workspace: . store down")
		})

		it("stores the new hash when a batch retry succeeds", async () => {
			const onError = vi.fn()
			const pacedScanner = await createRetryScanner(100)
			mockEmbedder.createEmbeddings
				.mockRejectedValueOnce(new Error("down"))
				.mockResolvedValueOnce({ embeddings: [[0.5]] })
			vi.useFakeTimers()
			const pending = pacedScanner.scanDirectory("/test", onError)
			await vi.advanceTimersByTimeAsync(600_000)
			await pending
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith("test/file1.js", expect.any(String))
			expect(mockCacheManager.updateHash.mock.calls[0][1]).not.toBe("old-hash")
			expect(onError).not.toHaveBeenCalled()
		})

		// Only threshold 100 can reach a deletion, so only it exercises the deletion order.
		it.each([1, 100])(
			"stops during the paced wait without an error and keeps the old points and hash (threshold %s)",
			async (threshold) => {
				const controller = new AbortController()
				const onError = vi.fn()
				const pacedScanner = await createRetryScanner(threshold)
				mockEmbedder.createEmbeddings.mockRejectedValue(
					Object.assign(new Error("limited"), { status: 429, retryAfterMs: 60_000 }),
				)
				vi.useFakeTimers()
				const pending = pacedScanner.scanDirectory("/test", onError, undefined, undefined, controller.signal)
				await vi.advanceTimersByTimeAsync(10)
				controller.abort()
				await vi.advanceTimersByTimeAsync(10_000)
				await pending
				expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(1)
				expect(onError).not.toHaveBeenCalled()
				expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			},
		)

		it("upserts the points and stores the new hash when stopped after the deletion", async () => {
			const controller = new AbortController()
			const onError = vi.fn()
			const pacedScanner = await createRetryScanner(100)
			mockEmbedder.createEmbeddings.mockResolvedValue({ embeddings: [[0.5]] })
			mockVectorStore.deletePointsByMultipleFilePaths.mockImplementation(async () => controller.abort())
			await pacedScanner.scanDirectory("/test", onError, undefined, undefined, controller.signal)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledWith(["test/file1.js"])
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith("test/file1.js", newFileHash)
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
			expect(onError).not.toHaveBeenCalled()
		})

		it("retries the upsert with the same embeddings when stopped after a failed upsert", async () => {
			const controller = new AbortController()
			const onError = vi.fn()
			const pacedScanner = await createRetryScanner(100)
			mockEmbedder.createEmbeddings.mockResolvedValue({ embeddings: [[0.5]] })
			mockVectorStore.upsertPoints.mockImplementationOnce(async () => {
				controller.abort()
				throw new Error("upsert down")
			})
			vi.useFakeTimers()
			const pending = pacedScanner.scanDirectory("/test", onError, undefined, undefined, controller.signal)
			await vi.advanceTimersByTimeAsync(600_000)
			await pending
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(1)
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(2)
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith("test/file1.js", newFileHash)
			expect(onError).not.toHaveBeenCalled()
		})

		it("should clean up a threshold-triggered batch", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				1,
			)
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js"], false])
			mockCodeParser.parseFile.mockResolvedValue([
				{
					file_path: "test/file1.js",
					content: "test content",
					start_line: 1,
					end_line: 5,
					identifier: "test",
					type: "function",
					fileHash: "hash",
					segmentHash: "threshold-segment",
				},
			])

			await thresholdScanner.scanDirectory("/test")

			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(1)
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(1)
		})

		it("should delete points for removed files", async () => {
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			await scanner.scanDirectory("/test")
			expect(mockVectorStore.deletePointsByFilePath).toHaveBeenCalledWith("old/file.js")
			expect(mockCacheManager.deleteHash).toHaveBeenCalledWith("old/file.js")
		})

		it("should filter out files in hidden directories", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			// Mock listFiles to return files including some in hidden directories
			vi.mocked(listFiles).mockResolvedValue([
				[
					"test/file1.js",
					"test/.hidden/file2.js",
					".git/config",
					"src/.next/static/file3.js",
					"normal/file4.js",
				],
				false,
			])

			// Mock parseFile to track which files are actually processed
			const processedFiles: string[] = []
			;(mockCodeParser.parseFile as any).mockImplementation((filePath: string) => {
				processedFiles.push(filePath)
				return []
			})

			await scanner.scanDirectory("/test")

			// Verify that only non-hidden files were processed
			expect(processedFiles).toEqual(["test/file1.js", "normal/file4.js"])
			expect(processedFiles).not.toContain("test/.hidden/file2.js")
			expect(processedFiles).not.toContain(".git/config")
			expect(processedFiles).not.toContain("src/.next/static/file3.js")

			// Verify the stats
			expect(mockCodeParser.parseFile).toHaveBeenCalledTimes(2)
		})

		it("should process markdown files alongside code files", async () => {
			// Create scanner without embedder to test the non-embedding path
			const scannerNoEmbeddings = new DirectoryScanner(
				null as any, // No embedder
				null as any, // No vector store
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
			)

			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/README.md", "test/app.js", "docs/guide.markdown"], false])

			const mockMarkdownBlocks: any[] = [
				{
					file_path: "test/README.md",
					content: "# Introduction\nThis is a comprehensive guide...",
					start_line: 1,
					end_line: 10,
					identifier: "Introduction",
					type: "markdown_header_h1",
					fileHash: "md-hash",
					segmentHash: "md-segment-hash",
				},
			]

			const mockJsBlocks: any[] = [
				{
					file_path: "test/app.js",
					content: "function main() { return 'hello'; }",
					start_line: 1,
					end_line: 3,
					identifier: "main",
					type: "function",
					fileHash: "js-hash",
					segmentHash: "js-segment-hash",
				},
			]

			const mockMarkdownBlocks2: any[] = [
				{
					file_path: "docs/guide.markdown",
					content: "## Getting Started\nFollow these steps...",
					start_line: 1,
					end_line: 8,
					identifier: "Getting Started",
					type: "markdown_header_h2",
					fileHash: "markdown-hash",
					segmentHash: "markdown-segment-hash",
				},
			]

			// Mock parseFile to return different blocks based on file extension
			;(mockCodeParser.parseFile as any).mockImplementation((filePath: string) => {
				if (filePath.endsWith(".md")) {
					return mockMarkdownBlocks
				} else if (filePath.endsWith(".markdown")) {
					return mockMarkdownBlocks2
				} else if (filePath.endsWith(".js")) {
					return mockJsBlocks
				}
				return []
			})

			const result = await scannerNoEmbeddings.scanDirectory("/test")

			// Verify all files were processed
			expect(mockCodeParser.parseFile).toHaveBeenCalledTimes(3)
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/README.md", expect.any(Object))
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("test/app.js", expect.any(Object))
			expect(mockCodeParser.parseFile).toHaveBeenCalledWith("docs/guide.markdown", expect.any(Object))

			// Verify processing still works without codeBlocks accumulation
			expect(result.stats.processed).toBe(3)
		})

		it("should generate unique point IDs for each block from the same file", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/large-doc.md"], false])

			// Mock multiple blocks from the same file with different segmentHash values
			const mockBlocks: any[] = [
				{
					file_path: "test/large-doc.md",
					content: "# Introduction\nThis is the intro section...",
					start_line: 1,
					end_line: 10,
					identifier: "Introduction",
					type: "markdown_header_h1",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-1",
				},
				{
					file_path: "test/large-doc.md",
					content: "## Getting Started\nHere's how to begin...",
					start_line: 11,
					end_line: 20,
					identifier: "Getting Started",
					type: "markdown_header_h2",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-2",
				},
				{
					file_path: "test/large-doc.md",
					content: "## Advanced Topics\nFor advanced users...",
					start_line: 21,
					end_line: 30,
					identifier: "Advanced Topics",
					type: "markdown_header_h2",
					fileHash: "same-file-hash",
					segmentHash: "unique-segment-hash-3",
				},
			]

			;(mockCodeParser.parseFile as any).mockResolvedValue(mockBlocks)

			await scanner.scanDirectory("/test")

			// Verify that upsertPoints was called with unique IDs for each block
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(1)
			const upsertCall = mockVectorStore.upsertPoints.mock.calls[0]
			const points = upsertCall[0]

			// Extract the IDs from the points
			const pointIds = points.map((point: any) => point.id)

			// Verify all IDs are unique
			expect(pointIds).toHaveLength(3)
			expect(new Set(pointIds).size).toBe(3) // All IDs should be unique

			// Verify that each point has the correct payload
			expect(points[0].payload.segmentHash).toBe("unique-segment-hash-1")
			expect(points[1].payload.segmentHash).toBe("unique-segment-hash-2")
			expect(points[2].payload.segmentHash).toBe("unique-segment-hash-3")
		})

		it("should stop processing files when signal is aborted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js", "test/file3.js"], false])

			// Create an already-aborted signal
			const controller = new AbortController()
			controller.abort()

			const result = await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			// No files should have been processed since signal was already aborted
			expect(mockCodeParser.parseFile).not.toHaveBeenCalled()
			expect(result.stats.processed).toBe(0)
		})

		it("should stop processing batches when signal is aborted mid-scan", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([["test/file1.js", "test/file2.js"], false])

			const controller = new AbortController()

			const mockBlocks: any[] = [
				{
					file_path: "test/file1.js",
					content: "function hello() {}",
					start_line: 1,
					end_line: 3,
					identifier: "hello",
					type: "function",
					fileHash: "hash1",
					segmentHash: "seg-hash-1",
				},
			]

			// Abort after first file is parsed
			;(mockCodeParser.parseFile as any).mockImplementation(async () => {
				controller.abort()
				return mockBlocks
			})

			// AbortError should propagate up (the orchestrator handles it in its catch block)
			await expect(
				scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal),
			).rejects.toThrow("Indexing aborted")
		})

		it("should not process deleted files when signal is aborted", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			vi.mocked(listFiles).mockResolvedValue([[], false])

			// Set up cached files that would normally be detected as deleted
			;(mockCacheManager.getAllHashes as any).mockReturnValue({ "old/file.js": "old-hash" })

			// Create an already-aborted signal
			const controller = new AbortController()
			controller.abort()

			await scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)

			// Deleted file cleanup should not have run
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
		})
	})
})
