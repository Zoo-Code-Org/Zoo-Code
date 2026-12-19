// npx vitest services/code-index/processors/__tests__/file-watcher.spec.ts

import * as vscode from "vscode"

import { FileWatcher } from "../file-watcher"
import { FilePreparation } from "../file-preparation"
import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"
import { codeParser } from "../parser"
import type { BatchProcessingSummary, CodeBlock, FileProcessingResult } from "../../interfaces"

import { deferred } from "../../../../test-utils/deferred"
import { clearAllMocks } from "../../../../test-utils/reset"

// Mock TelemetryService
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vi.fn(),
		},
	},
}))

// Mock dependencies
vi.mock("../../cache-manager")
vi.mock("../../../../core/ignore/RooIgnoreController", () => ({
	RooIgnoreController: vi.fn().mockImplementation(function () {
		return {
			initialize: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn(),
			validateAccess: vi.fn().mockReturnValue(true),
			hasUnloadedRulesForDirectory: vi.fn().mockReturnValue(false),
		}
	}),
}))
vi.mock("ignore")
vi.mock("../parser", () => ({
	codeParser: {
		parseFile: vi.fn().mockImplementation(async (filePath: string) => [
			{
				file_path: filePath,
				content: "test content",
				start_line: 1,
				end_line: 1,
			},
		]),
	},
}))

const createMockEventEmitter = () => {
	const listeners = new Set<(event: any) => void>()

	return {
		event: vi.fn((listener: (event: any) => void) => {
			listeners.add(listener)
			return {
				dispose: () => listeners.delete(listener),
			}
		}),
		fire: vi.fn((event: any) => {
			for (const listener of listeners) {
				listener(event)
			}
		}),
		dispose: vi.fn(() => {
			listeners.clear()
		}),
	}
}

// Mock vscode module
vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn(),
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
		fs: {
			stat: vi.fn().mockResolvedValue({ size: 1000 }),
			readFile: vi.fn().mockResolvedValue(Buffer.from("test content")),
		},
	},
	RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
		return { base, pattern }
	}),
	Uri: {
		file: vi.fn().mockImplementation((path) => ({ fsPath: path })),
	},
	EventEmitter: vi.fn().mockImplementation(function () {
		return createMockEventEmitter()
	}),
	ExtensionContext: vi.fn(),
}))

