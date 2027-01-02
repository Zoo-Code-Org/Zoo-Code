import * as fs from "fs"
import * as path from "path"
import { finished } from "node:stream/promises"
import { getErrorCode } from "../../utils/errorCode"

import { TerminalOutputPreviewSize, TERMINAL_PREVIEW_BYTES, PersistedCommandOutput } from "@roo-code/types"

/**
 * Configuration options for creating an OutputInterceptor instance.
 */
export interface OutputInterceptorOptions {
	/** Unique identifier for this command execution (typically a timestamp) */
	executionId: string
	/** ID of the task that initiated this command */
	taskId: string
	/** The command string being executed */
	command: string
	/** Directory path where command output artifacts will be stored */
	storageDir?: string
	/** Keep live captures out of the saved-output namespace until the caller publishes them. */
	stageOutput?: boolean
	/** Size category for the preview buffer (small/medium/large) */
	previewSize: TerminalOutputPreviewSize
}

/**
 * OutputInterceptor buffers terminal command output and spills to disk when threshold exceeded.
 *
 * This implements a "persisted output" pattern where large command outputs are saved to disk
 * files, with only a preview shown to the LLM. The LLM can then use the `read_command_output`
 * tool to retrieve full contents or search through the output.
 *
 * The interceptor uses a **head/tail buffer** strategy (inspired by Codex):
 * - 50% of the preview budget is allocated to the "head" (beginning of output)
 * - 50% of the preview budget is allocated to the "tail" (end of output)
 * - Middle content is dropped when output exceeds the preview threshold
 *
 * This approach ensures the LLM sees both:
 * - The beginning (command startup, environment info, early errors)
 * - The end (final results, exit codes, error summaries)
 *
 * @example
 * ```typescript
 * const interceptor = new OutputInterceptor({
 *   executionId: Date.now().toString(),
 *   taskId: 'task-123',
 *   command: 'npm test',
 *   storageDir: '/path/to/task/command-output',
 *   previewSize: 'medium',
 * });
 *
 * // Write output chunks as they arrive
 * interceptor.write('Running tests...\n');
 * interceptor.write('Test 1 passed\n');
 *
 * // Finalize and get the result
 * const result = interceptor.finalize();
 * // result.preview contains head + [omitted] + tail for display
 * // result.artifactPath contains path to full output if truncated
 * ```
 */
export class OutputInterceptor {
	/** Buffer for the head (beginning) of output */
	private headBuffer: string = ""
	/** Buffer for the tail (end) of output - rolling buffer that drops front when full */
	private tailBuffer: string = ""
	/** Number of bytes currently in the head buffer */
	private headBytes: number = 0
	/** Number of bytes currently in the tail buffer */
	private tailBytes: number = 0
	/** Number of bytes omitted from the middle */
	private omittedBytes: number = 0

	/**
	 * Pending chunks accumulated before spilling to disk.
	 * These contain ALL content (lossless) until we decide to spill.
	 * Once spilled, this array is cleared and subsequent writes go directly to disk.
	 */
	private pendingChunks: string[] = []

	private outputFile?: { stream: fs.WriteStream; completion: Promise<boolean> }
	private spillFailed = false
	private artifactPath: string | null
	private unverifiedPath?: string
	private completedPath?: Promise<string>
	private totalBytes: number = 0
	private overflowed = false
	private finalized = false
	private readonly previewBytes: number
	/** Budget for the head buffer (50% of total preview) */
	private readonly headBudget: number
	/** Budget for the tail buffer (50% of total preview) */
	private readonly tailBudget: number

	/**
	 * Creates a new OutputInterceptor instance.
	 *
	 * @param options - Configuration options for the interceptor
	 */
	constructor(options: OutputInterceptorOptions) {
		this.previewBytes = TERMINAL_PREVIEW_BYTES[options.previewSize]
		this.headBudget = Math.floor(this.previewBytes / 2)
		this.tailBudget = this.previewBytes - this.headBudget
		this.artifactPath = options.storageDir
			? path.join(
					options.storageDir,
					`cmd-${options.executionId}.${options.stageOutput ? process.pid + ".partial" : "txt"}`,
				)
			: null
	}

