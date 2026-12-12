import path from "path"
import fs from "fs/promises"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS, RooCodeEventName } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath, createDirectoriesForFile } from "../../utils/fs"
import { stripLineNumbers, everyLineHasLineNumbers } from "../../integrations/misc/extract-text"
import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { unescapeHtmlEntities } from "../../utils/text-normalization"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { convertNewFileToUnifiedDiff, computeDiffStats, sanitizeUnifiedDiff } from "../diff/stats"
import type { ToolUse } from "../../shared/tools"
import type { WriteSaveResults } from "../../integrations/editor/DiffViewProvider"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface WriteToFileParams {
	path: string
	content: string
}

/**
 * Per-task partial-streaming state tracked by WriteToFileTool.
 */
interface TaskPartialStreamState {
	/** Last path seen during streaming; undefined until the first delta. */
	lastSeenPartialPath: string | undefined
	/** True once a streaming delta hit a fatal filesystem error. */
	streamFailed: boolean
	/** The original filesystem error of the failed streaming delta, reported once
	 * by onParameterParseFailure() when the final block fails to parse (so
	 * execute() never runs and would never report it). */
	streamError: Error | undefined
	/** The task that owns this state; target for abort-listener deregistration. */
	task: Task
	/** TaskAborted listener that tears this state down; registered once per task. */
	abortCleanup: () => void
}

export class WriteToFileTool extends BaseTool<"write_to_file"> {
	readonly name = "write_to_file" as const

	/**
	 * Per-task partial-streaming state, keyed by task id (taskId + instanceId).
	 *
	 * All per-task fields live in one object per task so that resetTaskPartialState() /
	 * resetPartialState() cannot clear a subset of them and leak the rest (abort
	 * listener, failure mark, path-stabilization entry) for an abandoned stream.
	 *
	 * This deliberately diverges from the sibling streaming tools (ApplyDiffTool,
	 * EditFileTool, SearchReplaceTool, EditTool), which rely on BaseTool's singleton
	 * lastSeenPartialPath / resetPartialState and keep no failure state. The divergence is
	 * intentional, for two reasons:
	 *
	 * 1. Only this tool's handlePartial performs failure-prone streaming work
	 *    (diffViewProvider.open/update, which can throw EACCES/EROFS); the siblings only
	 *    send a task.ask preview. Without per-task failure tracking, every later delta for
	 *    a failed path would re-attempt the failing operation and re-spawn a partial tool
	 *    message.
	 *
	 * 2. The tool instance is a module-level singleton shared by every task, including
	 *    tasks from different ClineProvider instances (e.g. sidebar and tab-panel
	 *    providers, which activate independently). A single provider streams at most one
	 *    task at a time — TaskScheduler gates task.run() at maxConcurrency=1 and
	 *    delegation disposes the parent before the child starts — so per-task keying is
	 *    reachable specifically across providers, where two providers can stream
	 *    write_to_file concurrently through this same singleton.
	 *
	 * Lifting this per-task keying into BaseTool for all streaming tools is a follow-up
	 * (separate PR); it is deliberately not done here.
	 */
	private taskPartialStreamState = new Map<string, TaskPartialStreamState>()

	private getPartialStreamFailureKey(task: Task): string {
		return `${task.taskId}.${task.instanceId}`
	}

	/**
	 * Get this task's partial stream state, creating it on first use and registering the
	 * TaskAborted teardown listener exactly once per task.
	 */
	private getTaskPartialStreamState(task: Task): TaskPartialStreamState {
		const key = this.getPartialStreamFailureKey(task)
		const existing = this.taskPartialStreamState.get(key)
		if (existing) {
			return existing
		}

		const state: TaskPartialStreamState = {
			lastSeenPartialPath: undefined,
			streamFailed: false,
			streamError: undefined,
			task,
			abortCleanup: () => this.resetTaskPartialState(task),
		}
		this.taskPartialStreamState.set(key, state)
		task.once(RooCodeEventName.TaskAborted, state.abortCleanup)
		return state
	}