describe("FileWatcher", () => {
	let fileWatcher: FileWatcher
	let mockWatcher: any
	let mockOnDidCreate: any
	let mockOnDidChange: any
	let mockOnDidDelete: any
	let mockContext: any
	let mockCacheManager: any
	let mockEmbedder: any
	let mockVectorStore: any
	let mockIgnoreInstance: any

	const waitForNextBatch = () =>
		new Promise<BatchProcessingSummary>((resolve) => {
			const disposable = fileWatcher.onDidFinishBatchProcessing((summary) => {
				disposable.dispose()
				resolve(summary)
			})
		})

	it("recovers a deferred changed file after replacing the watcher", async () => {
		const file = vscode.Uri.file("/mock/workspace/src/deferred-restart.ts")
		let hash = "indexed"
		mockCacheManager.getHash.mockImplementation(() => hash)
		mockCacheManager.getAllHashes.mockImplementation(() => ({ [file.fsPath]: hash }))
		mockCacheManager.updateHash.mockImplementation((_path: string, next: string) => {
			hash = next
		})
		await fileWatcher.initialize()
		vi.mocked(fileWatcher["ignoreController"].hasUnloadedRulesForDirectory).mockReturnValue(true)
		await mockOnDidChange(file)
		await vi.advanceTimersByTimeAsync(500)
		expect(hash).toBe("")
		expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
		expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()

		fileWatcher.dispose()
		await fileWatcher.initialize()
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([file.fsPath])
		expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
		expect(hash).toMatch(/^[a-f0-9]{64}$/)
	})

	it("removes the old index entry if the recovered policy denies a pending file", async () => {
		const file = vscode.Uri.file("/mock/workspace/src/blocked.ts")
		mockCacheManager.getAllHashes.mockReturnValue({ [file.fsPath]: "" })
		mockCacheManager.getHash.mockReturnValue("")
		vi.mocked(fileWatcher["ignoreController"].validateAccess).mockReturnValue(false)
		await fileWatcher.initialize()
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([file.fsPath])
		expect(mockCacheManager.deleteHash).toHaveBeenCalledExactlyOnceWith(file.fsPath)
		expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
	})

	it.each([false, true])("replays pending work after rule recovery (another file event: %s)", async (changed) => {
		await fileWatcher.initialize()
		const policy = fileWatcher["ignoreController"]
		vi.mocked(policy.hasUnloadedRulesForDirectory).mockReturnValue(true)
		const file = vscode.Uri.file("/mock/workspace/src/deferred.ts")
		await mockOnDidCreate(file)
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
		expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
		if (changed) await mockOnDidChange(file)
		vi.mocked(policy.hasUnloadedRulesForDirectory).mockReturnValue(false)
		await vi.advanceTimersByTimeAsync(500)
		if (changed)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([file.fsPath])
		else expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
		expect(codeParser.parseFile).toHaveBeenCalledExactlyOnceWith(file.fsPath, expect.any(Object))
		expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
		expect(fileWatcher["accumulatedEvents"].size).toBe(0)
	})

	it("retires pending preparation before it can replace points or publish to the new watcher", async () => {
		await fileWatcher.initialize()
		const oldPolicy = fileWatcher["ignoreController"]
		const started = deferred<void>()
		const embeddings = deferred<{ embeddings: number[][] }>()
		mockEmbedder.createEmbeddings.mockImplementationOnce(() => {
			started.resolve()
			return embeddings.promise
		})
		await mockOnDidCreate(vscode.Uri.file("/mock/workspace/src/retired.ts"))
		await vi.advanceTimersByTimeAsync(500)
		await started.promise
		fileWatcher.dispose()
		expect(oldPolicy.dispose).toHaveBeenCalledOnce()
		await fileWatcher.initialize()
		const report = vi.fn()
		fileWatcher.onDidFinishBatchProcessing(report)
		const removed = vscode.Uri.file("/mock/workspace/src/current.ts")
		mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValueOnce(new Error("current delete failed"))
		await mockOnDidDelete(removed)
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
		embeddings.resolve({ embeddings: [[1]] })
		await vi.advanceTimersByTimeAsync(0)
		expect(oldPolicy.dispose).toHaveBeenCalledOnce()
		expect(report).not.toHaveBeenCalled()
		expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([removed.fsPath])
		expect(report).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				batchError: expect.objectContaining({ message: "current delete failed" }),
			}),
		)
	})

	it("starts explicit deletion before preparing unrelated additions and drains the write after stop", async () => {
		await fileWatcher.initialize()
		const deletion = deferred<void>()
		const removed = vscode.Uri.file("/mock/workspace/src/removed.ts")
		mockVectorStore.deletePointsByMultipleFilePaths.mockReturnValueOnce(deletion.promise)
		await mockOnDidDelete(removed)
		await mockOnDidCreate(vscode.Uri.file("/mock/workspace/src/added.ts"))
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([removed.fsPath])
		expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()

		fileWatcher.dispose()
		let drained = false
		const drain = fileWatcher.drainWrites().then(() => {
			expect(mockCacheManager.deleteHash).toHaveBeenCalledExactlyOnceWith(removed.fsPath)
			drained = true
		})
		try {
			await vi.advanceTimersByTimeAsync(0)
			expect(drained).toBe(false)
		} finally {
			deletion.resolve()
			await drain
		}
		expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
	})

	it.each(["delete", "change"] as const)("indexes a new file independently after a %s fails", async (event) => {
		await fileWatcher.initialize()
		const failed = vscode.Uri.file("/mock/workspace/src/failed.ts")
		const added = vscode.Uri.file("/mock/workspace/src/added.ts")
		const completed = waitForNextBatch()
		mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValueOnce(new Error("storage unavailable"))
		if (event === "delete") await mockOnDidDelete(failed)
		else await mockOnDidChange(failed)
		await mockOnDidCreate(added)
		await vi.advanceTimersByTimeAsync(500)
		expect(await completed).toMatchObject({
			batchError: expect.objectContaining({ message: "storage unavailable" }),
		})
		expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
		expect(codeParser.parseFile).toHaveBeenCalledExactlyOnceWith(added.fsPath, expect.any(Object))
		expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
	})

	it.each([false, true])(
		"keeps a repair marker and stops sending segments after retirement (first write fails: %s)",
		async (failed) => {
			const file = vscode.Uri.file("/mock/workspace/src/multi-segment.ts")
			fileWatcher.dispose()
			fileWatcher = new FileWatcher(
				"/mock/workspace",
				mockContext,
				mockCacheManager,
				mockEmbedder,
				mockVectorStore,
				mockIgnoreInstance,
				undefined,
				1,
			)
			const parse = vi.mocked(codeParser.parseFile)
			const blocks = [1, 2].map((line): CodeBlock => ({
				file_path: file.fsPath,
				identifier: null,
				type: "function",
				start_line: line,
				end_line: line,
				content: `line ${line}`,
				fileHash: "fixture",
				segmentHash: String(line),
			}))
			parse.mockResolvedValueOnce(blocks).mockResolvedValueOnce(blocks)
			mockEmbedder.createEmbeddings
				.mockResolvedValueOnce({ embeddings: [[1], [2]] })
				.mockResolvedValueOnce({ embeddings: [[1], [2]] })
			let cached: string | undefined
			mockCacheManager.getHash.mockImplementation(() => cached)
			mockCacheManager.getAllHashes.mockImplementation(() =>
				cached === undefined ? {} : { [file.fsPath]: cached },
			)
			mockCacheManager.updateHash.mockImplementation((_path: string, hash: string) => {
				cached = hash
			})
			const write = deferred<void>()
			mockVectorStore.upsertPoints.mockReturnValueOnce(write.promise)
			await fileWatcher.initialize()
			await mockOnDidCreate(file)
			await vi.advanceTimersByTimeAsync(500)
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith(file.fsPath, "")
			fileWatcher.dispose()
			if (failed) write.reject(new Error("storage unavailable"))
			else write.resolve()
			await vi.runAllTimersAsync()
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			expect(mockCacheManager.updateHash).toHaveBeenCalledExactlyOnceWith(file.fsPath, "")

			await fileWatcher.initialize()
			await vi.advanceTimersByTimeAsync(500)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([file.fsPath])
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(3)
			expect(cached).toMatch(/^[a-f0-9]{64}$/)
		},
	)

	it("does not treat a deleted set of points as current when a file's contents are unchanged", async () => {
		await fileWatcher.initialize()
		const changed = vscode.Uri.file("/mock/workspace/src/changed.ts")
		const { createHash } = await import("node:crypto")
		const hash = createHash("sha256").update("test content").digest("hex")
		let cached = hash
		mockCacheManager.getHash.mockImplementation(() => cached)
		mockCacheManager.updateHash.mockImplementation((_path: string, next: string) => {
			cached = next
		})
		await mockOnDidChange(changed)
		await vi.advanceTimersByTimeAsync(500)
		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([changed.fsPath])
		expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
		expect(cached).toBe(hash)
	})

	const flushBatch = async () => {
		await vi.advanceTimersByTimeAsync(500)
	}

	beforeEach(() => {
		// Reset all mocks
		clearAllMocks()
		vi.useFakeTimers()

		// Create mock event handlers
		mockOnDidCreate = vi.fn()
		mockOnDidChange = vi.fn()
		mockOnDidDelete = vi.fn()

		// Create mock watcher
		mockWatcher = {
			onDidCreate: vi.fn().mockImplementation((handler) => {
				mockOnDidCreate = handler
				return { dispose: vi.fn() }
			}),
			onDidChange: vi.fn().mockImplementation((handler) => {
				mockOnDidChange = handler
				return { dispose: vi.fn() }
			}),
			onDidDelete: vi.fn().mockImplementation((handler) => {
				mockOnDidDelete = handler
				return { dispose: vi.fn() }
			}),
			dispose: vi.fn(),
		}

		// Mock createFileSystemWatcher to return our mock watcher
		vi.mocked(vscode.workspace.createFileSystemWatcher).mockReturnValue(mockWatcher)

		// Create mock dependencies
		mockContext = {
			subscriptions: [],
		}

		mockCacheManager = {
			getHash: vi.fn(),
			getAllHashes: vi.fn().mockReturnValue({}),
			updateHash: vi.fn(),
			deleteHash: vi.fn(),
		}

		mockEmbedder = {
			createEmbeddings: vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] }),
		}

		mockVectorStore = {
			upsertPoints: vi.fn().mockResolvedValue(undefined),
			deletePointsByFilePath: vi.fn().mockResolvedValue(undefined),
			deletePointsByMultipleFilePaths: vi.fn().mockResolvedValue(undefined),
		}

		mockIgnoreInstance = {
			ignores: vi.fn().mockReturnValue(false),
		}

		fileWatcher = new FileWatcher(
			"/mock/workspace",
			mockContext,
			mockCacheManager,
			mockEmbedder,
			mockVectorStore,
			mockIgnoreInstance,
		)
	})

	afterEach(async () => {
		fileWatcher?.dispose()
		await vi.runOnlyPendingTimersAsync()
		vi.useRealTimers()
	})

	it("reuses constructor-created preparation for public processFile without writing points or cache", async () => {
		const prepare = vi.spyOn(FilePreparation.prototype, "prepareFile")
		try {
			const preparation = fileWatcher["filePreparation"]
			expect(preparation).toBeInstanceOf(FilePreparation)
			expect(preparation["dependencies"].fileSystem).toBe(vscode.workspace.fs)
			expect(preparation["dependencies"].cacheManager).toBe(mockCacheManager)
			expect(preparation["dependencies"].ignoreController).toBe(fileWatcher["ignoreController"])
			const path = "/mock/workspace/src/file.ts"
			const result = await fileWatcher.processFile(path)
			expect(prepare).toHaveBeenNthCalledWith(1, path, fileWatcher["watcherLifetime"].signal)
			expect(result).toBe(await prepare.mock.results[0].value)
			expect(result.status).toBe("processed_for_batching")
			expect(result.pointsToUpsert).toHaveLength(1)
			expect(vscode.workspace.fs.stat).toHaveBeenCalledWith(vscode.Uri.file(path))
			expect(vscode.workspace.fs.readFile).toHaveBeenCalledWith(vscode.Uri.file(path))
			const secondPath = "/mock/workspace/src/second.ts"
			const secondResult = await fileWatcher.processFile(secondPath)
			expect(prepare).toHaveBeenCalledTimes(2)
			expect(prepare).toHaveBeenNthCalledWith(2, secondPath, fileWatcher["watcherLifetime"].signal)
			expect(prepare.mock.contexts[0]).toBe(preparation)
			expect(prepare.mock.contexts[1]).toBe(preparation)
			expect(secondResult).toBe(await prepare.mock.results[1].value)
			expect(secondResult.status).toBe("processed_for_batching")
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
			expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
		} finally {
			prepare.mockRestore()
		}
	})

	describe("file filtering", () => {
		it("should ignore files in hidden directories on create events", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const batchPromise = waitForNextBatch()

			// Simulate file creation events
			const testCases = [
				{ path: "/mock/workspace/src/file.ts", shouldProcess: true },
				{ path: "/mock/workspace/.git/config", shouldProcess: false },
				{ path: "/mock/workspace/.hidden/file.ts", shouldProcess: false },
				{ path: "/mock/workspace/src/.next/static/file.js", shouldProcess: false },
				{ path: "/mock/workspace/node_modules/package/index.js", shouldProcess: false },
				{ path: "/mock/workspace/normal/file.js", shouldProcess: true },
			]

			// Trigger file creation events
			for (const { path } of testCases) {
				await mockOnDidCreate({ fsPath: path })
			}

			await flushBatch()

			const batchSummary = await batchPromise
			const successPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "success")
				.map((result: any) => result.path)
			const skippedPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "skipped")
				.map((result: any) => result.path)

			// Check that files in hidden directories were not processed
			expect(successPaths).toContain("/mock/workspace/src/file.ts")
			expect(successPaths).toContain("/mock/workspace/normal/file.js")
			expect(skippedPaths).toContain("/mock/workspace/.git/config")
			expect(skippedPaths).toContain("/mock/workspace/.hidden/file.ts")
			expect(skippedPaths).toContain("/mock/workspace/src/.next/static/file.js")
			expect(skippedPaths).toContain("/mock/workspace/node_modules/package/index.js")
		})

		it("should ignore files in hidden directories on change events", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const batchPromise = waitForNextBatch()

			// Simulate file change events
			const testCases = [
				{ path: "/mock/workspace/src/file.ts", shouldProcess: true },
				{ path: "/mock/workspace/.vscode/settings.json", shouldProcess: false },
				{ path: "/mock/workspace/src/.cache/data.json", shouldProcess: false },
				{ path: "/mock/workspace/dist/bundle.js", shouldProcess: false },
			]

			// Trigger file change events
			for (const { path } of testCases) {
				await mockOnDidChange({ fsPath: path })
			}

			await flushBatch()

			const batchSummary = await batchPromise
			const successPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "success")
				.map((result: any) => result.path)
			const skippedPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "skipped")
				.map((result: any) => result.path)

			// Check that files in hidden directories were not processed
			expect(successPaths).toContain("/mock/workspace/src/file.ts")
			expect(skippedPaths).toContain("/mock/workspace/.vscode/settings.json")
			expect(skippedPaths).toContain("/mock/workspace/src/.cache/data.json")
			expect(skippedPaths).toContain("/mock/workspace/dist/bundle.js")
		})

		it("should batch delete events after the debounce window", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const deletedFiles: string[] = []
			mockVectorStore.deletePointsByMultipleFilePaths.mockImplementation(async (filePaths: string[]) => {
				deletedFiles.push(...filePaths)
			})
			const batchPromise = waitForNextBatch()

			// Simulate file deletion events
			const testCases = [
				{ path: "/mock/workspace/src/file.ts", shouldProcess: true },
				{ path: "/mock/workspace/.git/objects/abc123", shouldProcess: false },
				{ path: "/mock/workspace/.DS_Store", shouldProcess: false },
				{ path: "/mock/workspace/build/.cache/temp.js", shouldProcess: false },
			]

			// Trigger file deletion events
			for (const { path } of testCases) {
				await mockOnDidDelete({ fsPath: path })
			}

			await flushBatch()
			await batchPromise

			expect(deletedFiles).toEqual(testCases.map(({ path }) => path))
		})

		it("should handle nested hidden directories correctly", async () => {
			// Initialize the file watcher
			await fileWatcher.initialize()

			const batchPromise = waitForNextBatch()

			// Test deeply nested hidden directories
			const testCases = [
				{ path: "/mock/workspace/src/components/Button.tsx", shouldProcess: true },
				{ path: "/mock/workspace/src/.hidden/components/Button.tsx", shouldProcess: false },
				{ path: "/mock/workspace/.hidden/src/components/Button.tsx", shouldProcess: false },
				{ path: "/mock/workspace/src/components/.hidden/Button.tsx", shouldProcess: false },
			]

			// Trigger file creation events
			for (const { path } of testCases) {
				await mockOnDidCreate({ fsPath: path })
			}

			await flushBatch()

			const batchSummary = await batchPromise
			const successPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "success")
				.map((result: any) => result.path)
			const skippedPaths = batchSummary.processedFiles
				.filter((result: any) => result.status === "skipped")
				.map((result: any) => result.path)

			// Check that files in hidden directories were not processed
			expect(successPaths).toContain("/mock/workspace/src/components/Button.tsx")
			expect(skippedPaths).toContain("/mock/workspace/src/.hidden/components/Button.tsx")
			expect(skippedPaths).toContain("/mock/workspace/.hidden/src/components/Button.tsx")
			expect(skippedPaths).toContain("/mock/workspace/src/components/.hidden/Button.tsx")
		})
	})

	describe("per-workspace circuit breaker", () => {
		/** Queue file events, flush the debounce window, and wait for the batch to finish. */
		const runBatch = async (filePath: string, type: "create" | "delete" = "create", files = 1) => {
			const batchPromise = waitForNextBatch()
			for (let index = 0; index < files; index++) {
				await (type === "delete" ? mockOnDidDelete : mockOnDidCreate)({
					fsPath: index === 0 ? filePath : `${filePath}.peer.ts`,
				})
			}
			await vi.advanceTimersByTimeAsync(500)
			return batchPromise
		}

		it("stops consuming file-system events after three consecutive failed batches", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("embedder misconfigured"))

			// Three consecutive all-fail batches trip the breaker on the third.
			for (let i = 0; i < 3; i++) {
				const summary = await runBatch(`/mock/workspace/src/broken-${i}.ts`, "create", 2)
				expect(summary.processedFiles).toHaveLength(2)
				expect(summary.processedFiles[0].status).toBe("local_error")
			}
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(6)

			// Further events are dropped: no batch starts and no embedder call is made.
			const started = vi.fn()
			fileWatcher.onDidStartBatchProcessing(started)
			await mockOnDidCreate({ fsPath: "/mock/workspace/src/after-breaker.ts" })
			await vi.advanceTimersByTimeAsync(500)
			expect(started).not.toHaveBeenCalled()
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledTimes(6)
		})

		it.each(["stat", "read", "parse", "embed"] as const)(
			"does not count repeated single-file %s failures as service failures",
			async (stage) => {
				await fileWatcher.initialize()
				for (let index = 0; index < 4; index++) {
					const error = new Error(`${stage} failed`)
					if (stage === "stat") vi.mocked(vscode.workspace.fs.stat).mockRejectedValueOnce(error)
					if (stage === "read") vi.mocked(vscode.workspace.fs.readFile).mockRejectedValueOnce(error)
					if (stage === "parse") vi.mocked(codeParser.parseFile).mockRejectedValueOnce(error)
					if (stage === "embed") mockEmbedder.createEmbeddings.mockRejectedValueOnce(error)
					const summary = await runBatch(`/mock/workspace/src/local-${index}.ts`)
					expect(summary.processedFiles).toEqual([
						{
							path: `/mock/workspace/src/local-${index}.ts`,
							status: "local_error",
							error,
							...(stage === "embed" ? { embeddingOutcome: "failure" } : {}),
						},
					])
					expect(summary.circuitBreakerOpen).toBe(false)
				}
			},
		)

		it.each(["stat", "read", "parse"] as const)(
			"does not count two-file %s failures as embedding failures",
			async (stage) => {
				await fileWatcher.initialize()
				const error = new Error(`${stage} failed`)
				for (let index = 0; index < 4; index++) {
					for (let file = 0; file < 2; file++) {
						if (stage === "stat") vi.mocked(vscode.workspace.fs.stat).mockRejectedValueOnce(error)
						if (stage === "read") vi.mocked(vscode.workspace.fs.readFile).mockRejectedValueOnce(error)
						if (stage === "parse") vi.mocked(codeParser.parseFile).mockRejectedValueOnce(error)
					}
					const summary = await runBatch(`/mock/workspace/src/local-${index}.ts`, "create", 2)
					expect(summary.processedFiles).toHaveLength(2)
					expect(summary.processedFiles.every((result) => result.status === "local_error")).toBe(true)
					expect(summary.circuitBreakerOpen).toBe(false)
				}
				expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			},
		)

		it("resets the count when one embedding succeeds and another fails", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("Embedding failed"))
			await runBatch("/mock/workspace/src/before-1.ts", "create", 2)
			await runBatch("/mock/workspace/src/before-2.ts", "create", 2)
			mockEmbedder.createEmbeddings.mockResolvedValueOnce({ embeddings: [[0.1, 0.2, 0.3]] })
			const mixed = await runBatch("/mock/workspace/src/mixed.ts", "create", 2)
			expect(mixed.processedFiles.map((result) => result.status).sort()).toEqual(["local_error", "success"])
			expect(mixed.circuitBreakerOpen).toBe(false)
			for (let index = 0; index < 3; index++) {
				const summary = await runBatch(`/mock/workspace/src/after-${index}.ts`, "create", 2)
				expect(summary.circuitBreakerOpen).toBe(index === 2)
			}
		})

		it("ignores skipped files when counting embedding attempts", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("Embedder unavailable"))
			// One embedding failure plus a file with no blocks is still below the minimum.
			for (let index = 0; index < 3; index++) {
				vi.mocked(codeParser.parseFile).mockResolvedValueOnce([])
				expect((await runBatch(`/mock/workspace/src/single-${index}.ts`, "create", 2)).circuitBreakerOpen).toBe(
					false,
				)
			}
			for (let index = 0; index < 3; index++) {
				const finished = waitForNextBatch()
				await mockOnDidCreate({ fsPath: `/mock/workspace/src/broken-${index}.ts` })
				await mockOnDidCreate({ fsPath: `/mock/workspace/src/other-${index}.ts` })
				await mockOnDidCreate({ fsPath: `/mock/workspace/.hidden/skipped-${index}.ts` })
				await vi.advanceTimersByTimeAsync(500)
				const summary = await finished
				expect(summary.processedFiles.filter((result) => result.status === "skipped")).toHaveLength(1)
				expect(summary.circuitBreakerOpen).toBe(index === 2)
			}
		})

		it("preserves outage evidence across a batch with no embedding attempt", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("Embedder unavailable"))
			await runBatch("/mock/workspace/src/fail-1.ts", "create", 2)
			await runBatch("/mock/workspace/src/fail-2.ts", "create", 2)
			const skipped = await runBatch("/mock/workspace/.hidden/skipped.ts")
			expect(skipped.processedFiles[0].status).toBe("skipped")
			expect(skipped.circuitBreakerOpen).toBe(false)
			expect((await runBatch("/mock/workspace/src/fail-3.ts", "create", 2)).circuitBreakerOpen).toBe(true)
		})

		it("counts failed delete-only batches and drops later deletions", async () => {
			await fileWatcher.initialize()
			const error = new Error("Vector store unavailable")
			mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValue(error)
			for (let index = 0; index < 3; index++) {
				const summary = await runBatch(`/mock/workspace/src/deleted-${index}.ts`, "delete")
				expect(summary.batchError).toBe(error)
				expect(summary.circuitBreakerOpen).toBe(index === 2)
			}
			await mockOnDidDelete({ fsPath: "/mock/workspace/src/after-trip.ts" })
			expect(fileWatcher["accumulatedEvents"].size).toBe(0)
			expect(vi.getTimerCount()).toBe(0)
			await vi.advanceTimersByTimeAsync(500)
			expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledTimes(3)
			expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
		})

		it("reports one trip and clears events without scheduling more work", async () => {
			await fileWatcher.initialize()
			mockEmbedder.createEmbeddings.mockRejectedValue(new Error("Embedder unavailable"))
			const capture = vi.mocked(TelemetryService.instance.captureEvent)
			for (let index = 0; index < 3; index++) {
				await runBatch(`/mock/workspace/src/broken-${index}.ts`, "create", 2)
				expect(
					capture.mock.calls.filter(([, props]) => props?.errorType === "circuit_breaker_open"),
				).toHaveLength(index === 2 ? 1 : 0)
			}
			for (let index = 0; index < 4; index++) {
				await mockOnDidCreate({ fsPath: `/mock/workspace/src/dropped-${index}.ts` })
				expect(fileWatcher["accumulatedEvents"].size).toBe(0)
				expect(vi.getTimerCount()).toBe(0)
			}
			expect(capture).toHaveBeenCalledWith(TelemetryEventName.CODE_INDEX_ERROR, {
				error: "File watcher stopped after repeated indexing failures",
				location: "FileWatcher.processBatch",
				errorType: "circuit_breaker_open",
				failedBatches: 3,
			})
			expect(capture.mock.calls.filter(([, props]) => props?.errorType === "circuit_breaker_open")).toHaveLength(
				1,
			)
		})

		it("resets the failure counter when a batch succeeds between failures", async () => {
			await fileWatcher.initialize()

			const fail = () => mockEmbedder.createEmbeddings.mockRejectedValue(new Error("down"))
			const succeed = () => mockEmbedder.createEmbeddings.mockResolvedValue({ embeddings: [[0.1, 0.2, 0.3]] })

			// Two consecutive failures...
			fail()
			await runBatch("/mock/workspace/src/fail-1.ts", "create", 2)
			await runBatch("/mock/workspace/src/fail-2.ts", "create", 2)

			// ...then a success resets the counter.
			succeed()
			await runBatch("/mock/workspace/src/ok-1.ts")

			// Only two failures since the reset: the breaker must stay closed.
			fail()
			await runBatch("/mock/workspace/src/fail-3.ts", "create", 2)
			await runBatch("/mock/workspace/src/fail-4.ts", "create", 2)

			const started = vi.fn()
			fileWatcher.onDidStartBatchProcessing(started)
			const batchPromise = waitForNextBatch()
			await mockOnDidCreate({ fsPath: "/mock/workspace/src/fail-5.ts" })
			await mockOnDidCreate({ fsPath: "/mock/workspace/src/fail-5-peer.ts" })
			await vi.advanceTimersByTimeAsync(500)
			await batchPromise
			expect(started).toHaveBeenCalledTimes(1)

			// That third consecutive failure opens the breaker; the next event is dropped.
			await mockOnDidCreate({ fsPath: "/mock/workspace/src/after-breaker.ts" })
			await vi.advanceTimersByTimeAsync(500)
			expect(started).toHaveBeenCalledTimes(1)
		})

		it("counts a batch whose upsert exhausts retries as a failed batch", async () => {
			await fileWatcher.initialize()
			mockVectorStore.upsertPoints.mockRejectedValue(new Error("qdrant down"))

			// Each batch exhausts MAX_BATCH_RETRIES (3 attempts) before failing.
			for (let i = 0; i < 3; i++) {
				const batchPromise = waitForNextBatch()
				await mockOnDidCreate({ fsPath: `/mock/workspace/src/upsert-fail-${i}.ts` })
				await vi.advanceTimersByTimeAsync(10_000)
				const summary = await batchPromise
				expect(summary.batchError).toBeDefined()
			}
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(9)

			// Breaker is open: further events produce no upsert attempts at all.
			const upsertCalls = mockVectorStore.upsertPoints.mock.calls.length
			await mockOnDidCreate({ fsPath: "/mock/workspace/src/after-breaker.ts" })
			await vi.advanceTimersByTimeAsync(10_000)
			expect(mockVectorStore.upsertPoints.mock.calls.length).toBe(upsertCalls)
		})

		it("does not open the breaker when only isolated files in a batch fail", async () => {
			await fileWatcher.initialize()

			const defaultReadFile = () => Buffer.from("test content")
			vi.mocked(vscode.workspace.fs.readFile).mockImplementation(async (uri: vscode.Uri) => {
				if (uri.fsPath.includes("bad")) {
					throw new Error("EACCES: unreadable file")
				}
				return defaultReadFile()
			})

			try {
				// Five batches in a row where exactly one of two files fails must never
				// count as a consecutive failure.
				for (let i = 0; i < 5; i++) {
					const batchPromise = waitForNextBatch()
					await mockOnDidCreate({ fsPath: `/mock/workspace/src/ok-${i}.ts` })
					await mockOnDidCreate({ fsPath: `/mock/workspace/src/bad-${i}.ts` })
					await vi.advanceTimersByTimeAsync(500)
					const summary = await batchPromise
					expect(
						summary.processedFiles.some((result: FileProcessingResult) => result.status === "success"),
					).toBe(true)
					expect(
						summary.processedFiles.some((result: FileProcessingResult) => result.status === "local_error"),
					).toBe(true)
				}

				// Breaker still closed: the next batch runs normally.
				const started = vi.fn()
				fileWatcher.onDidStartBatchProcessing(started)
				const batchPromise = waitForNextBatch()
				await mockOnDidCreate({ fsPath: "/mock/workspace/src/still-ok.ts" })
				await vi.advanceTimersByTimeAsync(500)
				await batchPromise
				expect(started).toHaveBeenCalledTimes(1)
			} finally {
				vi.mocked(vscode.workspace.fs.readFile).mockReset()
				vi.mocked(vscode.workspace.fs.readFile).mockResolvedValue(defaultReadFile())
			}
		})
	})

	describe("dispose", () => {
		it("should dispose of the watcher when disposed", async () => {
			await fileWatcher.initialize()
			fileWatcher.dispose()

			expect(mockWatcher.dispose).toHaveBeenCalled()
		})
	})
})
