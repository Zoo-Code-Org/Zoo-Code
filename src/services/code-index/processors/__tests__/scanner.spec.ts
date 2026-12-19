// npx vitest services/code-index/processors/__tests__/scanner.spec.ts

import { DirectoryScanner } from "../scanner"
import { stat } from "fs/promises"
import { createHash } from "crypto"
import { QdrantClient } from "@qdrant/js-client-rest"
import { QdrantVectorStore } from "../../vector-store/qdrant-client"
import type { CodeBlock, PointStruct } from "../../interfaces"

// Mock TelemetryService
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vi.fn(),
		},
	},
}))

vi.mock("../../../../i18n", () => ({
	t: (key: string, options?: Record<string, unknown>) => `${key} ${JSON.stringify(options)}`,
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
	let scanner: DirectoryScanner
	let mockEmbedder: any
	let mockVectorStore: any
	let mockCodeParser: any
	let mockCacheManager: any
	let mockIgnoreInstance: any
	let mockStats: any

	const contentHash = createHash("sha256").update("test content").digest("hex")

	const makeBlock = (overrides: Partial<CodeBlock> = {}): CodeBlock => ({
		file_path: "test/file1.js",
		identifier: "test",
		type: "function",
		start_line: 1,
		end_line: 5,
		content: "test content",
		fileHash: "hash",
		segmentHash: "segment-hash",
		...overrides,
	})

	const mockEmbeddingsForTexts = (texts: string[]) => ({
		embeddings: texts.map(() => [0.1, 0.2, 0.3]),
	})

	beforeEach(async () => {
		mockEmbedder = {
			createEmbeddings: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] }),
			embedderInfo: { name: "mock-embedder", dimensions: 384 },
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
			expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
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

		it("deletes a modified file once before upserting any of its batches", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/large.js"
			const oldHash = "old-hash"
			vi.mocked(listFiles).mockResolvedValue([[filePath], false])
			mockCacheManager.getHash.mockImplementation((path: string) => (path === filePath ? oldHash : undefined))
			mockCacheManager.getAllHashes.mockReturnValue({ [filePath]: oldHash })
			mockCodeParser.parseFile.mockResolvedValue(
				Array.from({ length: 5 }, (_, index) =>
					makeBlock({
						file_path: filePath,
						start_line: index + 1,
						end_line: index + 1,
						content: `chunk-${index + 1}`,
						segmentHash: `segment-${index + 1}`,
					}),
				),
			)
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => mockEmbeddingsForTexts(texts))

			const events: string[] = []
			mockVectorStore.deletePointsByMultipleFilePaths.mockImplementation(async (paths: string[]) => {
				events.push(`delete:${paths.join(",")}`)
			})
			mockVectorStore.upsertPoints.mockImplementation(async (points: PointStruct[]) => {
				events.push(`upsert:${points.length}`)
			})
			mockCacheManager.updateHash.mockImplementation((path: string, hash: string) => {
				events.push(`hash:${path}:${hash}`)
			})

			const result = await thresholdScanner.scanDirectory("/test")

			expect(result.stats.processed).toBe(1)
			expect(result.totalBlockCount).toBe(5)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([filePath])
			expect(mockVectorStore.deletePointsByFilePath).not.toHaveBeenCalled()
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(3)
			const upsertedPoints = mockVectorStore.upsertPoints.mock.calls.flatMap((call: [PointStruct[]]) => call[0])
			expect(upsertedPoints).toHaveLength(5)
			expect(upsertedPoints.map((point: PointStruct) => point.payload.segmentHash)).toEqual(
				expect.arrayContaining(["segment-1", "segment-2", "segment-3", "segment-4", "segment-5"]),
			)
			expect(new Set(upsertedPoints.map((point: PointStruct) => point.id)).size).toBe(5)
			expect(events[0]).toBe(`delete:${filePath}`)
			expect(events.at(-1)).toBe(`hash:${filePath}:${contentHash}`)
			expect(
				events
					.filter((event) => event.startsWith("upsert:"))
					.map((event) => Number(event.split(":")[1]))
					.sort((a, b) => a - b),
			).toEqual([1, 2, 2])
			expect(mockCacheManager.updateHash.mock.calls).toEqual([
				[filePath, "__incomplete_replacement__"],
				[filePath, contentHash],
			])
		})

		it("waits for pending batches when the pending batch limit is reached", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				1,
			)
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/many-batches.js"
			vi.mocked(listFiles).mockResolvedValue([[filePath], false])
			mockCodeParser.parseFile.mockResolvedValue(
				Array.from({ length: 21 }, (_, index) =>
					makeBlock({
						file_path: filePath,
						start_line: index + 1,
						end_line: index + 1,
						content: `chunk-${index + 1}`,
						segmentHash: `pending-segment-${index + 1}`,
					}),
				),
			)
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => mockEmbeddingsForTexts(texts))
			let resolveUpsert!: () => void
			const upsertGate = new Promise<void>((resolve) => {
				resolveUpsert = resolve
			})
			mockVectorStore.upsertPoints.mockImplementation(() => upsertGate)

			const scanPromise = thresholdScanner.scanDirectory("/test")
			await new Promise<void>((resolve) => setImmediate(resolve))
			resolveUpsert()
			const result = await scanPromise

			expect(result.stats.processed).toBe(1)
			expect(result.totalBlockCount).toBe(21)
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(21)
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith(filePath, contentHash)
		})

		it("aborts while waiting for pending batches when the signal fires", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				1,
			)
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/abort-many-batches.js"
			const controller = new AbortController()
			vi.mocked(listFiles).mockResolvedValue([[filePath], false])
			mockCodeParser.parseFile.mockResolvedValue(
				Array.from({ length: 21 }, (_, index) =>
					makeBlock({
						file_path: filePath,
						start_line: index + 1,
						end_line: index + 1,
						content: `chunk-${index + 1}`,
						segmentHash: `abort-pending-segment-${index + 1}`,
					}),
				),
			)
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => mockEmbeddingsForTexts(texts))
			let resolveUpsert!: () => void
			const upsertGate = new Promise<void>((resolve) => {
				resolveUpsert = resolve
			})
			mockVectorStore.upsertPoints.mockImplementation(() => upsertGate)

			const scanPromise = thresholdScanner.scanDirectory(
				"/test",
				undefined,
				undefined,
				undefined,
				controller.signal,
			)
			const rejection = expect(scanPromise).rejects.toMatchObject({
				name: "AbortError",
				message: "Indexing aborted",
			})
			await new Promise<void>((resolve) => setImmediate(resolve))
			controller.abort()
			resolveUpsert()
			await rejection

			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		})

		it("aborts a new file waiting on the batch mutex after an earlier file releases it", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				1,
			)
			const { listFiles } = await import("../../../glob/list-files")
			const batchFilePath = "test/mutex-wait-a.js"
			const waitingFilePath = "test/mutex-wait-b.js"
			const controller = new AbortController()
			vi.mocked(listFiles).mockResolvedValue([[batchFilePath, waitingFilePath], false])

			let resolveWaitingFile!: (blocks: CodeBlock[]) => void
			const waitingFileParse = new Promise<CodeBlock[]>((resolve) => {
				resolveWaitingFile = resolve
			})
			mockCodeParser.parseFile.mockImplementation((path: string) => {
				if (path === batchFilePath) {
					return Promise.resolve(
						Array.from({ length: 21 }, (_, index) =>
							makeBlock({
								file_path: batchFilePath,
								start_line: index + 1,
								end_line: index + 1,
								content: `chunk-${index + 1}`,
								segmentHash: `mutex-segment-${index + 1}`,
							}),
						),
					)
				}
				return waitingFileParse
			})
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => mockEmbeddingsForTexts(texts))
			let resolveUpsert!: () => void
			const upsertGate = new Promise<void>((resolve) => {
				resolveUpsert = resolve
			})
			mockVectorStore.upsertPoints.mockImplementation(() => upsertGate)

			const scanPromise = thresholdScanner.scanDirectory(
				"/test",
				undefined,
				undefined,
				undefined,
				controller.signal,
			)
			const rejection = expect(scanPromise).rejects.toMatchObject({
				name: "AbortError",
				message: "Indexing aborted",
			})
			await new Promise<void>((resolve) => setImmediate(resolve))
			resolveWaitingFile([makeBlock({ file_path: waitingFilePath, segmentHash: "mutex-waiting" })])
			await new Promise<void>((resolve) => setImmediate(resolve))
			controller.abort()
			resolveUpsert()
			await rejection

			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		})

		it("commits the file hash when a file's blocks fill whole batches", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				2,
			)
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/exact-batches.js"
			vi.mocked(listFiles).mockResolvedValue([[filePath], false])
			mockCodeParser.parseFile.mockResolvedValue(
				Array.from({ length: 4 }, (_, index) =>
					makeBlock({
						file_path: filePath,
						start_line: index + 1,
						end_line: index + 1,
						content: `chunk-${index + 1}`,
						segmentHash: `exact-segment-${index + 1}`,
					}),
				),
			)
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => mockEmbeddingsForTexts(texts))

			const result = await thresholdScanner.scanDirectory("/test")

			expect(result.stats.processed).toBe(1)
			expect(result.totalBlockCount).toBe(4)
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(2)
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith(filePath, contentHash)
		})

		const emptyBlockCases: Array<[string, CodeBlock[]]> = [
			["no blocks", []],
			[
				"whitespace-only blocks",
				[makeBlock({ file_path: "test/emptied.js", content: "  \n\t ", segmentHash: "whitespace-segment" })],
			],
		]
		it.each(emptyBlockCases)(
			"deletes stale points and updates the hash when a modified file has %s",
			async (_name, blocks) => {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/emptied.js"
				const oldHash = "old-hash"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockImplementation((path: string) => (path === filePath ? oldHash : undefined))
				mockCacheManager.getAllHashes.mockReturnValue({ [filePath]: oldHash })
				mockCodeParser.parseFile.mockResolvedValue(blocks)

				const result = await scanner.scanDirectory("/test")

				expect(result.stats.processed).toBe(1)
				expect(result.totalBlockCount).toBe(0)
				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([filePath])
				expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash.mock.calls).toEqual([
					[filePath, "__incomplete_replacement__"],
					[filePath, contentHash],
				])
			},
		)

		it("does not delete points when a new file has no indexable blocks", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/new-empty.js"
			vi.mocked(listFiles).mockResolvedValue([[filePath], false])
			mockCodeParser.parseFile.mockResolvedValue([])

			await scanner.scanDirectory("/test")

			expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
			expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith(filePath, contentHash)
		})

		it("does not delete points or commit the hash when parsing fails", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/parse-fails.js"
			vi.mocked(listFiles).mockResolvedValue([[filePath], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			mockCacheManager.getAllHashes.mockReturnValue({ [filePath]: "old-hash" })
			mockCodeParser.parseFile.mockRejectedValue(new Error("grammar unavailable"))
			const onError = vi.fn()

			const result = await scanner.scanDirectory("/test", onError)

			expect(result.stats.processed).toBe(0)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
			expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			expect(onError).toHaveBeenCalledTimes(1)
			expect(onError.mock.calls[0][0].message).toContain("grammar unavailable")
		})

		it("does not commit a file hash when one of its batches fails after retries", async () => {
			vi.useFakeTimers()
			try {
				const thresholdScanner = new DirectoryScanner(
					mockEmbedder,
					mockVectorStore,
					mockCodeParser,
					mockCacheManager,
					mockIgnoreInstance,
					1,
				)
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/two-batches.js"
				const unaffectedFilePath = "test/unaffected.js"
				vi.mocked(listFiles).mockResolvedValue([[filePath, unaffectedFilePath], false])
				mockCodeParser.parseFile.mockImplementation(async (path: string) =>
					path === filePath
						? [
								makeBlock({
									file_path: filePath,
									start_line: 1,
									content: "one",
									segmentHash: "segment-1",
								}),
								makeBlock({
									file_path: filePath,
									start_line: 2,
									content: "two",
									segmentHash: "segment-2",
								}),
							]
						: [makeBlock({ file_path: unaffectedFilePath, content: "ok", segmentHash: "segment-ok" })],
				)
				mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) =>
					mockEmbeddingsForTexts(texts),
				)
				mockVectorStore.upsertPoints.mockImplementation(async (points: PointStruct[]) => {
					if (points[0]?.payload.codeChunk === "one") {
						throw new Error("qdrant unavailable")
					}
				})
				const onError = vi.fn()

				const scanPromise = thresholdScanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(2)
				expect(onError).toHaveBeenCalledTimes(1)
				expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(5)
				expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith(unaffectedFilePath, contentHash)
			} finally {
				vi.useRealTimers()
			}
		})

		it("commits only the unrelated file hash when a mixed batch fails", async () => {
			vi.useFakeTimers()
			try {
				const thresholdScanner = new DirectoryScanner(
					mockEmbedder,
					mockVectorStore,
					mockCodeParser,
					mockCacheManager,
					mockIgnoreInstance,
					2,
				)
				const { listFiles } = await import("../../../glob/list-files")
				const fileA = "test/mixed-a.js"
				const fileB = "test/mixed-b.js"
				const unaffectedFilePath = "test/mixed-c.js"
				vi.mocked(listFiles).mockResolvedValue([[fileA, fileB, unaffectedFilePath], false])

				let resolveFileC!: (blocks: CodeBlock[]) => void
				const fileCParse = new Promise<CodeBlock[]>((resolve) => {
					resolveFileC = resolve
				})
				mockCodeParser.parseFile.mockImplementation((path: string) => {
					if (path === fileA) {
						return Promise.resolve([makeBlock({ file_path: fileA, content: "a", segmentHash: "mixed-a" })])
					}
					if (path === fileB) {
						return Promise.resolve([makeBlock({ file_path: fileB, content: "b", segmentHash: "mixed-b" })])
					}
					return fileCParse
				})
				mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) =>
					mockEmbeddingsForTexts(texts),
				)

				let markMixedStarted!: () => void
				const mixedUpsertStarted = new Promise<void>((resolve) => {
					markMixedStarted = resolve
				})
				let rejectMixed!: (error: Error) => void
				const mixedUpsert = new Promise<void>((_, reject) => {
					rejectMixed = reject
				})
				let markCUpserted!: () => void
				const cUpsertDone = new Promise<void>((resolve) => {
					markCUpserted = resolve
				})
				let mixedAttempts = 0
				mockVectorStore.upsertPoints.mockImplementation((points: PointStruct[]) => {
					const chunks = points.map((point) => point.payload.codeChunk)
					if (chunks.includes("a") || chunks.includes("b")) {
						mixedAttempts++
						if (mixedAttempts === 1) {
							markMixedStarted()
							return mixedUpsert
						}
						return Promise.reject(new Error("mixed batch failed"))
					}
					markCUpserted()
					return Promise.resolve()
				})
				const onError = vi.fn()

				const scanPromise = thresholdScanner.scanDirectory("/test", onError)
				await mixedUpsertStarted
				const firstBatch = mockVectorStore.upsertPoints.mock.calls[0][0] as PointStruct[]
				expect(firstBatch.map((point) => point.payload.codeChunk).sort()).toEqual(["a", "b"])
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()

				resolveFileC([makeBlock({ file_path: unaffectedFilePath, content: "c", segmentHash: "mixed-c" })])
				await cUpsertDone
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()

				rejectMixed(new Error("mixed batch failed"))
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(3)
				expect(onError).toHaveBeenCalledTimes(1)
				expect(mockCacheManager.updateHash.mock.calls).toEqual([[unaffectedFilePath, contentHash]])
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not throw when a batch fails and no error handler is provided", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/no-error-handler.js"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.upsertPoints.mockRejectedValue(new Error("qdrant unavailable"))

				const scanPromise = scanner.scanDirectory("/test")
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(1)
				expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(3)
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("uses a fallback error message when a batch fails with an empty error message", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/empty-error.js"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.upsertPoints.mockRejectedValue(new Error(""))
				const onError = vi.fn()

				const scanPromise = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				await scanPromise

				expect(onError).toHaveBeenCalledTimes(1)
				expect(onError.mock.calls[0][0].message).toContain("Unknown error")
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("does not commit a file hash when the parser returns a different file_path and the batch fails", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/listed.js"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCodeParser.parseFile.mockResolvedValue([
					makeBlock({ file_path: "normalized/test/listed.js", segmentHash: "segment-mismatch" }),
				])
				mockVectorStore.upsertPoints.mockRejectedValue(new Error("qdrant unavailable"))
				const onError = vi.fn()

				const scanPromise = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(1)
				expect(onError).toHaveBeenCalledTimes(1)
				expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(3)
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("recovers from a transient delete failure and completes indexing", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/transient-delete.js"
				const oldHash = "old-hash"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockImplementation((path: string) => (path === filePath ? oldHash : undefined))
				mockCacheManager.getAllHashes.mockReturnValue({ [filePath]: oldHash })
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.deletePointsByMultipleFilePaths
					.mockRejectedValueOnce(new Error("transient delete failure"))
					.mockResolvedValue(undefined)
				const onError = vi.fn()

				const scanPromise = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(1)
				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(2)
				expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(1)
				expect(mockCacheManager.updateHash.mock.calls).toEqual([
					[filePath, "__incomplete_replacement__"],
					[filePath, contentHash],
				])
				expect(onError).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("re-indexes a reverted file after a failed replacement", async () => {
			vi.useFakeTimers()
			try {
				const vscode = await import("vscode")
				const readFile = vi.mocked(vscode.workspace.fs.readFile)
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/revert.js"
				const revisionAContent = "revision A content"
				const revisionBContent = "revision B content"
				const hashA = createHash("sha256").update(revisionAContent).digest("hex")
				const hashB = createHash("sha256").update(revisionBContent).digest("hex")
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				readFile
					.mockResolvedValueOnce(Buffer.from(revisionBContent))
					.mockResolvedValueOnce(Buffer.from(revisionAContent))
				let cachedHash = hashA
				mockCacheManager.getHash.mockImplementation(() => cachedHash)
				mockCacheManager.getAllHashes.mockReturnValue({ [filePath]: hashA })
				mockCacheManager.updateHash.mockImplementation((_path: string, hash: string) => {
					cachedHash = hash
				})
				mockCodeParser.parseFile.mockImplementation(
					async (_path: string, options?: { content?: string; fileHash?: string }) => [
						makeBlock({
							file_path: filePath,
							content: options?.content ?? "",
							fileHash: options?.fileHash ?? "",
							segmentHash: `segment-${options?.fileHash}`,
						}),
					],
				)
				mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) =>
					mockEmbeddingsForTexts(texts),
				)
				let failUpsert = true
				mockVectorStore.upsertPoints.mockImplementation(async () => {
					if (failUpsert) {
						throw new Error("upsert failed")
					}
				})
				const onError = vi.fn()

				const firstScan = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const firstResult = await firstScan

				expect(firstResult.stats.processed).toBe(1)
				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([filePath])
				expect(cachedHash).toBe("__incomplete_replacement__")
				expect(mockCacheManager.updateHash).not.toHaveBeenCalledWith(filePath, hashB)
				expect(onError).toHaveBeenCalledTimes(1)

				failUpsert = false
				mockVectorStore.upsertPoints.mockClear()
				onError.mockClear()
				const secondScan = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const secondResult = await secondScan

				expect(secondResult.stats.processed).toBe(1)
				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(2)
				const upsertedPoints = mockVectorStore.upsertPoints.mock.calls.flatMap(
					(call: [PointStruct[]]) => call[0],
				)
				expect(upsertedPoints.map((point: PointStruct) => point.payload.segmentHash)).toEqual([
					`segment-${hashA}`,
				])
				expect(cachedHash).toBe(hashA)
				expect(onError).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("stops retrying deletePointsForModifiedFile when the signal is aborted during the retry delay", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/abort-delete-retry.js"
				const controller = new AbortController()
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockReturnValue("old-hash")
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.deletePointsByMultipleFilePaths.mockImplementationOnce(async () => {
					setTimeout(() => controller.abort(), 100)
					throw new Error("delete failed")
				})

				const scanPromise = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
				const rejection = expect(scanPromise).rejects.toMatchObject({
					name: "AbortError",
					message: "Indexing aborted",
				})
				await vi.runAllTimersAsync()
				await rejection

				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(1)
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		const abortAfterDeleteCases: Array<[string, CodeBlock[]]> = [
			["empty file", []],
			[
				"non-empty file",
				[makeBlock({ file_path: "test/abort-after-delete.js", segmentHash: "abort-after-delete" })],
			],
		]
		it.each(abortAfterDeleteCases)(
			"aborts when the signal fires while deleting a modified file (%s)",
			async (_name, blocks) => {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/abort-after-delete.js"
				const controller = new AbortController()
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockReturnValue("old-hash")
				mockCodeParser.parseFile.mockResolvedValue(blocks)
				mockVectorStore.deletePointsByMultipleFilePaths.mockImplementation(async () => {
					controller.abort()
				})

				const scanPromise = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
				await expect(scanPromise).rejects.toMatchObject({
					name: "AbortError",
					message: "Indexing aborted",
				})

				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(1)
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			},
		)

		it("stops retrying deletePointsForModifiedFile when the signal is aborted", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/abort-delete.js"
				const controller = new AbortController()
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockReturnValue("old-hash")
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.deletePointsByMultipleFilePaths.mockImplementation(async () => {
					controller.abort()
					throw new Error("delete failed")
				})

				const scanPromise = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
				await expect(scanPromise).rejects.toMatchObject({
					name: "AbortError",
					message: "Indexing aborted",
				})
				expect(vi.getTimerCount()).toBe(0)

				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(1)
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			} finally {
				vi.useRealTimers()
			}
		})

		it("waits for in-flight file deletions before rejecting an aborted scan", async () => {
			const { listFiles } = await import("../../../glob/list-files")
			const filePath = "test/abort-trigger.js"
			const pendingFilePath = "test/pending-delete.js"
			const controller = new AbortController()
			vi.mocked(listFiles).mockResolvedValue([[filePath, pendingFilePath], false])
			mockCacheManager.getHash.mockReturnValue("old-hash")
			const events: string[] = []

			let markDeleteStarted!: () => void
			const deleteStarted = new Promise<void>((resolve) => {
				markDeleteStarted = resolve
			})
			let resolvePendingDelete!: () => void
			const pendingDelete = new Promise<void>((resolve) => {
				resolvePendingDelete = resolve
			})
			mockVectorStore.deletePointsByMultipleFilePaths.mockImplementation((paths: string[]) => {
				if (paths[0] === pendingFilePath) {
					events.push("delete-b:start")
					markDeleteStarted()
					return pendingDelete.then(() => {
						events.push("delete-b:settled")
					})
				}
				return Promise.resolve()
			})
			mockCodeParser.parseFile.mockImplementation(async (path: string) => {
				if (path === filePath) {
					await deleteStarted
					controller.abort()
					events.push("abort-called")
				}
				return [makeBlock({ file_path: path, segmentHash: `segment-${path}` })]
			})

			const scanPromise = scanner.scanDirectory("/test", undefined, undefined, undefined, controller.signal)
			const outcome = scanPromise.then(
				() => {
					events.push("scan:resolved")
				},
				() => {
					events.push("scan:rejected")
				},
			)

			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(events).toEqual(["delete-b:start", "abort-called"])

			resolvePendingDelete()
			await outcome
			expect(events).toEqual(["delete-b:start", "abort-called", "delete-b:settled", "scan:rejected"])
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		})

		it("waits for in-flight batch writes before rejecting an aborted scan", async () => {
			const thresholdScanner = new DirectoryScanner(
				mockEmbedder,
				mockVectorStore,
				mockCodeParser,
				mockCacheManager,
				mockIgnoreInstance,
				1,
			)
			const { listFiles } = await import("../../../glob/list-files")
			const batchFilePath = "test/batch-in-flight.js"
			const abortFilePath = "test/batch-abort-trigger.js"
			const controller = new AbortController()
			vi.mocked(listFiles).mockResolvedValue([[batchFilePath, abortFilePath], false])
			const events: string[] = []

			let markUpsertStarted!: () => void
			const upsertStarted = new Promise<void>((resolve) => {
				markUpsertStarted = resolve
			})
			let resolveUpsert!: () => void
			const pendingUpsert = new Promise<void>((resolve) => {
				resolveUpsert = resolve
			})
			mockVectorStore.upsertPoints.mockImplementation(() => {
				events.push("upsert:start")
				markUpsertStarted()
				return pendingUpsert.then(() => {
					events.push("upsert:settled")
				})
			})
			mockCodeParser.parseFile.mockImplementation(async (path: string) => {
				if (path === abortFilePath) {
					await upsertStarted
					controller.abort()
					events.push("abort-called")
				}
				return [makeBlock({ file_path: path, segmentHash: `segment-${path}` })]
			})
			mockEmbedder.createEmbeddings.mockImplementation(async (texts: string[]) => mockEmbeddingsForTexts(texts))

			const scanPromise = thresholdScanner.scanDirectory(
				"/test",
				undefined,
				undefined,
				undefined,
				controller.signal,
			)
			const outcome = scanPromise.then(
				() => {
					events.push("scan:resolved")
				},
				() => {
					events.push("scan:rejected")
				},
			)

			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(events).toEqual(["upsert:start", "abort-called"])

			resolveUpsert()
			await outcome
			expect(events).toEqual(["upsert:start", "abort-called", "upsert:settled", "scan:rejected"])
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		})

		it("reports a non-Error deletion failure after retries", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/delete-string-error.js"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockReturnValue("old-hash")
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValue("delete boom")
				const onError = vi.fn()

				const scanPromise = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(1)
				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(3)
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
				expect(onError).toHaveBeenCalledTimes(1)
				expect(onError.mock.calls[0][0].message).toContain("delete boom")
			} finally {
				vi.useRealTimers()
			}
		})

		it("reports an error and skips indexing when deleting a modified file fails", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/delete-fails.js"
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockReturnValue("old-hash")
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValue(new Error("delete failed"))
				const onError = vi.fn()

				const scanPromise = scanner.scanDirectory("/test", onError)
				await vi.runAllTimersAsync()
				const result = await scanPromise

				expect(result.stats.processed).toBe(1)
				expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(3)
				expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
				expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
				expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
				expect(onError).toHaveBeenCalledTimes(1)
				expect(onError.mock.calls[0][0].message).toContain("Failed to delete existing points for modified file")
			} finally {
				vi.useRealTimers()
			}
		})

		it("retries and withholds the hash when the Qdrant store rejects a deletion", async () => {
			vi.useFakeTimers()
			try {
				const { listFiles } = await import("../../../glob/list-files")
				const filePath = "test/qdrant-delete-fails.js"
				const vectorStore = new QdrantVectorStore("/mock/workspace", "http://localhost:6333", 3)
				const deleteError = new Error("Qdrant unavailable")
				const getCollectionSpy = vi
					.spyOn(QdrantClient.prototype, "getCollection")
					.mockRejectedValue(deleteError)
				const storeScanner = new DirectoryScanner(
					mockEmbedder,
					vectorStore,
					mockCodeParser,
					mockCacheManager,
					mockIgnoreInstance,
				)
				vi.mocked(listFiles).mockResolvedValue([[filePath], false])
				mockCacheManager.getHash.mockReturnValue("old-hash")
				mockCacheManager.getAllHashes.mockReturnValue({ [filePath]: "old-hash" })
				mockCodeParser.parseFile.mockResolvedValue([makeBlock({ file_path: filePath })])
				const onError = vi.fn()
				const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				try {
					const scanPromise = storeScanner.scanDirectory("/test", onError)
					await vi.runAllTimersAsync()
					const result = await scanPromise

					expect(result.stats.processed).toBe(1)
					expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
					expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
					expect(onError).toHaveBeenCalledTimes(1)
					expect(onError.mock.calls[0][0].message).toContain(
						"Failed to delete existing points for modified file",
					)
					expect(getCollectionSpy).toHaveBeenCalledTimes(3)
				} finally {
					errorSpy.mockRestore()
					getCollectionSpy.mockRestore()
				}
			} finally {
				vi.useRealTimers()
			}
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
