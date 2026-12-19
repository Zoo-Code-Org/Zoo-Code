import * as vscode from "vscode"
import {
	BATCH_SEGMENT_THRESHOLD,
	MAX_BATCH_RETRIES,
	INITIAL_RETRY_DELAY_MS,
	CIRCUIT_BREAKER_BATCH_THRESHOLD,
} from "../constants"
import { RooIgnoreController } from "../../../core/ignore/RooIgnoreController"
import { Ignore } from "ignore"
import { scannerExtensions } from "../shared/supported-extensions"
import {
	IFileWatcher,
	FileProcessingResult,
	IEmbedder,
	IVectorStore,
	PointStruct,
	BatchProcessingSummary,
} from "../interfaces"
import { codeParser } from "./parser"
import { FilePreparation } from "./file-preparation"
import { CacheManager, PENDING_INDEX_HASH } from "../cache-manager"
import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"
import { sanitizeErrorMessage } from "../shared/validation-helpers"
import { Package } from "../../../shared/package"

/**
 * Implementation of the file watcher interface
 */
export class FileWatcher implements IFileWatcher {
	private readonly filePreparation: FilePreparation
	private ignoreInstance?: Ignore
	private fileWatcher?: vscode.FileSystemWatcher
	private ignoreController: RooIgnoreController
	private readonly ownsIgnoreController: boolean
	private watcherLifetime = new AbortController()
	private pendingBatch?: Promise<void>
	private pendingWrite?: Promise<void>
	private accumulatedEvents: Map<string, { uri: vscode.Uri; type: "create" | "change" | "delete" }> = new Map()
	private batchProcessDebounceTimer?: NodeJS.Timeout
	private readonly BATCH_DEBOUNCE_DELAY_MS = 500
	private readonly FILE_PROCESSING_CONCURRENCY_LIMIT = 10
	private readonly batchSegmentThreshold: number

	// Per-workspace circuit breaker. A permanently broken embedder or vector store
	// configuration used to re-trigger the failing pipeline on every file-system
	// event with no backoff, flooding CODE_INDEX_ERROR telemetry (issue #830).
	// After CIRCUIT_BREAKER_BATCH_THRESHOLD consecutive failed batches the watcher
	// stops consuming events entirely until it is recreated — which happens when
	// the embedder/vector-store configuration changes (CodeIndexManager
	// _recreateServices) or the workspace re-initializes the watcher.
	private consecutiveFailedBatches = 0
	private circuitBreakerOpen = false

	private _onDidStartBatchProcessing = new vscode.EventEmitter<string[]>()
	private _onBatchProgressUpdate = new vscode.EventEmitter<{
		processedInBatch: number
		totalInBatch: number
		currentFile?: string
	}>()
	private _onDidFinishBatchProcessing = new vscode.EventEmitter<BatchProcessingSummary>()

	/**
	 * Event emitted when a batch of files begins processing
	 */
	public get onDidStartBatchProcessing() {
		return this._onDidStartBatchProcessing.event
	}

	/**
	 * Event emitted to report progress during batch processing
	 */
	public get onBatchProgressUpdate() {
		return this._onBatchProgressUpdate.event
	}

	/**
	 * Event emitted when a batch of files has finished processing
	 */
	public get onDidFinishBatchProcessing() {
		return this._onDidFinishBatchProcessing.event
	}