	/**
	 * Write a chunk of output to the interceptor.
	 *
	 * Output is first added to the head buffer until it's full (50% of preview budget).
	 * Subsequent output goes to a rolling tail buffer that keeps the most recent content.
	 *
	 * If the total output exceeds the preview threshold, the interceptor spills to disk
	 * for full output storage while maintaining head/tail buffers for the preview.
	 *
	 * @param chunk - The output string to write
	 *
	 * @example
	 * ```typescript
	 * interceptor.write('Building project...\n');
	 * interceptor.write('Compiling 42 files\n');
	 * ```
	 */
	write(chunk: string): void {
		if (this.finalized) return
		const chunkBytes = Buffer.byteLength(chunk, "utf8")
		this.totalBytes += chunkBytes

		// Always update the head/tail preview buffers
		this.addToPreviewBuffers(chunk)
		if (!this.artifactPath) {
			this.overflowed = this.omittedBytes > 0
			return
		}

		// Handle disk spilling for full output preservation
		if (!this.overflowed) {
			// Accumulate ALL chunks for lossless disk storage
			this.pendingChunks.push(chunk)

			if (this.totalBytes > this.previewBytes) {
				this.spillToDisk()
			}
		} else {
			// Already spilling - write directly to disk
			const stream = this.outputFile?.stream
			if (stream && !stream.destroyed && !this.spillFailed) stream.write(chunk)
		}
	}

	/**
	 * Add a chunk to the head/tail preview buffers using 50/50 split strategy.
	 *
	 * Fill head first until budget exhausted, then maintain a rolling tail buffer.
	 *
	 * @private
	 */
	private addToPreviewBuffers(chunk: string): void {
		let remaining = chunk
		let remainingBytes = Buffer.byteLength(chunk, "utf8")

		// First, fill the head buffer if there's room
		if (this.headBytes < this.headBudget) {
			const headRoom = this.headBudget - this.headBytes
			if (remainingBytes <= headRoom) {
				// Entire chunk fits in head
				this.headBuffer += remaining
				this.headBytes += remainingBytes
				return
			}
			// Split: part goes to head, rest goes to tail
			const headPortion = this.sliceByBytes(remaining, headRoom)
			this.headBuffer += headPortion
			this.headBytes += headRoom
			remaining = remaining.slice(headPortion.length)
			remainingBytes = Buffer.byteLength(remaining, "utf8")
		}

		// Add remainder to tail buffer
		this.addToTailBuffer(remaining, remainingBytes)
	}

	/**
	 * Add content to the rolling tail buffer, dropping old content as needed.
	 *
	 * @private
	 */
	private addToTailBuffer(chunk: string, chunkBytes: number): void {
		if (this.tailBudget === 0) {
			this.omittedBytes += chunkBytes
			return
		}

		// If this single chunk is larger than the tail budget, keep only the last tailBudget bytes
		if (chunkBytes >= this.tailBudget) {
			const tail = this.sliceByBytesFromEnd(chunk, this.tailBudget)
			const tailBytes = Buffer.byteLength(tail, "utf8")
			this.omittedBytes += this.tailBytes + chunkBytes - tailBytes
			this.tailBuffer = tail
			this.tailBytes = tailBytes
			return
		}

		// Append to tail
		this.tailBuffer += chunk
		this.tailBytes += chunkBytes

		// Trim from front if over budget
		this.trimTailToFit()
	}

	/**
	 * Trim the tail buffer from the front to fit within the tail budget.
	 *
	 * @private
	 */
	private trimTailToFit(): void {
		const excess = this.tailBytes - this.tailBudget
		if (excess <= 0) return
		let removed = 0
		let removeChars = 0
		for (const character of this.tailBuffer) {
			removed += Buffer.byteLength(character, "utf8")
			removeChars += character.length
			if (removed >= excess) break
		}
		this.omittedBytes += removed
		this.tailBytes -= removed
		this.tailBuffer = this.tailBuffer.slice(removeChars)
	}

	/**
	 * Slice a string to get approximately the first N bytes (UTF-8).
	 *
	 * @private
	 */
	private sliceByBytes(str: string, maxBytes: number): string {
		let bytes = 0
		let end = 0
		for (const character of str) {
			bytes += Buffer.byteLength(character, "utf8")
			if (bytes > maxBytes) break
			end += character.length
		}
		return str.slice(0, end)
	}