	private hasPathStabilizedForTask(state: TaskPartialStreamState, partialPath: string | undefined): boolean {
		// Stryker disable next-line ConditionalExpression: the `!== undefined` clause is redundant: when
		// lastSeenPartialPath is undefined, the second clause only matches an undefined partialPath, which
		// the `!!partialPath` in the return value rejects either way -- no test can distinguish the two.
		const pathHasStabilized = state.lastSeenPartialPath !== undefined && state.lastSeenPartialPath === partialPath
		state.lastSeenPartialPath = partialPath
		return pathHasStabilized && !!partialPath
	}

	/**
	 * The streaming failure retained for this task, if any. presentAssistantMessage's
	 * missing-nativeArgs guard runs before handle(), so it must surface this error
	 * itself - and before teardownAfterInvalidToolCall() (or clearTaskState()) releases
	 * the state that holds it.
	 */
	public getRetainedStreamError(task: Task): Error | undefined {
		return this.taskPartialStreamState.get(this.getPartialStreamFailureKey(task))?.streamError
	}

	/**
	 * Clear a task's partial-stream state from a disposal path that does not abort first.
	 * Task.dispose() removes every listener, so a task disposed directly (for example
	 * ClineProvider.cleanupFailedHistoryTask()) never fires the TaskAborted cleanup and
	 * this map would keep the disposed task and its diff-view provider.
	 */
	public clearTaskState(task: Task): void {
		// Identity-checked, like the teardown release above: the entry is dropped only when the map
		// still holds THIS task's state object. The key is taskId + instanceId and instanceId is
		// minted by crypto.randomUUID() in the Task constructor, so a second instance of the same
		// history item does not inherit it - but this caller disposes the task it is clearing for,
		// and a clear that matched only the key could still drop an entry a live stream had just
		// re-created under the same taskId. Checking identity keeps that guarantee independent of
		// how instanceId is minted.
		const state = this.taskPartialStreamState.get(this.getPartialStreamFailureKey(task))
		if (state && state.task !== task) {
			return
		}
		this.resetTaskPartialState(task)
	}

	/**
	 * One teardown for a write_to_file call that never reached handle(): the
	 * missing-nativeArgs guard in presentAssistantMessage and the parse-failure
	 * boundary in onParameterParseFailure. Both must do the same steps in the same
	 * order, and neither may skip the revert:

	 * 1. revert the streamed diff, so a user save cannot persist content the task
	 *    never approved (reset() alone leaves the document dirty with it),
	 * 2. release this task's per-task stream state, so the abort listener and the
	 *    streamFailed guard do not outlive a call that will never run execute(),
	 * 3. reset the diff view provider,
	 * 4. report the hazard only when the revert failed: the editor may still show
	 *    unapproved content, and the user has to be able to tell that from the UI.

	 * The revert runs before the state release because, when it fails, the document
	 * can still hold that unapproved content and the recovery state has to exist
	 * while the outcome is decided and reported.

	 * Identity-checked like clearTaskState: when the map holds another task's state,
	 * nothing is released, so a teardown for a disposed task cannot drop an entry a
	 * live stream for the same history item just created. Every step catches its own
	 * failure, so a later step still runs when an earlier one throws.
	 */
	public async teardownAfterInvalidToolCall(task: Task): Promise<void> {
		const state = this.taskPartialStreamState.get(this.getPartialStreamFailureKey(task))
		if (state && state.task !== task) {
			return
		}
		const reverted = await this.revertDiffChangesBeforeReset(task)
		this.resetTaskPartialState(task)
		await this.resetDiffViewAfterWrite(task)
		if (!reverted) {
			await this.reportRevertFailure(task)
		}
	}
	/**
	 * Release this task's stream entry only while the map still holds THIS object.
	 * A newer stream for the same task must not be dropped by an older failure's
	 * cleanup, which would also deregister the newer stream's abort listener.
	 */
	private releaseTaskPartialStateByIdentity(state: TaskPartialStreamState): void {
		if (this.taskPartialStreamState.get(this.getPartialStreamFailureKey(state.task)) === state) {
			this.resetTaskPartialState(state.task)
		}
	}

	private resetTaskPartialState(task: Task): void {
		const key = this.getPartialStreamFailureKey(task)
		const state = this.taskPartialStreamState.get(key)
		if (!state) {
			return
		}
		state.task.off(RooCodeEventName.TaskAborted, state.abortCleanup)
		this.taskPartialStreamState.delete(key)
	}

