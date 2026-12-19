import { listFiles } from "../../glob/list-files"
import { Ignore } from "ignore"
import { RooIgnoreController } from "../../../core/ignore/RooIgnoreController"
import { stat } from "fs/promises"
import * as path from "path"
import { generateNormalizedAbsolutePath, generateRelativeFilePath } from "../shared/get-relative-path"
import { getWorkspacePathForContext } from "../../../utils/path"
import { scannerExtensions } from "../shared/supported-extensions"
import * as vscode from "vscode"
import { CodeBlock, ICodeParser, IEmbedder, IVectorStore, IDirectoryScanner } from "../interfaces"
import { createHash } from "crypto"
import { v5 as uuidv5 } from "uuid"
import pLimit from "p-limit"
import { Mutex } from "async-mutex"
import { CacheManager } from "../cache-manager"
import { t } from "../../../i18n"
import {
	QDRANT_CODE_BLOCK_NAMESPACE,
	MAX_FILE_SIZE_BYTES,
	MAX_LIST_FILES_LIMIT_CODE_INDEX,
	BATCH_SEGMENT_THRESHOLD,
	MAX_BATCH_RETRIES,
	INITIAL_RETRY_DELAY_MS,
	PARSING_CONCURRENCY,
	BATCH_PROCESSING_CONCURRENCY,
	MAX_PENDING_BATCHES,
} from "../constants"
import { isPathInIgnoredDirectory } from "../../glob/ignore-utils"
import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"
import { sanitizeErrorMessage } from "../shared/validation-helpers"
import { Package } from "../../../shared/package"

const INCOMPLETE_REPLACEMENT_HASH = "__incomplete_replacement__"

export class DirectoryScanner implements IDirectoryScanner {
	private readonly batchSegmentThreshold: number