	/**
	 * Creates a new file watcher
	 * @param workspacePath Path to the workspace
	 * @param context VS Code extension context
	 * @param embedder Optional embedder
	 * @param vectorStore Optional vector store
	 * @param cacheManager Cache manager
	 */
	constructor(
		private workspacePath: string,
		_context: vscode.ExtensionContext,
		private readonly cacheManager: CacheManager,
		private embedder?: IEmbedder,
		private vectorStore?: IVectorStore,
		ignoreInstance?: Ignore,
		ignoreController?: RooIgnoreController,
		batchSegmentThreshold?: number,
	) {
		this.ownsIgnoreController = !ignoreController
		this.ignoreController = ignoreController ?? new RooIgnoreController(workspacePath)
		if (ignoreInstance) {
			this.ignoreInstance = ignoreInstance
		}
		const getIgnoreController = () => this.ignoreController
		this.filePreparation = new FilePreparation({
			workspacePath: this.workspacePath,
			get ignoreController() {
				return getIgnoreController()
			},
			ignoreInstance: this.ignoreInstance,
			fileSystem: vscode.workspace.fs,
			cacheManager: this.cacheManager,
			parser: codeParser,
			embedder: this.embedder,
		})
		// Get the configurable batch size from VSCode settings, fallback to default
		// If not provided in constructor, try to get from VSCode settings
		if (batchSegmentThreshold !== undefined) {
			this.batchSegmentThreshold = batchSegmentThreshold
		} else {
			try {
				this.batchSegmentThreshold = vscode.workspace
					.getConfiguration(Package.name)
					.get<number>("codeIndex.embeddingBatchSize", BATCH_SEGMENT_THRESHOLD)
			} catch {
				// In test environment, vscode.workspace might not be available
				this.batchSegmentThreshold = BATCH_SEGMENT_THRESHOLD
			}
		}
	}

	/**
	 * Initializes the file watcher
	 */
	async initialize(): Promise<void> {
		if (this.fileWatcher) this.dispose()
		if (this.watcherLifetime.signal.aborted) {
			this.watcherLifetime = new AbortController()
			if (this.ownsIgnoreController) this.ignoreController = new RooIgnoreController(this.workspacePath)
		}
		const { signal } = this.watcherLifetime
		if (this.ownsIgnoreController) await this.ignoreController.initialize()
		if (signal.aborted) return

		// A fresh watcher subscription starts with a closed circuit breaker.
		this.consecutiveFailedBatches = 0
		this.circuitBreakerOpen = false

		// Create file watcher
		const filePattern = new vscode.RelativePattern(
			this.workspacePath,
			`**/*{${scannerExtensions.map((e) => e.substring(1)).join(",")}}`,
		)
		this.fileWatcher = vscode.workspace.createFileSystemWatcher(filePattern)

		// Register event handlers
		this.fileWatcher.onDidCreate((uri) => {
			if (!signal.aborted) void this.handleFileCreated(uri)
		})
		this.fileWatcher.onDidChange((uri) => {
			if (!signal.aborted) void this.handleFileChanged(uri)
		})
		this.fileWatcher.onDidDelete((uri) => {
			if (!signal.aborted) void this.handleFileDeleted(uri)
		})
		for (const [file, hash] of Object.entries(this.cacheManager.getAllHashes())) {
			if (hash === PENDING_INDEX_HASH && !this.accumulatedEvents.has(file)) {
				this.accumulatedEvents.set(file, { uri: vscode.Uri.file(file), type: "change" })
			}
		}
		if (this.accumulatedEvents.size > 0) this.scheduleBatchProcessing()
	}

	/**
	 * Disposes the file watcher
	 */
	dispose(): void {
		if (this.watcherLifetime.signal.aborted) return
		this.watcherLifetime.abort()
		this.fileWatcher?.dispose()
		this.fileWatcher = undefined
		if (this.ownsIgnoreController) this.ignoreController.dispose()
		if (this.batchProcessDebounceTimer) {
			clearTimeout(this.batchProcessDebounceTimer)
		}
		// Subscribers belong to the orchestrator. The same watcher can start again.
		for (const [file, event] of this.accumulatedEvents) {
			if (event.type !== "delete") this.markPending(file)
		}
		this.accumulatedEvents.clear()
	}

	/**
	 * Handles file creation events
	 * @param uri URI of the created file
	 */
	/** Wait only for a submitted storage operation. A retired embedding request may still be pending. */
	public async drainWrites(): Promise<void> {
		await this.pendingWrite?.catch(() => {})
	}

	private markPending(file: string): void {
		if (this.cacheManager.getHash(file) !== PENDING_INDEX_HASH) {
			this.cacheManager.updateHash(file, PENDING_INDEX_HASH)
		}
	}