	/**
	 * Whether this task's partial stream is still the live one. handlePartial() awaits
	 * provider state, a filesystem probe, task.ask() and diffViewProvider.open() before it
	 * touches the diff view; a cancellation during any of those awaits runs the TaskAborted
	 * teardown (or a direct clearTaskState), which deletes this entry. Continuing would
	 * re-ask, re-open a diff view, or stream a partial delta into a view the teardown has
	 * already released for a task the user cancelled. Identity, not presence: a re-created
	 * entry for the same key belongs to a new stream, and this one must not write into it.
	 */
	private isPartialStreamStillLive(task: Task, state: TaskPartialStreamState): boolean {
		return this.taskPartialStreamState.get(this.getPartialStreamFailureKey(task)) === state
	}

	private async resetDiffViewAfterWrite(task: Task): Promise<void> {
		await task.diffViewProvider.reset().catch((resetError) => {
			console.error("Error resetting write_to_file diff view:", resetError)
		})
	}

	/**
	 * Restore the diff editor document to its pre-streaming state and close the view.
	 *
	 * reset() clears the provider's state but leaves the diff document dirty with the
	 * streamed content; a user save would then persist a write the task never completed
	 * (denied or failed before approval). Must run BEFORE resetDiffViewAfterWrite(),
	 * since reset() clears the state revertChanges() relies on. No-op when no diff view
	 * is open. Failures are logged and reported through the return value: the caller
	 * must not treat the teardown as complete when this returns false, because the
	 * document may still hold the unapproved content, but the remaining cleanup (reset,
	 * per-task state teardown) still runs so the task is not left half-torn-down.
	 */
	private async revertDiffChangesBeforeReset(task: Task): Promise<boolean> {
		try {
			await task.diffViewProvider.revertChanges()
			return true
		} catch (revertError) {
			console.error("Error reverting write_to_file diff view changes:", revertError)
			return false
		}
	}

	private async finalizePartialToolAskAfterFailure(task: Task, text?: string): Promise<void> {
		await task.finalizePartialToolAsk(text).catch((finalizeError) => {
			console.error("Error finalizing write_to_file partial tool ask:", finalizeError)
		})
	}

	/**
	 * Surface a failed rollback to the user. The hazard has to be visible in the chat,
	 * not only in the console: the editor may still hold content the task never
	 * approved and a save of it would land an unauthorized write. A failing say must
	 * not abort the teardown - a retained streaming error still has to reach the user
	 * through handleError - so its failure is logged only, matching the other cleanup
	 * helpers in this file.
	 */
	private async reportRevertFailure(task: Task): Promise<void> {
		await task
			.say(
				"error",
				"write_to_file: the diff editor could not be restored after the failed tool call, so it may still show unapproved content. Do not save that editor.",
			)
			.catch((sayError) => {
				console.error("Error reporting write_to_file rollback failure:", sayError)
			})
	}

	/**
	 * Cleanup for a failed partial stream: restore the diff document, close the view,
	 * and - when the restore itself failed - tell the user the editor may still hold
	 * unapproved content, the same way the parse-failure teardown does. Without the
	 * report, a failed rollback here is invisible: the stream error that triggered the
	 * cleanup is a different failure and is reported elsewhere.
	 */
	private async cleanupFailedPartialStream(task: Task): Promise<void> {
		const reverted = await this.revertDiffChangesBeforeReset(task)
		await this.resetDiffViewAfterWrite(task)
		if (!reverted) {
			await this.reportRevertFailure(task)
		}
	}

	/**
	 * Teardown boundary for the handle() parse-failure path, where execute() never
	 * runs and therefore its finally (resetTaskPartialState) never runs either.
	 *
	 * Tears down the per-task stream state: otherwise the abort listener leaks for
	 * the task's lifetime, and when a streaming delta had failed, the streamFailed
	 * guard would suppress the diff preview of every later write_to_file in this
	 * task. Restores the diff document: streaming may have opened it with
	 * unapproved partial content, and execute()'s error cleanup (revert + reset)
	 * never fires on this path, so a user save could persist the content without
	 * the teardown here. When a streaming delta already hit a fatal filesystem
	 * error, that error is what the user can act on, so report it with the same
	 * "writing file" context execute()'s catch uses, and suppress the incidental
	 * parse error.
	 */
	override async onParameterParseFailure(task: Task, callbacks: ToolCallbacks, parseError: Error): Promise<boolean> {
		const state = this.taskPartialStreamState.get(this.getPartialStreamFailureKey(task))
		if (!state) {
			return false
		}
		// Streaming may have opened the diff view with unapproved partial content and
		// execute() never runs on this path, so its error cleanup never fires. Run the
		// one teardown this file owns: revert, release this task's stream state, reset
		// the view, then report only a failed revert. Both helpers no-op when no view is
		// open. `state` stays readable after the map entry is dropped: it is a live
		// object reference, and its streamError is reported below.
		await this.teardownAfterInvalidToolCall(task)
		if (!state.streamError) {
			return false
		}
		void parseError
		await callbacks.handleError("writing file", state.streamError)
		return true
	}