	constructor(
		private readonly embedder: IEmbedder,
		private readonly qdrantClient: IVectorStore,
		private readonly codeParser: ICodeParser,
		private readonly cacheManager: CacheManager,
		private readonly ignoreInstance: Ignore,
		batchSegmentThreshold?: number,
	) {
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
	 * Recursively scans a directory for code blocks in supported files.
	 * @param directoryPath The directory to scan
	 * @param rooIgnoreController Optional RooIgnoreController instance for filtering
	 * @param context VS Code ExtensionContext for cache storage
	 * @param onError Optional error handler callback
	 * @returns Promise<{codeBlocks: CodeBlock[], stats: {processed: number, skipped: number}}> Array of parsed code blocks and processing stats
	 */
	public async scanDirectory(
		directory: string,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
		onFileParsed?: (fileBlockCount: number) => void,
		signal?: AbortSignal,
	): Promise<{ stats: { processed: number; skipped: number }; totalBlockCount: number }> {
		const directoryPath = directory
		// Capture workspace context at scan start
		const scanWorkspace = getWorkspacePathForContext(directoryPath)

		// Get all files recursively (handles .gitignore automatically)
		const [allPaths, _] = await listFiles(directoryPath, true, MAX_LIST_FILES_LIMIT_CODE_INDEX)

		// Filter out directories (marked with trailing '/')
		const filePaths = allPaths.filter((p) => !p.endsWith("/"))

		// Initialize RooIgnoreController if not provided
		const ignoreController = new RooIgnoreController(directoryPath)

		await ignoreController.initialize()

		// Filter paths using .rooignore
		const allowedPaths = ignoreController.filterPaths(filePaths)

		// Filter by supported extensions, ignore patterns, and excluded directories
		const supportedPaths = allowedPaths.filter((filePath) => {
			const ext = path.extname(filePath).toLowerCase()
			const relativeFilePath = generateRelativeFilePath(filePath, scanWorkspace)

			// Check if file is in an ignored directory using the shared helper
			// Use relative path to avoid matching parent directories outside the workspace
			if (isPathInIgnoredDirectory(relativeFilePath)) {
				return false
			}

			return scannerExtensions.includes(ext) && !this.ignoreInstance.ignores(relativeFilePath)
		})

		// Initialize tracking variables
		const processedFiles = new Set<string>()
		const fileHashes = new Map<string, string>()
		const failedFilePaths = new Set<string>()
		let processedCount = 0
		let skippedCount = 0

		// Initialize parallel processing tools
		const parseLimiter = pLimit(PARSING_CONCURRENCY) // Concurrency for file parsing
		const batchLimiter = pLimit(BATCH_PROCESSING_CONCURRENCY) // Concurrency for batch processing
		const mutex = new Mutex()

		// Shared batch accumulators (protected by mutex)
		let currentBatchBlocks: CodeBlock[] = []
		let currentBatchTexts: string[] = []
		let currentBatchFilePaths = new Set<string>()
		const activeBatchPromises = new Set<Promise<void>>()
		let pendingBatchCount = 0

		// Initialize block counter
		let totalBlockCount = 0

		const enqueueBatch = (batchBlocks: CodeBlock[], batchTexts: string[], batchFilePaths: Set<string>) => {
			pendingBatchCount++

			const batchPromise = batchLimiter(async () => {
				const succeeded = await this.processBatch(
					batchBlocks,
					batchTexts,
					scanWorkspace,
					onError,
					onBlocksIndexed,
				)
				if (!succeeded) {
					for (const filePath of batchFilePaths) {
						failedFilePaths.add(filePath)
					}
				}
			})
			activeBatchPromises.add(batchPromise)

			// Clean up completed promises to prevent memory accumulation
			const cleanupBatch = () => {
				activeBatchPromises.delete(batchPromise)
				pendingBatchCount--
			}
			void batchPromise.then(cleanupBatch, cleanupBatch)
		}

		// Process all files in parallel with concurrency control
		const parsePromises = supportedPaths.map((filePath) =>
			parseLimiter(async () => {
				// Check abort signal before processing each file
				if (signal?.aborted) return

				try {
					// Check file size
					const stats = await stat(filePath)
					if (stats.size > MAX_FILE_SIZE_BYTES) {
						skippedCount++ // Skip large files
						return
					}

					// Read file content
					const content = await vscode.workspace.fs
						.readFile(vscode.Uri.file(filePath))
						.then((buffer) => Buffer.from(buffer).toString("utf-8"))

					// Calculate current hash
					const currentFileHash = createHash("sha256").update(content).digest("hex")
					processedFiles.add(filePath)

					// Check against cache
					const cachedFileHash = this.cacheManager.getHash(filePath)
					const isNewFile = !cachedFileHash
					if (cachedFileHash === currentFileHash) {
						// File is unchanged
						skippedCount++
						return
					}

					// File is new or changed - parse it using the injected parser function
					const blocks = await this.codeParser.parseFile(filePath, { content, fileHash: currentFileHash })
					const fileBlockCount = blocks.length
					onFileParsed?.(fileBlockCount)
					processedCount++

					if (signal?.aborted) {
						throw new DOMException("Indexing aborted", "AbortError")
					}

					// Process embeddings if configured
					if (this.embedder && this.qdrantClient) {
						const blocksToIndex: Array<{ block: CodeBlock; trimmedContent: string }> = []
						for (const block of blocks) {
							const trimmedContent = block.content.trim()
							if (trimmedContent.length > 0) {
								blocksToIndex.push({ block, trimmedContent })
							}
						}

						if (!isNewFile) {
							await this.deletePointsForModifiedFile(filePath, signal)
							this.cacheManager.updateHash(filePath, INCOMPLETE_REPLACEMENT_HASH)
						}

						if (blocksToIndex.length === 0) {
							this.cacheManager.updateHash(filePath, currentFileHash)
							return
						}

						for (const { block, trimmedContent } of blocksToIndex) {
							const release = await mutex.acquire()
							try {
								currentBatchBlocks.push(block)
								currentBatchTexts.push(trimmedContent)
								currentBatchFilePaths.add(filePath)

								// Check abort signal before dispatching batch
								if (signal?.aborted) {
									throw new DOMException("Indexing aborted", "AbortError")
								}

								if (currentBatchBlocks.length >= this.batchSegmentThreshold) {
									// Wait if we've reached the maximum pending batches
									while (pendingBatchCount >= MAX_PENDING_BATCHES) {
										await Promise.race(activeBatchPromises)
										if (signal?.aborted) {
											throw new DOMException("Indexing aborted", "AbortError")
										}
									}

									// Transfer current batch data and reset accumulators
									const batchBlocks = currentBatchBlocks
									const batchTexts = currentBatchTexts
									const batchFilePaths = currentBatchFilePaths
									currentBatchBlocks = []
									currentBatchTexts = []
									currentBatchFilePaths = new Set<string>()

									enqueueBatch(batchBlocks, batchTexts, batchFilePaths)
								}
							} finally {
								release()
							}
						}

						totalBlockCount += fileBlockCount
						fileHashes.set(filePath, currentFileHash)
					} else {
						// Only update hash if not being processed in a batch
						this.cacheManager.updateHash(filePath, currentFileHash)
					}
				} catch (error) {
					// Re-throw AbortError — it's not a file processing error, just a user-initiated stop
					if (error instanceof DOMException && error.name === "AbortError") {
						throw error
					}
					console.error(`Error processing file ${filePath} in workspace ${scanWorkspace}:`, error)
					TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
						error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
						stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
						location: "scanDirectory:processFile",
					})
					if (onError) {
						onError(
							error instanceof Error
								? new Error(`${error.message} (Workspace: ${scanWorkspace}, File: ${filePath})`)
								: new Error(
										t("embeddings:scanner.unknownErrorProcessingFile", { filePath }) +
											` (Workspace: ${scanWorkspace})`,
									),
						)
					}
				}
			}),
		)