	/**
	 * Slice a string to get approximately the last N bytes (UTF-8).
	 *
	 * @private
	 */
	private sliceByBytesFromEnd(str: string, maxBytes: number): string {
		let bytes = 0
		let start = str.length
		while (start > 0 && bytes < maxBytes) {
			const previousPair = str.codePointAt(start - 2)
			const width = previousPair !== undefined && previousPair > 0xffff ? 2 : 1
			const character = str.slice(start - width, start)
			bytes += Buffer.byteLength(character, "utf8")
			if (bytes > maxBytes) break
			start -= width
		}
		return str.slice(start)
	}

	/**
	 * Spill buffered content to disk and switch to streaming mode.
	 *
	 * This is called automatically when the buffer exceeds the preview threshold.
	 * Creates the storage directory if it doesn't exist, writes the current buffer
	 * to the artifact file, and prepares for streaming subsequent output.
	 *
	 * @private
	 */
	private spillToDisk(): void {
		const artifactPath = this.artifactPath
		if (!artifactPath) return
		this.overflowed = true
		const chunks = this.pendingChunks
		this.pendingChunks = []
		try {
			const dir = path.dirname(artifactPath)
			if (!fs.existsSync(dir)) {
				try {
					// The task owns the parent directory. A late command cannot recreate it after deletion.
					fs.mkdirSync(dir)
				} catch (error) {
					if (getErrorCode(error) !== "EEXIST") throw error
				}
			}

			const stream = fs.createWriteStream(artifactPath, { flags: "wx" })
			// Observe failure before the first write, even if the command is still running.
			let opened = false
			stream.once("open", () => {
				opened = true
			})
			const closed = new Promise<void>((resolve) => stream.once("close", resolve))
			const completion = finished(stream, { cleanup: true }).then(
				() => true,
				async (error: unknown) => {
					this.recordSpillFailure(error)
					// Only remove output this stream opened, after releasing the file handle.
					if (opened) {
						await closed
						await fs.promises.unlink(artifactPath).catch((cleanupError: unknown) => {
							console.warn("[OutputInterceptor] Could not remove partial command output:", cleanupError)
						})
					}
					return false
				},
			)
			this.outputFile = { stream, completion }
			for (const chunk of chunks) stream.write(chunk)
		} catch (error) {
			this.recordSpillFailure(error)
		}
	}

	private recordSpillFailure(error: unknown): void {
		this.spillFailed = true
		console.warn("[OutputInterceptor] Could not save full command output:", error)
	}

	/**
	 * Finalize the interceptor and return the persisted output result.
	 *
	 * Closes any open file streams and waits for them to fully flush before returning.
	 * This ensures the artifact file is completely written and ready for reading.
	 *
	 * Returns a summary object containing:
	 * - A preview of the output (head + [omitted indicator] + tail)
	 * - The total byte count of all output
	 * - The path to the full output file (if truncated)
	 * - A flag indicating whether the output was truncated
	 *
	 * @returns The persisted command output summary
	 *
	 * @example
	 * ```typescript
	 * const result = await interceptor.finalize();
	 * console.log(`Preview: ${result.preview}`);
	 * console.log(`Total bytes: ${result.totalBytes}`);
	 * if (result.truncated) {
	 *   console.log(`Full output at: ${result.artifactPath}`);
	 * }
	 * ```
	 */
	async finalize(discard = false, ownsCapture?: () => Promise<boolean | undefined>): Promise<PersistedCommandOutput> {
		// Close write stream if open and wait for it to fully flush.
		// This ensures the artifact is completely written before we advertise the artifact_id.
		if (!this.finalized) {
			this.finalized = true
			this.outputFile?.stream.end()
		}
		const saved = await this.outputFile?.completion
		let file = saved && !this.spillFailed ? this.artifactPath : null
		if (!file && ownsCapture && this.unverifiedPath) file = this.unverifiedPath
		// A closed stream and an interrupted stream must remain distinguishable across host restarts.
		if (file?.endsWith(".partial")) {
			// The capture is still private here. A task may have been replaced during
			// stream closure. Only a checked capture can enter the recoverable namespace.
			const owned = ownsCapture ? ((await ownsCapture()) ?? (await ownsCapture())) : true
			this.unverifiedPath = undefined
			if (owned === undefined) {
				// An unreadable identity proves neither ownership nor replacement.
				this.unverifiedPath = file
				this.artifactPath = null
				file = null
			} else if (discard || !owned) {
				await fs.promises.unlink(file).catch((error: unknown) => {
					if (getErrorCode(error) !== "ENOENT")
						console.warn("Could not discard cancelled command capture", error)
				})
				this.artifactPath = null
				file = null
			} else {
				const complete = file.replace(/\.partial$/, ".ready")
				const partial = file
				this.completedPath ??= fs.promises
					.rename(partial, complete)
					.catch(async (error: unknown) => {
						// A Windows reader may deny deletion but still allow linking the closed capture.
						if (!["EBUSY", "EPERM", "EACCES"].includes(getErrorCode(error) ?? "")) throw error
						if (ownsCapture && !(await ownsCapture())) throw error
						try {
							await fs.promises.link(partial, complete)
						} catch (linkError) {
							// A temporary lock may have cleared on a volume without hard links.
							if (ownsCapture && !(await ownsCapture())) throw linkError
							await fs.promises.rename(partial, complete)
							return
						}
						await fs.promises
							.unlink(partial)
							.catch((cause) => console.warn("Could not remove staged capture", cause))
					})
					.then(() => complete)
				file = await this.completedPath.catch((error: unknown) => {
					this.recordSpillFailure(error)
					return null
				})
				this.artifactPath = file
			}
		}

		return {
			preview: this.getPreview(),
			totalBytes: this.totalBytes,
			artifactPath: file,
			truncated: this.overflowed,
		}
	}