	override resetPartialState(): void {
		super.resetPartialState()
		for (const state of this.taskPartialStreamState.values()) {
			state.task.off(RooCodeEventName.TaskAborted, state.abortCleanup)
		}
		this.taskPartialStreamState.clear()
	}

	async execute(params: WriteToFileParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, handleError, askApproval } = callbacks
		const relPath = params.path
		let newContent = params.content
		// Set when this execute() opens its own partial tool ask (diff-view branch), so
		// the catch below can finalize it. Undefined on the saveDirectly branch.
		let pendingPartialAsk: string | undefined

		if (!relPath) {
			task.consecutiveMistakeCount++
			task.recordToolError("write_to_file")
			pushToolResult(await task.sayAndCreateMissingParamError("write_to_file", "path"))

			// Returning here skips the try/catch teardown below: release THIS task's stream
			// state (and only this task's) so the abort listener and any streamFailed guard do
			// not outlive the call.
			this.resetTaskPartialState(task)
			await task.diffViewProvider.reset()
			return
		}

		if (newContent === undefined) {
			task.consecutiveMistakeCount++
			task.recordToolError("write_to_file")
			pushToolResult(await task.sayAndCreateMissingParamError("write_to_file", "content"))

			// Returning here skips the try/catch teardown below: release THIS task's stream
			// state (and only this task's) so the abort listener and any streamFailed guard do
			// not outlive the call.
			this.resetTaskPartialState(task)
			await task.diffViewProvider.reset()
			return
		}