		// Wait for all parsing tasks to settle so in-flight work drains before an abort is surfaced.
		const parseResults = await Promise.allSettled(parsePromises)
		const parseRejection = parseResults.find(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		)

		// Drain in-flight batch writes before returning or rejecting on an aborted scan.
		if (parseRejection || signal?.aborted) {
			await Promise.allSettled(activeBatchPromises)
		}

		if (parseRejection) {
			throw parseRejection.reason
		}

		// Check abort signal before processing remaining batch
		if (signal?.aborted) {
			return {
				stats: {
					processed: processedCount,
					skipped: skippedCount,
				},
				totalBlockCount,
			}
		}

		// Process any remaining items in batch
		if (currentBatchBlocks.length > 0) {
			const release = await mutex.acquire()
			try {
				// Transfer current batch data and reset accumulators
				const batchBlocks = currentBatchBlocks
				const batchTexts = currentBatchTexts
				const batchFilePaths = currentBatchFilePaths
				currentBatchBlocks = []
				currentBatchTexts = []
				currentBatchFilePaths = new Set<string>()

				// Queue final batch processing
				enqueueBatch(batchBlocks, batchTexts, batchFilePaths)
			} finally {
				release()
			}
		}

		// Wait for all batch processing to complete
		await Promise.all(activeBatchPromises)

		// Commit file hashes only after every batch that contains the file's blocks succeeds.
		for (const [filePath, fileHash] of fileHashes) {
			if (!failedFilePaths.has(filePath)) {
				this.cacheManager.updateHash(filePath, fileHash)
			}
		}

		// Check abort signal before handling deleted files
		if (signal?.aborted) {
			return {
				stats: {
					processed: processedCount,
					skipped: skippedCount,
				},
				totalBlockCount,
			}
		}

