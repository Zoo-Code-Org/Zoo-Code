// npx vitest services/code-index/processors/__tests__/file-watcher.spec.ts

import { createHash } from "crypto"
import * as vscode from "vscode"

import { RooIgnoreController } from "../../../../core/ignore/RooIgnoreController"
import { FileWatcher } from "../file-watcher"
import { FilePreparation } from "../file-preparation"
import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"
import { codeParser } from "../parser"
import type { BatchProcessingSummary, FileProcessingResult } from "../../interfaces"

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
			validateAccess: vi.fn().mockReturnValue(true),
			dispose: vi.fn(),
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

	it("leaves initialization and disposal of a supplied ignore controller to its owner", async () => {
		const ignoreController = new RooIgnoreController("/mock/workspace")
		const watcher = new FileWatcher(
			"/mock/workspace",
			mockContext,
			mockCacheManager,
			mockEmbedder,
			mockVectorStore,
			mockIgnoreInstance,
			ignoreController,
		)

		await watcher.initialize()
		watcher.dispose()

		expect(ignoreController.initialize).not.toHaveBeenCalled()
		expect(ignoreController.dispose).not.toHaveBeenCalled()
	})

	it("keeps the cache and avoids upserting when vector deletion fails", async () => {
		const uri = vscode.Uri.file("/mock/workspace/src/existing.ts")
		const cachedHash = "previous-hash"
		mockCacheManager.getHash.mockReturnValue(cachedHash)
		mockVectorStore.deletePointsByMultipleFilePaths.mockRejectedValueOnce(new Error("deletion unavailable"))
		await fileWatcher["processBatch"](new Map([[uri.fsPath, { uri, type: "change" }]]))

		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([uri.fsPath])
		expect(mockCacheManager.deleteHash).not.toHaveBeenCalled()
		expect(mockCacheManager.updateHash).not.toHaveBeenCalled()
		expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
	})

	it.each(["delete", "change"] as const)(
		"invalidates hashes for a cancelled batch after %s removes its points",
		async (eventType) => {
			let finishDeletion!: () => void
			mockVectorStore.deletePointsByMultipleFilePaths.mockReturnValueOnce(
				new Promise<void>((resolve) => {
					finishDeletion = resolve
				}),
			)
			const removed = vscode.Uri.file("/mock/workspace/src/removed.ts")
			const hashes = new Map([[removed.fsPath, createHash("sha256").update("test content").digest("hex")]])
			mockCacheManager.getHash.mockImplementation((path: string) => hashes.get(path))
			mockCacheManager.deleteHash.mockImplementation((path: string) => hashes.delete(path))
			mockCacheManager.updateHash.mockImplementation((path: string, hash: string) => hashes.set(path, hash))
			vi.mocked(vscode.workspace.fs.readFile).mockResolvedValue(Buffer.from("test content"))
			const added = vscode.Uri.file("/mock/workspace/src/added.ts")
			const batch = fileWatcher["processBatch"](
				new Map([
					[removed.fsPath, { uri: removed, type: eventType }],
					[added.fsPath, { uri: added, type: "create" }],
				]),
			)
			await vi.waitFor(() => expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledOnce())
			fileWatcher.dispose()
			await fileWatcher.initialize()
			finishDeletion()
			await batch

			expect(vscode.workspace.fs.readFile).not.toHaveBeenCalled()
			expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
			expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
			expect(hashes.get(removed.fsPath)).toBe(eventType === "change" ? "incomplete-index" : undefined)

			const restored = await fileWatcher.processFile(removed.fsPath)
			expect(restored.status).toBe("processed_for_batching")
			expect(mockEmbedder.createEmbeddings).toHaveBeenCalledOnce()
		},
	)

	it.each([true, false])(
		"never writes a second segment or retries after disposal (first write succeeds=%s)",
		async (succeeds) => {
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
			let finishWrite!: () => void
			let failWrite!: (error: Error) => void
			let startWrite!: () => void
			const started = new Promise<void>((resolve) => {
				startWrite = resolve
			})
			const pending = new Promise<void>((resolve, reject) => {
				finishWrite = resolve
				failWrite = reject
			})
			mockVectorStore.upsertPoints.mockImplementationOnce(() => {
				startWrite()
				return pending
			})
			const files = ["first.ts", "second.ts"].map((file) => {
				const uri = vscode.Uri.file(`/mock/workspace/src/${file}`)
				return [uri.fsPath, { uri, type: "create" }] as const
			})
			mockEmbedder.createEmbeddings.mockResolvedValue({ embeddings: [[0.1], [0.2]] })
			const processing = fileWatcher["processBatch"](new Map(files))
			await started
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			const markers = files.map(([file]) => [file, "incomplete-index"])
			expect(mockCacheManager.updateHash.mock.calls).toEqual(markers)
			fileWatcher.dispose()
			if (succeeds) finishWrite()
			else failWrite(new Error("upsert failed"))
			await processing
			await vi.runOnlyPendingTimersAsync()

			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			expect(mockCacheManager.updateHash.mock.calls).toEqual(markers)
		},
	)

	it("waits for the old writer and then clears an interrupted file before rebuilding it", async () => {
		let finishWrite!: () => void
		let startWrite!: () => void
		const pendingWrite = new Promise<void>((resolve) => {
			finishWrite = resolve
		})
		const started = new Promise<void>((resolve) => {
			startWrite = resolve
		})
		mockVectorStore.upsertPoints.mockImplementationOnce(() => {
			startWrite()
			return pendingWrite
		})
		const hashes = new Map<string, string>()
		mockCacheManager.getHash.mockImplementation((file: string) => hashes.get(file))
		mockCacheManager.updateHash.mockImplementation((file: string, hash: string) => hashes.set(file, hash))
		const uri = vscode.Uri.file("/mock/workspace/src/retry.ts")
		const event = new Map([[uri.fsPath, { uri, type: "create" as const }]])
		const oldListener = vi.fn()
		fileWatcher.onDidFinishBatchProcessing(oldListener)
		const old = fileWatcher["processBatch"](event)
		await started
		fileWatcher.dispose()
		await fileWatcher.initialize()
		const replacementListener = vi.fn()
		fileWatcher.onDidFinishBatchProcessing(replacementListener)
		const replacement = fileWatcher["processBatch"](event)
		await Promise.resolve()
		try {
			expect(mockVectorStore.upsertPoints).toHaveBeenCalledOnce()
			expect(mockVectorStore.deletePointsByMultipleFilePaths).not.toHaveBeenCalled()
			expect(hashes.get(uri.fsPath)).toBe("incomplete-index")
		} finally {
			finishWrite()
			await Promise.all([old, replacement])
		}
		expect(oldListener).not.toHaveBeenCalled()
		expect(replacementListener).toHaveBeenCalledOnce()
		expect(mockVectorStore.deletePointsByMultipleFilePaths).toHaveBeenCalledExactlyOnceWith([uri.fsPath])
		expect(mockVectorStore.upsertPoints).toHaveBeenCalledTimes(2)
		expect(mockVectorStore.deletePointsByMultipleFilePaths.mock.invocationCallOrder[0]).toBeLessThan(
			mockVectorStore.upsertPoints.mock.invocationCallOrder[1],
		)
		expect(hashes.get(uri.fsPath)).toBe(createHash("sha256").update("test content").digest("hex"))
	})

	it("does not start embedding a file whose parsing outlasts the watcher", async () => {
		let finishParsing!: (blocks: Awaited<ReturnType<typeof codeParser.parseFile>>) => void
		const parse = vi.mocked(codeParser.parseFile)
		const blocks = await codeParser.parseFile("/mock/workspace/src/file.ts")
		parse.mockClear()
		parse.mockReturnValueOnce(
			new Promise((resolve) => {
				finishParsing = resolve
			}),
		)

		const uri = vscode.Uri.file("/mock/workspace/src/file.ts")
		const batch = fileWatcher["processBatch"](new Map([[uri.fsPath, { uri, type: "create" }]]))
		await vi.waitFor(() => expect(parse).toHaveBeenCalledOnce())
		fileWatcher.dispose()
		finishParsing(blocks)
		await batch

		expect(mockEmbedder.createEmbeddings).not.toHaveBeenCalled()
		expect(mockVectorStore.upsertPoints).not.toHaveBeenCalled()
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
			expect(prepare).toHaveBeenNthCalledWith(1, path, expect.any(AbortSignal))
			expect(result).toBe(await prepare.mock.results[0].value)
			expect(result.status).toBe("processed_for_batching")
			expect(result.pointsToUpsert).toHaveLength(1)
			expect(vscode.workspace.fs.stat).toHaveBeenCalledWith(vscode.Uri.file(path))
			expect(vscode.workspace.fs.readFile).toHaveBeenCalledWith(vscode.Uri.file(path))
			const secondPath = "/mock/workspace/src/second.ts"
			const secondResult = await fileWatcher.processFile(secondPath)
			expect(prepare).toHaveBeenCalledTimes(2)
			expect(prepare).toHaveBeenNthCalledWith(2, secondPath, expect.any(AbortSignal))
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
			expect(fileWatcher["ignoreController"].initialize).toHaveBeenCalledOnce()
			expect(fileWatcher["ignoreController"].dispose).toHaveBeenCalledOnce()
		})
	})
})