		const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)

		if (!accessAllowed) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))

			// Returning here skips the try/catch teardown below: release THIS task's stream
			// state (and only this task's) so the abort listener and any streamFailed guard do
			// not outlive the call.
			this.resetTaskPartialState(task)
			return
		}

		const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false

		// The point of no return for this write. saveChanges() persists the document and then keeps
		// working (closing the diff views, tab bookkeeping, diagnostics), and trackFileContext() and
		// pushToolWriteResult() run after it, so a rejection past this point must not roll back a
		// write the user already approved: the rollback would restore the previous content, or delete
		// a file that was created and saved. Set only once the durable write has landed.
		let writeCommitted = false

		try {
			// The guarded scope starts before the preflight filesystem work: a throw from
			// fileExistsAtPath or createDirectoriesForFile must report and tear down like any other
			// write failure, not escape into BaseTool.handle() with this task's stream state attached.
			let fileExists: boolean
			const absolutePath = path.resolve(task.cwd, relPath)

			if (task.diffViewProvider.editType !== undefined) {
				fileExists = task.diffViewProvider.editType === "modify"
			} else {
				fileExists = await fileExistsAtPath(absolutePath)
				task.diffViewProvider.editType = fileExists ? "modify" : "create"
			}

			// Create parent directories early for new files to prevent ENOENT errors
			// in subsequent operations (e.g., diffViewProvider.open, fs.readFile)
			if (!fileExists) {
				const createdDirs = await createDirectoriesForFile(absolutePath)
				// The rollback lives in DiffViewProvider.revertChanges(), which removes only the
				// directories recorded there - and its own mkdir returns nothing once these exist.
				// Hand this call's directories over, or a failed new-file write leaves them on disk
				// and the next execute() treats the leftover placeholder as an existing file.
				task.diffViewProvider.adoptCreatedDirs(createdDirs)
			}

			if (newContent.startsWith("```")) {
				newContent = newContent.split("\n").slice(1).join("\n")
			}

			if (newContent.endsWith("```")) {
				newContent = newContent.split("\n").slice(0, -1).join("\n")
			}

			if (!task.api.getModel().id.includes("claude")) {
				newContent = unescapeHtmlEntities(newContent)
			}

			const fullPath = relPath ? path.resolve(task.cwd, relPath) : ""
			const isOutsideWorkspace = isPathOutsideWorkspace(fullPath)

			const sharedMessageProps: ClineSayTool = {
				tool: fileExists ? "editedExistingFile" : "newFileCreated",
				path: getReadablePath(task.cwd, relPath),
				content: newContent,
				isOutsideWorkspace,
				isProtected: isWriteProtected,
			}

			task.consecutiveMistakeCount = 0

			const provider = task.providerRef.deref()
			const state = await provider?.getState()
			const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
			const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
			const isPreventFocusDisruptionEnabled = experiments.isEnabled(
				state?.experiments ?? {},
				EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
			)

			// Whatever this write's own save computed. Both save paths report the pair, and the report
			// below is built from it rather than from the copies parked on the shared provider, which a
			// retry or another write can overwrite before the report is serialized.
			let saveResults: WriteSaveResults | undefined

			if (isPreventFocusDisruptionEnabled) {
				task.diffViewProvider.editType = fileExists ? "modify" : "create"
				if (fileExists) {
					const absolutePath = path.resolve(task.cwd, relPath)
					task.diffViewProvider.originalContent = await fs.readFile(absolutePath, "utf-8")
				} else {
					task.diffViewProvider.originalContent = ""
				}

				let unified = fileExists
					? formatResponse.createPrettyPatch(relPath, task.diffViewProvider.originalContent, newContent)
					: convertNewFileToUnifiedDiff(newContent, relPath)
				unified = sanitizeUnifiedDiff(unified)
				const completeMessage = JSON.stringify({
					...sharedMessageProps,
					content: unified,
					diffStats: computeDiffStats(unified) || undefined,
				} satisfies ClineSayTool)

				const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected)

				if (!didApprove) {
					// Rejection is an exit from execute() too. Without the teardown, a
					// streamFailed flag armed by an earlier failed delta stays set for the whole
					// task, which suppresses the diff preview of every later write_to_file, and
					// the TaskAborted listener leaks.
					super.resetPartialState()
					// This branch never opened a diff view, but the preflight above already adopted
					// this call's created directories and set editType/originalContent on the
					// per-task provider. A rejection that leaves them behind hands them to the next
					// write's open(), whose rollback would then rmdir directories that belong to
					// this rejected write - and fail with ENOTEMPTY once a later file lives in one.
					await this.resetDiffViewAfterWrite(task)
					return
				}

				saveResults = await task.diffViewProvider.saveDirectly(
					relPath,
					newContent,
					false,
					diagnosticsEnabled,
					writeDelayMs,
				)
				// saveDirectly() performs the write itself and reports a failing write, so returning
				// means the content is on disk: from here the rollback has to stand down.
				writeCommitted = true
			} else {
				if (!task.diffViewProvider.isEditing) {
					const partialMessage = JSON.stringify(sharedMessageProps)
					pendingPartialAsk = partialMessage
					await task.ask("tool", partialMessage, true).catch(() => {})
					await task.diffViewProvider.open(relPath)
				}

				await task.diffViewProvider.update(
					everyLineHasLineNumbers(newContent) ? stripLineNumbers(newContent) : newContent,
					true,
				)

				task.diffViewProvider.scrollToFirstDiff()

				let unified = fileExists
					? formatResponse.createPrettyPatch(relPath, task.diffViewProvider.originalContent, newContent)
					: convertNewFileToUnifiedDiff(newContent, relPath)
				unified = sanitizeUnifiedDiff(unified)
				const completeMessage = JSON.stringify({
					...sharedMessageProps,
					content: unified,
					diffStats: computeDiffStats(unified) || undefined,
				} satisfies ClineSayTool)

				const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected)

				if (!didApprove) {
					await task.diffViewProvider.revertChanges()
					// Same exit contract as the saveDirectly branch above: the per-task stream
					// state and its abort listener belong to this execute() call.
					super.resetPartialState()
					return
				}

				saveResults = await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs, () => {
					// Signalled by saveChanges() at the document save, not when it returns: the editor
					// bookkeeping and diagnostics that follow can still reject, and by then the file
					// has already landed.
					writeCommitted = true
				})
			}

			if (relPath) {
				await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
			}

			task.didEditFile = true

			const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, !fileExists, saveResults)

			pushToolResult(message)

			await task.diffViewProvider.reset()
			// BaseTool's reset only clears this instance's lastSeenPartialPath; the
			// stream state added here is keyed per task. Clearing the whole map from
			// one task's execute() would drop another task's streamFailed/streamError
			// while it is still streaming, so tear down only this task's entry.
			super.resetPartialState()

			task.processQueuedMessages()

			return
		} catch (error) {
			// The diff-view branch above may have opened a fresh partial ask for this
			// (retried) write. Finalize it before tearing down, or the spinner and
			// Save/Reject buttons stay live for a tool call that has already failed.
			if (pendingPartialAsk !== undefined) {
				await this.finalizePartialToolAskAfterFailure(task, pendingPartialAsk)
			}
			// handleError() reports through say(), which throws once the task is aborted: the
			// rollback below must still run, or unapproved content stays in the diff view. Keep
			// the report and the rollback in one try/finally so neither can skip the other.
			try {
				await handleError("writing file", error as Error)
			} finally {
				// A failed diff-open is not the end of the story: open() creates the parent directories
				// and an empty placeholder BEFORE it awaits openDiffEditor(), so a rejection leaves that
				// debris behind. Revert first - with no active editor the rollback still unlinks the
				// placeholder and removes only the directories this operation created - then reset.
				// A rollback that did not finish is a second, actionable failure: the placeholder and the
				// created directories are still on disk, and the next execute() would treat that debris as
				// an existing file. Report it the same way the parse-failure teardown and
				// cleanupFailedPartialStream() do - after the reset, so the report is the last thing the
				// failed write leaves behind.
				// After the commit point the write is durable, so restoring the previous content
				// (or unlinking a newly created file) would undo an approved write to clean up an
				// unrelated failure. Treat the rollback as done rather than performing it.
				const reverted = writeCommitted ? true : await this.revertDiffChangesBeforeReset(task)
				// The resilient helper, as in the other two teardowns: a reset that rejects must not
				// skip the report below, or the user sees only the write error while the editor still
				// holds content nobody approved.
				await this.resetDiffViewAfterWrite(task)
				super.resetPartialState()

				if (!reverted) {
					// The abort flag makes say() throw on this path too: falling out of the finally
					// must not mask the original write failure or skip the reset that already ran.
					await this.reportRevertFailure(task).catch((reportError: unknown) => {
						console.error("Error reporting the write_to_file rollback failure:", reportError)
					})
				}
			}
			return
		} finally {
			// Unconditional: every exit from the guarded scope - success, denial, or a
			// throw - releases this task's stream entry and its TaskAborted listener.
			this.resetTaskPartialState(task)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"write_to_file">): Promise<void> {
		const relPath: string | undefined = block.params.path
		const newContent: string | undefined = block.params.content

		const partialStreamFailureKey = this.getPartialStreamFailureKey(task)

		// A prior streaming delta for this task already hit a fatal filesystem error.
		// Skip further streaming work so we don't create a new partial tool message on every
		// subsequent delta. execute() will report the error once when the block completes.
		if (this.taskPartialStreamState.get(partialStreamFailureKey)?.streamFailed) {
			return
		}

		// Get (or create) this task's state; registers the TaskAborted teardown listener
		// once, so abandoned streams are torn down even if execute() never runs.
		const partialStreamState = this.getTaskPartialStreamState(task)

		// Anything below that throws must not leave this task's stream entry and its
		// TaskAborted listener registered: the stream is over, a stale streamFailed flag
		// suppresses every later preview for the task, and the listener can never fire
		// for a stream that already ended. Release by identity so a newer stream for the
		// same task survives, then rethrow - the caller owns reporting.
		try {
			// Wait for path to stabilize before showing UI (prevents truncated paths)
			if (!this.hasPathStabilizedForTask(partialStreamState, relPath) || newContent === undefined) {
				return
			}

			const provider = task.providerRef.deref()
			const state = await provider?.getState()

			// Cancelled while provider state was in flight: the teardown already
			// released this task's stream state.
			if (!this.isPartialStreamStillLive(task, partialStreamState)) {
				return
			}

			const isPreventFocusDisruptionEnabled = experiments.isEnabled(
				state?.experiments ?? {},
				EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
			)

			if (isPreventFocusDisruptionEnabled) {
				// The preview is suppressed for this stream: release the entry registered above so the
				// abort listener and any failure mark do not outlive a delta that never shows a diff
				// view and never reaches execute()'s teardown.
				super.resetPartialState()
				this.resetTaskPartialState(task)
				return
			}

			// relPath is guaranteed non-null after hasPathStabilized
			let fileExists: boolean
			const absolutePath = path.resolve(task.cwd, relPath!)

			if (task.diffViewProvider.editType !== undefined) {
				fileExists = task.diffViewProvider.editType === "modify"
			} else {
				fileExists = await fileExistsAtPath(absolutePath)
				if (!this.isPartialStreamStillLive(task, partialStreamState)) {
					return
				}
				task.diffViewProvider.editType = fileExists ? "modify" : "create"
			}

			const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath!) || false
			const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

			const sharedMessageProps: ClineSayTool = {
				tool: fileExists ? "editedExistingFile" : "newFileCreated",
				path: getReadablePath(task.cwd, relPath!),
				content: newContent || "",
				isOutsideWorkspace,
				isProtected: isWriteProtected,
			}

			const partialMessage = JSON.stringify(sharedMessageProps)
			await task.ask("tool", partialMessage, block.partial).catch(() => {})

			if (!this.isPartialStreamStillLive(task, partialStreamState)) {
				return
			}

			if (newContent) {
				try {
					if (!task.diffViewProvider.isEditing) {
						await task.diffViewProvider.open(relPath!)
					}

					// Cancellation may land while open() is in flight. The TaskAborted listener
					// released this task's stream state, and the abort path reverted or closed the
					// diff view (Task.abortStream(), and diffReversionPromise queued in abortTaskOnce());
					// neither is this call's work. Streaming the partial content into the view now
					// would resurrect a view for a task the user cancelled.
					if (!this.isPartialStreamStillLive(task, partialStreamState)) {
						return
					}

					await task.diffViewProvider.update(
						everyLineHasLineNumbers(newContent) ? stripLineNumbers(newContent) : newContent,
						false,
					)
				} catch (error) {
					// A cancellation that lands while open() or update() is in flight can also
					// reject the call in flight. The TaskAborted listener (abortCleanup) only
					// releases this task's stream state; the diff view is reverted or closed by the
					// abort path in Task (abortStream / diffReversionPromise). Marking the
					// already-released state failed, finalizing the ask, or running the failed-stream
					// cleanup a second time would resurrect UI and roll back twice for a task the
					// user cancelled, so the abort path owns the outcome here.
					if (!this.isPartialStreamStillLive(task, partialStreamState)) {
						console.error(`Error streaming write_to_file diff view:`, error)
						return
					}

					// Opening or updating the diff view can throw on filesystem errors
					// (EACCES/EROFS on read-only paths). Finalize the partial tool message
					// so the UI spinner doesn't get stuck and reset the diff view. Do NOT
					// rethrow: the same filesystem operation is retried in execute() once the
					// block completes, and that authoritative non-partial path reports the
					// error to the user. Surfacing it here too would show the same error twice.
					// Swallowing it here is safe because the agent loop advances naturally when
					// the non-partial block arrives (it does not depend on this throw).
					console.error(`Error streaming write_to_file diff view:`, error)
					// Mark the stream as failed so later deltas don't re-attempt and spawn a new
					// partial tool message each time. Retain the original error: if the final
					// block later fails to parse, execute() never runs and only
					// onParameterParseFailure() can report this failure to the user.
					partialStreamState.streamFailed = true
					partialStreamState.streamError = error instanceof Error ? error : new Error(String(error))
					await this.finalizePartialToolAskAfterFailure(task, partialMessage)
					// The write was never approved: restore the document so a user save cannot
					// persist the failed streamed content (reset() alone leaves it dirty), and
					// surface the hazard if that restore itself failed. The stream error is
					// reported by the authoritative non-partial path in execute(); the rollback
					// hazard is a different failure and nothing else in this path says so.
					await this.cleanupFailedPartialStream(task)
				}
			}
		} catch (error) {
			this.releaseTaskPartialStateByIdentity(partialStreamState)
			throw error
		}
	}
}

export const writeToFileTool = new WriteToFileTool()