		// Handle deleted files
		const oldHashes = this.cacheManager.getAllHashes()
		for (const cachedFilePath of Object.keys(oldHashes)) {
			if (!processedFiles.has(cachedFilePath)) {
				// File was deleted or is no longer supported/indexed
				if (this.qdrantClient) {
					try {
						await this.qdrantClient.deletePointsByFilePath(cachedFilePath)
						await this.cacheManager.deleteHash(cachedFilePath)
					} catch (error: any) {
						const errorStatus = error?.status || error?.response?.status || error?.statusCode
						const errorMessage = error instanceof Error ? error.message : String(error)

						console.error(
							`[DirectoryScanner] Failed to delete points for ${cachedFilePath} in workspace ${scanWorkspace}:`,
							error,
						)

						TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
							error: sanitizeErrorMessage(errorMessage),
							stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
							location: "scanDirectory:deleteRemovedFiles",
							errorStatus: errorStatus,
						})

						if (onError) {
							// Report error to error handler
							onError(
								error instanceof Error
									? new Error(
											`${error.message} (Workspace: ${scanWorkspace}, File: ${cachedFilePath})`,
										)
									: new Error(
											t("embeddings:scanner.unknownErrorDeletingPoints", {
												filePath: cachedFilePath,
											}) + ` (Workspace: ${scanWorkspace})`,
										),
							)
						}
						// Log error and continue processing instead of re-throwing
						console.error(`Failed to delete points for removed file: ${cachedFilePath}`, error)
					}
				}
			}
		}

		return {
			stats: {
				processed: processedCount,
				skipped: skippedCount,
			},
			totalBlockCount,
		}
	}

	private async processBatch(
		batchBlocks: CodeBlock[],
		batchTexts: string[],
		scanWorkspace: string,
		onError?: (error: Error) => void,
		onBlocksIndexed?: (indexedCount: number) => void,
	): Promise<boolean> {
		let attempts = 0

		while (attempts < MAX_BATCH_RETRIES) {
			attempts++
			try {
				// Create embeddings for batch
				const { embeddings } = await this.embedder.createEmbeddings(batchTexts)

				// Prepare points for Qdrant
				const points = batchBlocks.map((block, index) => {
					const normalizedAbsolutePath = generateNormalizedAbsolutePath(block.file_path, scanWorkspace)

					// Use segmentHash for unique ID generation to handle multiple segments from same line
					const pointId = uuidv5(block.segmentHash, QDRANT_CODE_BLOCK_NAMESPACE)

					return {
						id: pointId,
						vector: embeddings[index],
						payload: {
							filePath: generateRelativeFilePath(normalizedAbsolutePath, scanWorkspace),
							codeChunk: block.content,
							startLine: block.start_line,
							endLine: block.end_line,
							segmentHash: block.segmentHash,
						},
					}
				})

				// Upsert points to Qdrant
				await this.qdrantClient.upsertPoints(points)
				onBlocksIndexed?.(batchBlocks.length)
				return true
			} catch (error) {
				const lastError = error as Error
				console.error(
					`[DirectoryScanner] Error processing batch (attempt ${attempts}) in workspace ${scanWorkspace}:`,
					error,
				)
				TelemetryService.instance.captureEvent(TelemetryEventName.CODE_INDEX_ERROR, {
					error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
					stack: error instanceof Error ? sanitizeErrorMessage(error.stack || "") : undefined,
					location: "processBatch:retry",
					attemptNumber: attempts,
					batchSize: batchBlocks.length,
				})

				if (attempts < MAX_BATCH_RETRIES) {
					const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempts - 1)
					await new Promise((resolve) => setTimeout(resolve, delay))
				} else {
					console.error(`[DirectoryScanner] Failed to process batch after ${MAX_BATCH_RETRIES} attempts`)
					if (onError) {
						// Preserve the original error message from embedders which now have detailed i18n messages
						const errorMessage = lastError.message || "Unknown error"

						// For other errors, provide context
						onError(
							new Error(
								t("embeddings:scanner.failedToProcessBatchWithError", {
									maxRetries: MAX_BATCH_RETRIES,
									errorMessage,
								}),
							),
						)
					}
				}
			}
		}

		return false
	}

	private async deletePointsForModifiedFile(filePath: string, signal?: AbortSignal): Promise<void> {
		let attempts = 0
		let lastError: unknown

		while (attempts < MAX_BATCH_RETRIES) {
			attempts++
			if (signal?.aborted) {
				throw new DOMException("Indexing aborted", "AbortError")
			}
			try {
				await this.qdrantClient.deletePointsByMultipleFilePaths([filePath])
				if (signal?.aborted) {
					throw new DOMException("Indexing aborted", "AbortError")
				}
				return
			} catch (error) {
				lastError = error
				if (signal?.aborted) {
					throw new DOMException("Indexing aborted", "AbortError")
				}
				if (attempts < MAX_BATCH_RETRIES) {
					const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempts - 1)
					await new Promise((resolve) => setTimeout(resolve, delay))
				}
			}
		}

		const errorMessage = lastError instanceof Error ? lastError.message : String(lastError)
		throw new Error(`Failed to delete existing points for modified file: ${errorMessage}`, { cause: lastError })
	}
}