	/** Read the bounded model preview without closing the running command's capture. */
	getPreview(): string {
		const omission = this.omittedBytes > 0 ? `\n[...${this.omittedBytes} bytes omitted...]\n` : ""
		return this.headBuffer + omission + this.tailBuffer
	}

	/**
	 * Get the current buffer content for UI display.
	 *
	 * Returns the combined head + tail content for real-time UI updates.
	 * Note: Does not include the omission indicator to avoid flickering during streaming.
	 *
	 * @returns The current buffer content as a string
	 */
	getBufferForUI(): string {
		// For UI, return combined head + tail without omission indicator
		// This provides a smoother streaming experience
		return this.headBuffer + this.tailBuffer
	}

	/**
	 * Get the artifact file path for this command execution.
	 *
	 * Returns the path where the full output would be/is stored on disk.
	 * The file may not exist if output hasn't exceeded the preview threshold.
	 *
	 * @returns The absolute path to the artifact file
	 */
	getArtifactPath(): string | null {
		return this.artifactPath
	}

	/**
	 * Check if the output has been spilled to disk.
	 *
	 * @returns `true` if output exceeded threshold and was written to disk
	 */
	hasSpilledToDisk(): boolean {
		return this.outputFile !== undefined && !this.spillFailed
	}

	/**
	 * Remove all command output artifact files from a directory.
	 *
	 * Deletes all files matching the pattern `cmd-*.txt` in the specified directory.
	 * This is typically called when a task is cleaned up or reset.
	 *
	 * @param storageDir - The directory containing artifact files to clean
	 *
	 * @example
	 * ```typescript
	 * await OutputInterceptor.cleanup('/path/to/task/command-output');
	 * ```
	 */
	static async cleanup(storageDir: string): Promise<void> {
		try {
			const files = await fs.promises.readdir(storageDir)
			for (const file of files) {
				if (file.startsWith("cmd-")) {
					await fs.promises.unlink(path.join(storageDir, file)).catch(() => {})
				}
			}
		} catch {
			// Directory doesn't exist, nothing to clean
		}
	}

	/**
	 * Remove artifact files that are NOT in the provided set of execution IDs.
	 *
	 * This is used for selective cleanup, preserving artifacts that are still
	 * referenced in the conversation history while removing orphaned files.
	 *
	 * @param storageDir - The directory containing artifact files
	 * @param executionIds - Set of execution IDs to preserve (files NOT in this set are deleted)
	 *
	 * @example
	 * ```typescript
	 * // Keep only artifacts for executions 123 and 456
	 * const keepIds = new Set(['123', '456']);
	 * await OutputInterceptor.cleanupByIds('/path/to/command-output', keepIds);
	 * ```
	 */
	static async cleanupByIds(storageDir: string, executionIds: Set<string>): Promise<void> {
		try {
			const files = await fs.promises.readdir(storageDir)
			for (const file of files) {
				const match = file.match(/^cmd-(\d+)\.txt$/)
				if (match && !executionIds.has(match[1])) {
					await fs.promises.unlink(path.join(storageDir, file)).catch(() => {})
				}
			}
		} catch {
			// Directory doesn't exist, nothing to clean
		}
	}
}