	private async trackWrite(operation: () => Promise<void>): Promise<void> {
		const write = operation()
		this.pendingWrite = write
		try {
			await write
		} finally {
			this.pendingWrite = undefined
		}
	}

	private async handleFileCreated(uri: vscode.Uri): Promise<void> {
		this.accumulatedEvents.set(uri.fsPath, { uri, type: "create" })
		this.scheduleBatchProcessing()
	}

	/**
	 * Handles file change events
	 * @param uri URI of the changed file
	 */
	private async handleFileChanged(uri: vscode.Uri): Promise<void> {
		this.accumulatedEvents.set(uri.fsPath, { uri, type: "change" })
		this.scheduleBatchProcessing()
	}

	/**
	 * Handles file deletion events
	 * @param uri URI of the deleted file
	 */
	private async handleFileDeleted(uri: vscode.Uri): Promise<void> {
		this.accumulatedEvents.set(uri.fsPath, { uri, type: "delete" })
		this.scheduleBatchProcessing()
	}

	/**
	 * Schedules batch processing with debounce
	 */
	private scheduleBatchProcessing(): void {
		if (this.watcherLifetime.signal.aborted || this.circuitBreakerOpen) {
			// Circuit breaker is open: drop pending events instead of re-triggering
			// a permanently failing embedder/vector-store pipeline.
			this.accumulatedEvents.clear()
			return
		}
		if (this.batchProcessDebounceTimer) {
			clearTimeout(this.batchProcessDebounceTimer)
		}
		this.batchProcessDebounceTimer = setTimeout(() => {
			void this.triggerBatchProcessing().catch((error: unknown) =>
				console.error("File index batch failed:", error),
			)
		}, this.BATCH_DEBOUNCE_DELAY_MS)
	}

	/**
	 * Triggers processing of accumulated events
	 */
	private async triggerBatchProcessing(): Promise<void> {
		const { signal } = this.watcherLifetime
		if (signal.aborted || this.pendingBatch) return
		if (this.circuitBreakerOpen) {
			this.accumulatedEvents.clear()
			return
		}
		const ready = new Map<string, { uri: vscode.Uri; type: "create" | "change" | "delete" }>()
		for (const [file, event] of this.accumulatedEvents) {
			if (event.type !== "delete" && this.ignoreController.hasUnloadedRulesForDirectory(file)) {
				this.markPending(file)
				continue
			}
			const purge =
				event.type !== "delete" &&
				this.cacheManager.getHash(file) === PENDING_INDEX_HASH &&
				!this.ignoreController.validateAccess(file)
			ready.set(file, purge ? { ...event, type: "delete" } : event)
			this.accumulatedEvents.delete(file)
		}
		if (!ready.size) {
			if (this.accumulatedEvents.size) this.scheduleBatchProcessing()
			return
		}
		const pending = (this.pendingBatch = Promise.resolve().then(() => {
			if (signal.aborted) return
			this._onDidStartBatchProcessing.fire([...ready.keys()])
			return this.processBatch(ready, signal)
		}))
		try {
			await pending
		} finally {
			this.pendingBatch = undefined
			if (this.accumulatedEvents.size) this.scheduleBatchProcessing()
		}
	}

	/**
	 * Processes a batch of accumulated events
	 * @param eventsToProcess Map of events to process
	 */
	private async _handleBatchDeletions(
		signal: AbortSignal,
		batchResults: FileProcessingResult[],
		processedCountInBatch: number,
		totalFilesInBatch: number,
		paths: string[],
		explicit: boolean,
	): Promise<Error | undefined> {
		const vectorStore = this.vectorStore
		if (!signal.aborted && paths.length > 0 && vectorStore) {
			try {
				await this.trackWrite(async () => {
					await vectorStore.deletePointsByMultipleFilePaths(paths)
					for (const file of paths) {
						if (explicit) this.cacheManager.deleteHash(file)
						else this.cacheManager.updateHash(file, PENDING_INDEX_HASH)
					}
				})
				if (signal.aborted) return

				for (const path of explicit ? paths : []) {
					batchResults.push({ path, status: "success" })
					processedCountInBatch++
					this._onBatchProgressUpdate.fire({
						processedInBatch: processedCountInBatch,
						totalInBatch: totalFilesInBatch,
						currentFile: path,
					})
				}
			} catch (error: any) {
				if (signal.aborted) return
				const errorStatus = error?.status || error?.response?.status || error?.statusCode
				const errorMessage = error instanceof Error ? error.message : String(error)

				// Log telemetry for deletion error
				TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
					error: sanitizeErrorMessage(errorMessage),
					location: "deletePointsByMultipleFilePaths",
					errorType: "deletion_error",
					errorStatus: errorStatus,
				})

				// Mark all paths as error
				for (const path of paths) {
					batchResults.push({ path, status: "error", error: error as Error })
					processedCountInBatch++
					this._onBatchProgressUpdate.fire({
						processedInBatch: processedCountInBatch,
						totalInBatch: totalFilesInBatch,
						currentFile: path,
					})
				}
				return error as Error
			}
		}
		return undefined
	}

	private async _processFilesAndPrepareUpserts(
		signal: AbortSignal,
		filesToUpsertDetails: ReadonlyArray<{ path: string; uri: vscode.Uri; originalType: "create" | "change" }>,
		batchResults: FileProcessingResult[],
		processedCountInBatch: number,
		totalFilesInBatch: number,
		pathsToExplicitlyDelete: string[],
	): Promise<{
		pointsForBatchUpsert: PointStruct[]
		embeddingOutcomes: NonNullable<FileProcessingResult["embeddingOutcome"]>[]
		successfullyProcessedForUpsert: Array<{ path: string; newHash?: string }>
		processedCount: number
	}> {
		const pointsForBatchUpsert: PointStruct[] = []
		const embeddingOutcomes: NonNullable<FileProcessingResult["embeddingOutcome"]>[] = []
		const successfullyProcessedForUpsert: Array<{ path: string; newHash?: string }> = []

		for (let i = 0; i < filesToUpsertDetails.length; i += this.FILE_PROCESSING_CONCURRENCY_LIMIT) {
			if (signal.aborted) break
			const chunkToProcess = filesToUpsertDetails.slice(i, i + this.FILE_PROCESSING_CONCURRENCY_LIMIT)

			const chunkProcessingPromises = chunkToProcess.map(async (fileDetail) => {
				this._onBatchProgressUpdate.fire({
					processedInBatch: processedCountInBatch,
					totalInBatch: totalFilesInBatch,
					currentFile: fileDetail.path,
				})
				try {
					const result = await this.processFile(fileDetail.path, signal)
					return { path: fileDetail.path, result: result, error: undefined }
				} catch (e) {
					const error = e as Error
					console.error(`[FileWatcher] Unhandled exception processing file ${fileDetail.path}:`, e)
					return { path: fileDetail.path, result: undefined, error: error }
				}
			})

			const settledChunkResults = await Promise.allSettled(chunkProcessingPromises)
			if (signal.aborted) break

			for (const settledResult of settledChunkResults) {
				let resultPath: string | undefined

				if (settledResult.status === "fulfilled") {
					const { path, result, error: directError } = settledResult.value
					resultPath = path

					if (directError) {
						batchResults.push({ path, status: "error", error: directError })
					} else if (result) {
						if (result.embeddingOutcome) embeddingOutcomes.push(result.embeddingOutcome)
						if (result.status === "skipped" || result.status === "local_error") {
							batchResults.push(result)
						} else if (result.status === "processed_for_batching" && result.pointsToUpsert) {
							pointsForBatchUpsert.push(...result.pointsToUpsert)
							if (result.path && result.newHash) {
								successfullyProcessedForUpsert.push({ path: result.path, newHash: result.newHash })
							} else if (result.path && !result.newHash) {
								successfullyProcessedForUpsert.push({ path: result.path })
							}
						} else {
							batchResults.push({
								path,
								status: "error",
								error: new Error(
									`Unexpected result status from processFile: ${result.status} for file ${path}`,
								),
							})
						}
					} else {
						batchResults.push({
							path,
							status: "error",
							error: new Error(`Fulfilled promise with no result or error for file ${path}`),
						})
					}
				} else {
					const error = settledResult.reason as Error
					const rejectedPath = (settledResult.reason as any)?.path || "unknown"
					console.error("[FileWatcher] A file processing promise was rejected:", settledResult.reason)
					batchResults.push({
						path: rejectedPath,
						status: "error",
						error: error,
					})
				}

				if (!pathsToExplicitlyDelete.includes(resultPath || "")) {
					processedCountInBatch++
				}
				this._onBatchProgressUpdate.fire({
					processedInBatch: processedCountInBatch,
					totalInBatch: totalFilesInBatch,
					currentFile: resultPath,
				})
			}
		}

		return {
			pointsForBatchUpsert,
			embeddingOutcomes,
			successfullyProcessedForUpsert,
			processedCount: processedCountInBatch,
		}
	}

	private async _executeBatchUpsertOperations(
		signal: AbortSignal,
		pointsForBatchUpsert: PointStruct[],
		successfullyProcessedForUpsert: Array<{ path: string; newHash?: string }>,
		batchResults: FileProcessingResult[],
		overallBatchError?: Error,
	): Promise<Error | undefined> {
		const vectorStore = this.vectorStore
		if (successfullyProcessedForUpsert.length > 0 && vectorStore && !overallBatchError) {
			try {
				for (let i = 0; i < pointsForBatchUpsert.length; i += this.batchSegmentThreshold) {
					const batch = pointsForBatchUpsert.slice(i, i + this.batchSegmentThreshold)
					if (i === 0) for (const { path } of successfullyProcessedForUpsert) this.markPending(path)
					let retryCount = 0
					let upsertError: Error | undefined

					while (retryCount < MAX_BATCH_RETRIES) {
						if (signal.aborted) return overallBatchError
						try {
							await this.trackWrite(() => vectorStore.upsertPoints(batch))
							break
						} catch (error) {
							if (signal.aborted) return overallBatchError
							upsertError = error as Error
							retryCount++
							if (retryCount === MAX_BATCH_RETRIES) {
								// Log telemetry for upsert failure
								TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
									error: sanitizeErrorMessage(upsertError.message),
									location: "upsertPoints",
									errorType: "upsert_retry_exhausted",
									retryCount: MAX_BATCH_RETRIES,
								})
								throw new Error(
									`Failed to upsert batch after ${MAX_BATCH_RETRIES} retries: ${upsertError.message}`,
								)
							}
							await new Promise((resolve) =>
								setTimeout(resolve, INITIAL_RETRY_DELAY_MS * Math.pow(2, retryCount - 1)),
							)
						}
					}
				}

				if (signal.aborted) return overallBatchError
				for (const { path, newHash } of successfullyProcessedForUpsert) {
					if (newHash) {
						this.cacheManager.updateHash(path, newHash)
					}
					batchResults.push({ path, status: "success" })
				}
			} catch (error) {
				const err = error as Error
				overallBatchError = overallBatchError || err
				// Log telemetry for batch upsert error
				TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
					error: sanitizeErrorMessage(err.message),
					location: "executeBatchUpsertOperations",
					errorType: "batch_upsert_error",
					affectedFiles: successfullyProcessedForUpsert.length,
				})
				for (const { path } of successfullyProcessedForUpsert) {
					batchResults.push({ path, status: "error", error: err })
				}
			}
		} else if (overallBatchError && pointsForBatchUpsert.length > 0) {
			for (const { path } of successfullyProcessedForUpsert) {
				batchResults.push({ path, status: "error", error: overallBatchError })
			}
		}

		return overallBatchError
	}

	private async processBatch(
		eventsToProcess: Map<string, { uri: vscode.Uri; type: "create" | "change" | "delete" }>,
		signal: AbortSignal,
	): Promise<void> {
		if (signal.aborted) return
		const batchResults: FileProcessingResult[] = []
		const totalFilesInBatch = eventsToProcess.size

		// Initial progress update
		this._onBatchProgressUpdate.fire({
			processedInBatch: 0,
			totalInBatch: totalFilesInBatch,
			currentFile: undefined,
		})

		// Categorize events
		const pathsToExplicitlyDelete: string[] = []
		const filesToUpsertDetails: Array<{ path: string; uri: vscode.Uri; originalType: "create" | "change" }> = []

		for (const event of eventsToProcess.values()) {
			if (event.type === "delete") {
				pathsToExplicitlyDelete.push(event.uri.fsPath)
			} else {
				filesToUpsertDetails.push({
					path: event.uri.fsPath,
					uri: event.uri,
					originalType: event.type,
				})
			}
		}

		const explicitError = await this._handleBatchDeletions(
			signal,
			batchResults,
			0,
			totalFilesInBatch,
			pathsToExplicitlyDelete,
			true,
		)
		if (signal.aborted) return
		const replacementPaths = filesToUpsertDetails
			.filter(
				({ path, originalType }) =>
					(originalType === "change" || this.cacheManager.getHash(path) === PENDING_INDEX_HASH) &&
					this.ignoreController.validateAccess(path),
			)
			.map(({ path }) => path)
		const replacementError = await this._handleBatchDeletions(
			signal,
			batchResults,
			pathsToExplicitlyDelete.length,
			totalFilesInBatch,
			replacementPaths,
			false,
		)
		if (signal.aborted) return
		const blocked = new Set(replacementError ? replacementPaths : [])
		const { pointsForBatchUpsert, embeddingOutcomes, successfullyProcessedForUpsert } =
			await this._processFilesAndPrepareUpserts(
				signal,
				filesToUpsertDetails.filter(({ path }) => !blocked.has(path)),
				batchResults,
				pathsToExplicitlyDelete.length + blocked.size,
				totalFilesInBatch,
				pathsToExplicitlyDelete,
			)
		if (signal.aborted) return
		const upsertError = await this._executeBatchUpsertOperations(
			signal,
			pointsForBatchUpsert,
			successfullyProcessedForUpsert,
			batchResults,
		)
		const overallBatchError = upsertError ?? replacementError ?? explicitError
		if (signal.aborted) return

		// A single rejected input does not establish an embedding service failure.
		// Storage failures count at any batch size. File read and parse errors stay local.
		const allAttemptedEmbeddingsFailed =
			embeddingOutcomes.length >= 2 && embeddingOutcomes.every((outcome) => outcome === "failure")

		if (overallBatchError !== undefined || allAttemptedEmbeddingsFailed) {
			this.consecutiveFailedBatches++
		} else if (embeddingOutcomes.length > 0) {
			this.consecutiveFailedBatches = 0
		}

		if (!this.circuitBreakerOpen && this.consecutiveFailedBatches >= CIRCUIT_BREAKER_BATCH_THRESHOLD) {
			this.circuitBreakerOpen = true
			this.accumulatedEvents.clear()
			TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
				error: "File watcher stopped after repeated indexing failures",
				location: "FileWatcher.processBatch",
				errorType: "circuit_breaker_open",
				failedBatches: this.consecutiveFailedBatches,
			})
			console.error(
				`[FileWatcher] Circuit breaker opened after ${this.consecutiveFailedBatches} consecutive failed batches; ` +
					`dropping further file-system events for this workspace until the embedder or vector store configuration changes.`,
			)
		}

		// Finalize
		this._onDidFinishBatchProcessing.fire({
			processedFiles: batchResults,
			batchError: overallBatchError,
			circuitBreakerOpen: this.circuitBreakerOpen,
		})
		this._onBatchProgressUpdate.fire({
			processedInBatch: totalFilesInBatch,
			totalInBatch: totalFilesInBatch,
		})

		if (this.accumulatedEvents.size === 0) {
			this._onBatchProgressUpdate.fire({
				processedInBatch: 0,
				totalInBatch: 0,
				currentFile: undefined,
			})
		}
	}

	/**
	 * Processes a file
	 * @param filePath Path to the file to process
	 * @returns Promise resolving to processing result
	 */
	async processFile(filePath: string, signal = this.watcherLifetime.signal): Promise<FileProcessingResult> {
		return this.filePreparation.prepareFile(filePath, signal)
	}
}
