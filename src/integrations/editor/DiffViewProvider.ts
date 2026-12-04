import * as vscode from "vscode"

import { CommittedWriteBufferConflictError } from "./committedWriteBufferConflictError"

export { CommittedWriteBufferConflictError }
import * as path from "path"
import * as fs from "fs/promises"
import * as diff from "diff"
import stripBom from "strip-bom"
import delay from "delay"

import {
	type ClineSayTool,
	DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
	DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
	DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
	DEFAULT_WRITE_DELAY_MS,
} from "@roo-code/types"

import { createDirectoriesForFile } from "../../utils/fs"
import { arePathsEqual, getReadablePath } from "../../utils/path"
import { formatResponse } from "../../core/prompts/responses"
import { diagnosticsToProblemsString, getNewDiagnostics } from "../diagnostics"
import { Task } from "../../core/task/Task"
import type { FileObservation } from "../../core/task/observationRegistry"
import { versionTokenOfStat } from "../../utils/versionToken"
import { withFileLock } from "../../utils/fileLock"
import { PostCommitDurabilityError, resolveLockKey } from "../../services/file-safety/safeWriteText"
import {
	canonicalizeForApproval,
	errorCode,
	guardedWrite,
	GuardRejectedError,
	type GuardedWriteKind,
} from "../../core/tools/guardedWrite"

import { DecorationController } from "./DecorationController"

export const DIFF_VIEW_URI_SCHEME = "cline-diff"
export const DIFF_VIEW_LABEL_CHANGES = "Original ↔ Zoo's Changes"

// TODO: https://github.com/cline/cline/pull/3354
/**
 * The committed-write buffer conflict for a guarded publish that could not reconcile the
 * open buffer. When the durability step failed as well, the report says both: the caller's
 * next step is the buffer, and the fact that the directory entry may not be durable has to
 * travel with it rather than be replaced by the conflict. The durability error itself is
 * attached as the cause, so a caller that inspects causes still finds the typed error.
 */
function bufferConflictAfterPublish(
	absolutePath: string,
	detail: string,
	durability: PostCommitDurabilityError | undefined,
): CommittedWriteBufferConflictError {
	const conflict = new CommittedWriteBufferConflictError(
		absolutePath,
		durability === undefined
			? detail
			: `${detail} The rename committed but the parent directory could not be fsynced, so the content is at the target path and the directory entry may not be durable.`,
	)
	if (durability !== undefined) {
		conflict.cause = durability
	}
	return conflict
}

export class DiffViewProvider {
	// Properties to store the results of saveChanges
	newProblemsMessage?: string
	userEdits?: string
	editType?: "create" | "modify"
	isEditing = false
	originalContent: string | undefined
	private createdDirs: string[] = []
	private documentWasOpen = false
	// Tracks whether the target file's tab was pinned before the diff session.
	// Closing the tab to open the diff drops VS Code's pin state, so we restore
	// it when re-showing the edited file afterward.
	private documentWasPinned = false
	private relPath?: string
	private teardownInFlight: Promise<void> | undefined
	/**
	 * The guarded publish the current save has awaiting, if any. The commit is the rename
	 * inside that publish, but the session records it only once the publish has returned, so
	 * a cancellation that reaches revertChanges() in between reads "nothing committed" for
	 * content that is already on disk. Teardown waits for this promise and decides against the
	 * publish's outcome instead of unlinking or overwriting a committed file; it is cleared
	 * when the awaited publish settles, so a later teardown never waits on a finished write.
	 */
	private publishInFlight: Promise<unknown> | undefined
	/**
	 * A cancellation (revertChanges) that arrived while another pass already owned this
	 * session. The owning pass reads it when its cleanup returns, so a save does not run
	 * diagnostics or read provider state that a cancellation is closing underneath it.
	 */
	private teardownCancellationRequested = false
	/**
	 * Whether the teardown pass in flight closes the session itself. revertChanges() sets it
	 * inside its finalize step; every pass starts with it cleared. A caller that joined a pass
	 * that already reset must not reset again, while a pass that only closed views and restored
	 * tabs - a save's post-publish cleanup, a rejected save's discard cleanup - leaves the
	 * session open for the waiting caller to close.
	 */
	/**
	 * Whether this edit session has been closed (its reset has been claimed). A caller that
	 * waited for someone else's teardown cannot decide this by reading a flag set by the pass it
	 * joined, nor by reading provider state: the state is exactly what the finalization changes,
	 * so two callers that both waited on a pass which never resets would each see the session
	 * still open and each close it. The claim makes "exactly one of us finalizes" a fact.
	 */
	private sessionFinalizationClaimed = false
	private finalizationInFlight: Promise<void> | undefined
	// Counts the teardown passes this provider has actually run; a caller that awaited an
	// in-flight pass does not count. A save uses it to tell its own post-publish cleanup apart
	// from a teardown a cancellation or disposal started underneath it: once any teardown has
	// begun the session is being taken down, and a second pass over the same buffers and tabs is
	// duplicate cleanup.
	private teardownPasses = 0
	/**
	 * Counts the diff sessions this provider has opened. A save that is still running when a
	 * retry opens another session cannot tell, by reading provider state, whether what it is
	 * about to read is its own session's: open() overwrites relPath, newContent and
	 * preDiagnostics in place. The save records the counter before it awaits anything and
	 * refuses to report or store results once it has moved.
	 */
	private sessionEpoch = 0
	private newContent?: string
	private activeDiffEditor?: vscode.TextEditor
	private fadedOverlayController?: DecorationController
	private activeLineController?: DecorationController
	private streamedLines: string[] = []
	private preDiagnostics: [vscode.Uri, vscode.Diagnostic[]][] = []
	private preEditScrollLine: number | undefined
	// Tracks whether the user activated the target file's editor tab during the
	// diff session. When the file was not already open before the edit, we only
	// keep it open afterward if the user explicitly interacted with it.
	private userTouchedDocument = false
	// Tracks whether the user clicked or edited inside the diff editor itself.
	// A selection-change event fires on click/keyboard/edit but NOT on
	// scroll, so this reliably distinguishes interaction from passive viewing.
	// When true and the user saves (accepts) the diff, the target file tab is
	// kept open even if it was not open before the edit began.
	private userTouchedDiffEditor = false
	// Tracks the most recent scroll position seen in the diff editor. Updated
	// continuously so that when the user accepts the diff, the target file can
	// be revealed at the same line they were viewing in the diff.
	private diffScrollLine: number | undefined
	// Tracks the most recent scroll position seen in the target file's own
	// editor during the diff session. If the user opens the target file's tab
	// and scrolls there, that position overrides the diff scroll line.
	private targetFileScrollLine: number | undefined
	// Records which editor (diff or the target file itself) the user scrolled
	// most recently. The most-recently-scrolled source wins when choosing the
	// restore scroll line.
	private lastScrolledSource: "diff" | "targetFile" | undefined
	private activeEditorListener?: vscode.Disposable
	private diffEditorSelectionListener?: vscode.Disposable
	private diffScrollListener?: vscode.Disposable
	private deferredScrollTimer?: ReturnType<typeof setTimeout>
	// Snapshot of unrelated preview tabs (italicized, not-yet-edited) captured at
	// diff-open time. Opening the diff reuses the editor group's single preview
	// slot and evicts these tabs; we restore any that disappeared after the diff
	// session ends so the user's prior tab state is reconstructed.
	private snapshotPreviewTabs: Array<{
		uri: vscode.Uri
		scrollLine: number | undefined
		viewColumn: vscode.ViewColumn
	}> = []
	private taskRef: WeakRef<Task>
	/**
	 * Version token of the empty placeholder open() wrote for a new file (the
	 * create branch), captured under the S2 stat-matched contract. A rejected
	 * guarded save removes the placeholder only while its on-disk token still
	 * equals this value, so a file created by someone else in the meantime is
	 * never unlinked.
	 */
	private placeholderVersion: string | undefined = undefined
	/**
	 * The publish this session committed: the target and the exact text that landed. A
	 * cancellation that reaches revertChanges() after a commit must not resurrect
	 * originalContent through an unguarded document.save(), and must not unlink a file the
	 * save had already published: the commit is the point of no return, which is what
	 * CommittedWriteBufferConflictError already names for the no-diff path. Cleared by
	 * reset(), so a later session cannot inherit it.
	 */
	private committedPublish: { path: string; content: string } | undefined
	/**
	 * The exact text the final preview update wrote into the buffer, recorded at
	 * the write itself. revertChanges() compares the buffer against it to tell an
	 * untouched preview from a buffer the user typed into and saved while the
	 * approval prompt was still open; only then does the rollback narrow to the
	 * previewed regions. Cleared by reset() with the rest of the session.
	 */
	private previewAppliedContent: string | undefined
	/**
	 * The observation this path had BEFORE open() recorded the preview's own
	 * version token: null when there was none, undefined when this provider never
	 * opened a preview. open() observes the current on-disk version, so a file that
	 * changed between the tool's read and this preview leaves the preview token as
	 * the only entry - and a targeted save would then CAS against a version the
	 * caller never read, publishing stale content over the intervening change.
	 */
	private preOpenObservation: { version: string; complete: boolean } | null | undefined = undefined
	// The entry object this session's preview wrote (path + the exact stored
	// object), if any. reset() withdraws only that object: the preview is the
	// tool's own look, not a read the model made, and on the exit paths that never
	// reach saveChanges' restore (rejected update saves, cancelled tools, reverts)
	// a leftover entry would authorize a later targeted edit for a file the model
	// never read. Identity, not version/completeness: a model partial read while
	// the diff is open replaces the entry with a fresh object at the same token
	// and flag, and that read earned its own authorization.
	private previewRecordedObservation: { path: string; entry: FileObservation } | undefined = undefined

	constructor(
		private cwd: string,
		task: Task,
	) {
		this.taskRef = new WeakRef(task)
	}

	async open(relPath: string): Promise<void> {
		this.relPath = relPath
		const fileExists = this.editType === "modify"
		const absolutePath = path.resolve(this.cwd, relPath)
		this.isEditing = true
		// A new diff session may reuse this provider after a cancelled one, so the teardown marker
		// starts clean: otherwise every later save would report itself cancelled without publishing.
		this.teardownPasses = 0
		// A save that is still mid-flight when this happens recognises the new session by the
		// counter it captured before it started awaiting.
		this.sessionEpoch++
		// A new session has to be finalizable: a provider that was reset once would otherwise
		// report its finalization as already claimed.
		this.sessionFinalizationClaimed = false
		this.finalizationInFlight = undefined

		// Snapshot the authorization as it stands before this preview touches the
		// registry; saveChanges(..., "edit") restores it below.
		const priorObservation = this.taskRef.deref()?.observationRegistry.get(absolutePath)
		this.preOpenObservation = priorObservation
			? { version: priorObservation.version, complete: priorObservation.complete }
			: null

		// Capture the current scroll position before we close the tab so we can
		// restore it after saving/reverting.
		const existingEditor = vscode.window.visibleTextEditors.find(
			(e) => e.document.uri.scheme === "file" && arePathsEqual(e.document.uri.fsPath, absolutePath),
		)
		this.preEditScrollLine = existingEditor?.visibleRanges?.[0]?.start.line

		// If the file is already open, ensure it's not dirty before getting its
		// contents.
		if (fileExists) {
			const existingDocument = vscode.workspace.textDocuments.find(
				(doc) => doc.uri.scheme === "file" && arePathsEqual(doc.uri.fsPath, absolutePath),
			)

			if (existingDocument && existingDocument.isDirty) {
				await existingDocument.save()
			}
		}

		// Get diagnostics before editing the file, we'll compare to diagnostics
		// after editing to see if cline needs to fix anything.
		this.preDiagnostics = vscode.languages.getDiagnostics()

		if (fileExists) {
			// S4b follow-up (#44 / epic #1375): the preview is a full read of the
			// on-disk original. Observe it with the S2 stat-matched contract so the
			// accepted save (a full-file replacement) publishes through the guard's
			// version check instead of bypassing it; a stat mismatch (or failure)
			// leaves the target unobserved and the save fails closed.
			const preStats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
			this.originalContent = await fs.readFile(absolutePath, "utf-8")
			const postStats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
			const displayTask = this.taskRef.deref()
			// Only record the preview token when the task has no observation for
			// this path: a read_file observation recorded the version the model's
			// content was built on, and the accept-time guard must compare against
			// THAT token. Replacing it with the current on-disk token would blind
			// the save to changes that happened between the model's read and this
			// preview (e.g. an external editor), letting a v1-based overwrite
			// clobber the v2 change. An unread target has no observation, so the
			// preview token is recorded (stat-matched) but never as a complete read:
			// this is the tool's own preview, not a read the model made, so it must
			// not authorize a later full-file replacement.
			if (displayTask && preStats && postStats && !displayTask.observationRegistry.has(absolutePath)) {
				const displayToken = versionTokenOfStat(preStats)
				if (displayToken === versionTokenOfStat(postStats)) {
					displayTask.observationRegistry.observe(absolutePath, displayToken, false)
					const recorded = displayTask.observationRegistry.get(absolutePath)
					if (recorded) {
						this.previewRecordedObservation = { path: absolutePath, entry: recorded }
					}
				}
			}
		} else {
			this.originalContent = ""
		}

		// For new files, create any necessary directories and keep track of new
		// directories to delete if the user denies the operation.
		this.createdDirs = await createDirectoriesForFile(absolutePath)

		// Make sure the file exists before we open it.
		if (!fileExists) {
			// Created exclusively. Absence was classified above, and a plain write would silently
			// truncate whatever another process created in that window: the placeholder token
			// recorded below would then describe the other writer's file, and the guard would
			// accept a truncated baseline as the version this edit was built on. A lost race is
			// reported, not absorbed.
			// Opened exclusively, and held open until its identity has been taken: the version token below
			// comes from this handle rather than from a stat of the path, so a rename landing after the
			// create cannot make the token describe a different file. The token formula is unchanged
			// (versionTokenOfStat over dev:ino:size:mtimeNs:ctimeNs) and the verification is the same S2
			// stat-matched contract as the modify branch above: a mismatched identity or a non-empty read
			// means another writer touched the placeholder in the window after the create wrote it, and that
			// writer's token must not be observed as complete - observing it would claim we saw content we
			// never read, and the token-guarded cleanup would unlink their file - so nothing is recorded and
			// the save fails closed instead. When the placeholder is verified empty, its token replaces any
			// prior observation for the path: a prior observation describes a file that no longer exists, and
			// keeping it would make the accept-time CAS (the placeholder token on disk against the vanished
			// file's token) fail every time. The cleanup token is captured whether or not the task is still
			// live: a rejected save must not leave the placeholder behind even when the owning task has been
			// collected.
			let placeholderHandle: Awaited<ReturnType<typeof fs.open>> | undefined
			try {
				placeholderHandle = await fs.open(absolutePath, "wx")
				const placeholderPreStats = await placeholderHandle.stat({ bigint: true }).catch(() => undefined)
				if (placeholderPreStats) {
					const placeholderContent = await fs.readFile(absolutePath, "utf-8").catch(() => undefined)
					const placeholderPostStats = await placeholderHandle.stat({ bigint: true }).catch(() => undefined)
					const placeholderToken = versionTokenOfStat(placeholderPreStats)
					// Stat-matched (S2): the read is trusted only while the bracketing identity reads agree and
					// the content is exactly the empty placeholder.
					if (
						placeholderPostStats &&
						placeholderToken === versionTokenOfStat(placeholderPostStats) &&
						placeholderContent === ""
					) {
						// Remember the placeholder token so a rejected save can remove the placeholder only
						// while it is still the exact file the create opened.
						this.placeholderVersion = placeholderToken
						const displayTask = this.taskRef.deref()
						if (displayTask) {
							displayTask.observationRegistry.observe(absolutePath, placeholderToken, true)
						}
					}
				}
			} catch (error: unknown) {
				if (errorCode(error) === "EEXIST") {
					throw new Error(
						`Cannot open ${absolutePath} for editing: the file already exists. ` +
							"It was absent when this session classified it and another create won the race; " +
							"read the file before editing it.",
					)
				}
				throw error
			} finally {
				if (placeholderHandle) {
					await placeholderHandle.close().catch(() => {})
				}
			}
		}

		// If the file was already open, close it (must happen after showing the
		// diff view since if it's the only tab the column will close).
		this.documentWasOpen = false
		this.documentWasPinned = false

		// Close the tab if it's open (it's already saved above).
		const tabs = vscode.window.tabGroups.all
			.map((tg) => tg.tabs)
			.flat()
			.filter(
				(tab) =>
					tab.input instanceof vscode.TabInputText &&
					tab.input.uri.scheme === "file" &&
					arePathsEqual(tab.input.uri.fsPath, absolutePath),
			)

		for (const tab of tabs) {
			// Remember the pin state so we can restore it after the diff closes;
			// closing the tab to open the diff would otherwise lose it.
			if (tab.isPinned) {
				this.documentWasPinned = true
			}
			if (!tab.isDirty) {
				try {
					await vscode.window.tabGroups.close(tab)
				} catch (err) {
					console.error(`Failed to close tab ${tab.label}`, err)
				}
			}
			this.documentWasOpen = true
		}

		// Snapshot unrelated preview tabs so we can restore them if opening the
		// diff evicts them (VS Code reuses the group's single preview slot).
		this.snapshotPreviewTabs = this.captureUnrelatedPreviewTabs(absolutePath)

		this.activeDiffEditor = await this.openDiffEditor()
		this.fadedOverlayController = new DecorationController("fadedOverlay", this.activeDiffEditor)
		this.activeLineController = new DecorationController("activeLine", this.activeDiffEditor)
		// Apply faded overlay to all lines initially.
		this.fadedOverlayController.addLines(0, this.activeDiffEditor.document.lineCount)
		// Do not force the viewport to the top here. Tools call scrollToFirstDiff()
		// after the final update so the diff opens on the first changed line; an
		// unconditional scroll-to-0 would override that and land off the change.
		this.streamedLines = []

		// When the file was not already open before the edit, watch for the user
		// activating the file's own editor tab. If they do, we treat the file as
		// "touched" and keep it open after accepting/denying instead of closing
		// the transiently opened tab. Activating the diff view does not count.
		this.userTouchedDocument = false
		if (!this.documentWasOpen) {
			this.activeEditorListener = vscode.window.onDidChangeActiveTextEditor((editor) => {
				if (!editor || editor.document.uri.scheme !== "file") {
					return
				}
				if (!arePathsEqual(editor.document.uri.fsPath, absolutePath)) {
					return
				}
				// Ignore activation of the diff editor, which can share the file path.
				const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab
				if (activeTab?.input instanceof vscode.TabInputTextDiff) {
					return
				}
				this.userTouchedDocument = true
			})
		}

		// Track whether the user clicks or edits inside the diff editor.
		// onDidChangeTextEditorSelection fires on click/keyboard/edit but NOT on
		// scroll. We additionally filter to Mouse and Keyboard kinds to exclude
		// programmatic selection changes (e.g. the selection anchor set by
		// revealDiffLine / scrollToFirstDiff), which VS Code reports with kind
		// undefined / Command and must not count as user interaction.
		this.userTouchedDiffEditor = false
		this.diffEditorSelectionListener = vscode.window.onDidChangeTextEditorSelection((event) => {
			if (
				this.activeDiffEditor &&
				event.textEditor.document === this.activeDiffEditor.document &&
				(event.kind === vscode.TextEditorSelectionChangeKind.Mouse ||
					event.kind === vscode.TextEditorSelectionChangeKind.Keyboard)
			) {
				this.userTouchedDiffEditor = true
			}
		})

		// Track scroll position in both the diff editor and the target file's own
		// editor. Whichever the user scrolled most recently determines the line we
		// reveal when we re-open the target file after the diff closes.
		this.diffScrollLine = undefined
		this.targetFileScrollLine = undefined
		this.lastScrolledSource = undefined
		this.diffScrollListener = vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
			if (this.activeDiffEditor && event.textEditor.document === this.activeDiffEditor.document) {
				const line = event.visibleRanges[0]?.start.line
				if (line !== undefined) {
					this.diffScrollLine = line
					this.lastScrolledSource = "diff"
				}
			} else if (
				event.textEditor.document.uri.scheme === "file" &&
				arePathsEqual(event.textEditor.document.uri.fsPath, absolutePath)
			) {
				const line = event.visibleRanges[0]?.start.line
				if (line !== undefined) {
					this.targetFileScrollLine = line
					this.lastScrolledSource = "targetFile"
				}
			}
		})
	}

	async update(accumulatedContent: string, isFinal: boolean) {
		if (!this.relPath || !this.activeLineController || !this.fadedOverlayController) {
			throw new Error("Required values not set")
		}

		this.newContent = accumulatedContent
		const accumulatedLines = accumulatedContent.split("\n")

		if (!isFinal) {
			accumulatedLines.pop() // Remove the last partial line only if it's not the final update.
		}

		const diffEditor = this.activeDiffEditor
		const document = diffEditor?.document

		if (!diffEditor || !document) {
			throw new Error("User closed text editor, unable to edit file...")
		}

		// Place cursor at the beginning of the diff editor to keep it out of
		// the way of the stream animation, but do this without stealing focus
		const beginningOfDocument = new vscode.Position(0, 0)
		diffEditor.selection = new vscode.Selection(beginningOfDocument, beginningOfDocument)

		const endLine = accumulatedLines.length
		// Replace all content up to the current line with accumulated lines.
		const edit = new vscode.WorkspaceEdit()
		const rangeToReplace = new vscode.Range(0, 0, endLine, 0)
		const contentToReplace =
			accumulatedLines.slice(0, endLine).join("\n") + (accumulatedLines.length > 0 ? "\n" : "")
		edit.replace(document.uri, rangeToReplace, this.stripAllBOMs(contentToReplace))
		await vscode.workspace.applyEdit(edit)
		// Update decorations.
		this.activeLineController.setActiveLine(endLine)
		this.fadedOverlayController.updateOverlayAfterLine(endLine, document.lineCount)
		// Scroll to the current line without stealing focus.
		const ranges = this.activeDiffEditor?.visibleRanges
		if (ranges && ranges.length > 0 && ranges[0].start.line < endLine && ranges[0].end.line > endLine) {
			this.scrollEditorToLine(endLine)
		}

		// Update the streamedLines with the new accumulated content.
		this.streamedLines = accumulatedLines

		if (isFinal) {
			// Handle any remaining lines if the new content is shorter than the
			// original.
			if (this.streamedLines.length < document.lineCount) {
				const edit = new vscode.WorkspaceEdit()
				edit.delete(document.uri, new vscode.Range(this.streamedLines.length, 0, document.lineCount, 0))
				await vscode.workspace.applyEdit(edit)
			}

			// Preserve empty last line if original content had one.
			const hasEmptyLastLine = this.originalContent?.endsWith("\n")

			if (hasEmptyLastLine && !accumulatedContent.endsWith("\n")) {
				accumulatedContent += "\n"
			}

			// Apply the final content.
			const finalText = this.stripAllBOMs(accumulatedContent)
			const finalEdit = new vscode.WorkspaceEdit()

			finalEdit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), finalText)

			await vscode.workspace.applyEdit(finalEdit)
			// Record the exact bytes this preview wrote. A non-final (mid-stream)
			// update is deliberately not recorded: a cancellation that lands before
			// the last write keeps the whole-buffer rollback this file has always
			// performed, because there is no final preview to undo piecemeal.
			// The host rewrites LF replacement text into the document's own line
			// endings, so the bytes this write actually put in the buffer are the
			// file's endings, not the LF ones the streamed text was built with. The
			// rollback below compares this record against the buffer text: kept in the
			// other endings it never equals the buffer, and an untouched saved buffer -
			// the case that has always meant a whole-buffer restore - would take the
			// region pass with needles it cannot find.
			this.previewAppliedContent = this.matchLineEndings(finalText, this.originalContent ?? "")

			// Clear all decorations at the end (after applying final edit).
			this.fadedOverlayController.clear()
			this.activeLineController.clear()
		}
	}

	/**
	 * The open buffer that must be reconciled after a guarded publish.
	 *
	 * A diff editor keeps a virtual document whose fsPath is the file it compares, and
	 * textDocuments can list that document before the real file buffer, so a first
	 * match can land on the virtual side. The dirty file buffer then keeps its stale
	 * bytes and its next save republishes them over the committed content - which is
	 * what this reconciliation exists to prevent - while the reconciliation itself
	 * reports success. Prefer the file document; keep the first path match as the
	 * fallback so a document the host reports under another scheme is reconciled
	 * rather than skipped.
	 *
	 * A link adds a second way the buffer can be missed: the guard publishes through the
	 * identity it resolved (guardedWrite.ts verifyTarget returns it to the publish
	 * primitives), while this caller named another spelling of the same file. A buffer
	 * the host lists under the resolved spelling IS the same file's buffer, and a lookup
	 * restricted to the requested name finds nothing, reports success, and leaves the
	 * stale text free to be republished by the next ordinary save. Ask for the identity
	 * with the guard's own canonicalizer (canonicalizeForApproval) instead of inventing a
	 * second resolution policy here, and match both spellings. A lookup must not fail the
	 * save: the publish already happened, so where the guard REFUSES a write on a
	 * resolution error (guardedWrite.ts realpathNearest tolerates ENOENT the way a create
	 * does, including the dangling leaf, and turns anything else - a loop included - into
	 * a GuardRejectedError), this lookup falls back to the lexical match it has always
	 * performed. Row 4733304860.
	 */
	private async findReconciliationDocument(absolutePath: string): Promise<vscode.TextDocument | undefined> {
		const identities: string[] = [absolutePath]
		try {
			const resolved = await canonicalizeForApproval(absolutePath)
			if (!arePathsEqual(resolved, absolutePath)) {
				identities.push(resolved)
			}
		} catch {
			// A loop, a vanished target, a directory this process may not read: none of
			// them can un-commit the publish, and refusing here would report a committed
			// save as a failure while the stale buffer stays open. Keep the lexical match.
		}
		const matches: vscode.TextDocument[] = []
		for (const identity of identities) {
			for (const document of vscode.workspace.textDocuments) {
				if (arePathsEqual(document.uri.fsPath, identity) && !matches.includes(document)) {
					matches.push(document)
				}
			}
		}
		return matches.find((document) => document.uri.scheme === "file") ?? matches[0]
	}

	/**
	 * Revert one document through the workbench command. The command takes no
	 * resource argument: when the Open Editors view has focus with a selection it
	 * force-reverts every selected editor, otherwise the active editor. Activate
	 * the target first so only this document is reverted, then give the user
	 * their focus back.
	 */
	private async revertDocument(document: vscode.TextDocument): Promise<boolean> {
		const previous = vscode.window.activeTextEditor
		try {
			await vscode.window.showTextDocument(document, { preserveFocus: false, preview: false })
			await vscode.commands.executeCommand("workbench.action.files.revert")
		} catch {
			// best-effort: a document that cannot be reverted stays dirty
		}
		if (previous && previous.document !== document) {
			// Give the user their focus back.
			try {
				await vscode.window.showTextDocument(previous.document, { preserveFocus: false, preview: false })
			} catch {
				// best-effort: the focus cannot always be restored
			}
		}
		// The caller must know whether the discard actually completed: a document
		// that stays dirty can still be saved by VS Code's ordinary file service,
		// which would recreate a placeholder the cleanup removed.
		return !document.isDirty
	}

	/**
	 * Adopt content that is already on disk as the result of this save.
	 *
	 * VS Code's autosave can write the modified side of a diff before the user
	 * accepts it, which moves the version token without changing the bytes, so
	 * the compare-and-swap rejects a guard that is already satisfied. The read is
	 * paired with the bigint stat that produced the token and re-checked after the
	 * read, so a write landing between the two cannot make an unrelated content
	 * match look like this publish. The observation keeps the completeness of the
	 * original read: a caller-side check must not upgrade a partial observation
	 * into authority for a full-file replacement.
	 *
	 * Returns true only when the on-disk bytes are exactly the content this save
	 * intended to publish.
	 */
	private async adoptAlreadyPublishedContent(
		task: Task,
		absolutePath: string,
		encodedContent: Uint8Array,
	): Promise<boolean> {
		const before = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		if (!before) {
			return false
		}
		const disk = await fs.readFile(absolutePath).catch(() => undefined)
		if (!disk) {
			return false
		}
		const after = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		if (!after || versionTokenOfStat(before) !== versionTokenOfStat(after)) {
			return false
		}
		if (Buffer.compare(Buffer.from(disk), Buffer.from(encodedContent)) !== 0) {
			return false
		}
		const observation = task.observationRegistry.get(absolutePath)
		task.observationRegistry.observe(absolutePath, versionTokenOfStat(after), observation?.complete ?? false)
		return true
	}
	/**
	 * Roots the guard may contain a write in, beyond the task's own cwd: every other
	 * VS Code workspace folder. The write tools classify paths against ALL workspace
	 * folders (isPathOutsideWorkspace) and only ask for approval for paths outside every
	 * one of them, so a guard that knew only task.cwd would reject a write in a second
	 * workspace folder that the tool layer had treated as an ordinary in-workspace edit.
	 */
	private additionalWorkspaceRoots(): string[] {
		return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath)
	}
	async saveChanges(
		diagnosticsEnabled: boolean = true,
		writeDelayMs: number = DEFAULT_WRITE_DELAY_MS,
		writeKind: GuardedWriteKind = "update",
		// The tool layer put this write in front of the user and the user approved it,
		// for a target outside every workspace root. Only that post-approval path sets
		// it; unapproved saves keep the guard's containment checks.
		approvedOutsideWorkspace?: boolean,
		// The canonical identity of the approved target, captured by the tool BEFORE it
		// asked for approval. Threaded to guardedWrite, which refuses a publish whose name
		// no longer resolves to it.
		approvedCanonicalTarget?: string,
	): Promise<{
		newProblemsMessage: string | undefined
		userEdits: string | undefined
		finalContent: string | undefined
	}> {
		if (!this.relPath || !this.newContent || !this.activeDiffEditor) {
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}

		const absolutePath = path.resolve(this.cwd, this.relPath)
		const updatedDocument = this.activeDiffEditor.document
		const editedContent = updatedDocument.getText()

		// The session this save belongs to, with the state its tail reads. A retry that opens a
		// new session while this save awaits diagnostics would otherwise have its user-edit
		// diff computed - and its results stored - against a path and content belonging to
		// the newer session.
		const saveEpoch = this.sessionEpoch
		const saveRelPath = this.relPath
		const saveNewContent = this.newContent
		const savePreDiagnostics = this.preDiagnostics

		// S4b follow-up (#44 / epic #1375): the accepted diff is a full-file
		// replacement, so publish it through the guarded-write API instead of
		// saving the document raw. open() observed the on-disk version the
		// preview was built on; replaceIfVersion rejects the save when the file
		// changed after the preview or the target was never observed, with the
		// standard re-read-then-retry remediation.
		const saveTask = this.taskRef.deref()
		let encodedContent: Uint8Array | undefined
		try {
			if (!saveTask) {
				// Fail closed: without the owning task the observation registry is
				// unreachable and the save cannot be guarded. The rejection flows
				// through the same discard-only cleanup as a guard verdict, so a
				// dead task cannot leave the empty placeholder behind either.
				throw new Error("Cannot guard the write: the owning task is no longer available")
			}
			// Publish with the document's own encoding. VS Code's codec covers the
			// legacy code pages Node cannot represent (a hand-rolled encoder would
			// have to reject them), so encode here and let the guarded write publish
			// the bytes unchanged. The write kind comes from the caller: a targeted
			// edit after a partial read is authorized by the edit guard, while a
			// full-file replacement still needs a complete observation.
			encodedContent = await vscode.workspace.encode(editedContent, {
				encoding: updatedDocument.encoding,
			})
			// The preview must not authorize the save it made unverifiable. Restore
			// the observation that existed before open() so the compare-and-swap runs
			// against the version the caller's content was built on; when there was
			// none, drop the preview's entry so the unobserved-edit guard rejects the
			// write and the caller gets the re-read remediation instead.
			if (writeKind === "edit" && this.preOpenObservation !== undefined) {
				if (this.preOpenObservation) {
					// observe() mints a new entry object. When the entry that is current right now
					// already carries these very values, restoring would replace the object the
					// caller's own read stored - and withdrawals are keyed to that stored object, so
					// replacing it leaves a partial observation nobody can withdraw: a tool call whose
					// read earned the entry forgets only the exact object its read recorded, and a
					// lookalike that a save which published nothing installed stays as authority for a
					// later targeted edit. Restore what actually differs, leave what does not.
					const currentObservation = saveTask.observationRegistry.get(absolutePath)
					if (
						!currentObservation ||
						currentObservation.version !== this.preOpenObservation.version ||
						currentObservation.complete !== this.preOpenObservation.complete
					) {
						saveTask.observationRegistry.observe(
							absolutePath,
							this.preOpenObservation.version,
							this.preOpenObservation.complete,
						)
					}
				} else {
					saveTask.observationRegistry.forget(absolutePath)
				}
			}
			const publish = guardedWrite(saveTask, this.relPath, encodedContent, writeKind, undefined, {
				approvedOutsideWorkspace: approvedOutsideWorkspace === true,
				approvedCanonicalTarget,
				additionalRoots: this.additionalWorkspaceRoots(),
			})
			// Tracked while it is awaited, not only after it returns: the commit is the rename
			// inside the publish, and a cancellation that reaches revertChanges() before this call
			// returns has to wait for that outcome rather than guess it from a field that is not
			// filled in yet.
			this.publishInFlight = publish
			try {
				await publish
			} finally {
				// Identity-checked: a retry that started a newer publish must not have its record
				// cleared by this (older) save settling.
				if (this.publishInFlight === publish) {
					this.publishInFlight = undefined
				}
			}
			// From here the session holds a committed write. A cancellation arriving after this
			// point reverts the session, not the publish - see revertChanges.
			this.committedPublish = { path: absolutePath, content: editedContent }
		} catch (error) {
			// A committed-but-not-durable publish is still a publish: the bytes this save put
			// on disk are the bytes the buffer holds. Record it here so a cancellation that
			// arrives after this point does not take the not-committed branch and write the
			// pre-save content back over them (see the committedAfterPublish gate in revertChanges).
			if (error instanceof PostCommitDurabilityError && typeof error.committedVersion === "string") {
				this.committedPublish = { path: absolutePath, content: editedContent }
			}
			// Autosave can publish the modified side of the diff before the user
			// accepts, so the bytes on disk may already be exactly what this save
			// intended. The compare-and-swap still rejects because the version token
			// moved, and the cleanup below would report a failure for content that is
			// already published. When a stat-matched read returns the same bytes the
			// write already happened, so adopt that state instead of failing.
			if (
				error instanceof GuardRejectedError &&
				saveTask &&
				encodedContent &&
				// An edit with no pre-open observation was rejected for AUTHORIZATION, not for a
				// moved token. Adopting the match would report success and record a partial
				// observation for a file the model never read, which would then authorize a
				// later edit publish - exactly what the unobserved-edit guard exists to prevent.
				!(writeKind === "edit" && this.preOpenObservation === null) &&
				// Only the autosave shape: a clean buffer means its content is what autosave
				// already put on disk. A dirty buffer means the disk content came from
				// someone else, so the discard cleanup below is still the right outcome.
				!updatedDocument.isDirty &&
				(await this.adoptAlreadyPublishedContent(saveTask, absolutePath, encodedContent))
			) {
				// The publish is already satisfied: autosave put exactly these bytes on disk, so
				// this session holds a committed write exactly like the guarded publish above.
				// Marking it here is what keeps a cancellation that arrives during the diagnostics
				// below out of revertChanges() - without it the create branch unlinks the file this
				// save published and the modify branch writes originalContent back over it.
				this.committedPublish = { path: absolutePath, content: editedContent }
				// The publish is already satisfied; fall through to the normal
				// post-save flow rather than reporting a rejection.
			} else {
				// Discard-only failure cleanup. The publish was rejected (stale
				// version, unobserved target, a partial-read observation, or an
				// unavailable task), so the on-disk content is the newer source of
				// truth. Reload it
				// into the buffer (discarding the rejected edit), remove the empty
				// new-file placeholder while it is still exactly the file open()
				// wrote, and close the diff views. Never use revertChanges() here:
				// it restores originalContent and saves it, which would overwrite
				// the newer disk content that caused the rejection. Best-effort —
				// the guard verdict is rethrown below.
				try {
					// Dispose before any programmatic activation: showTextDocument can
					// change the active editor even with preserveFocus, so a listener
					// still attached here would record this cleanup as a user touch and
					// let the auto-close preferences keep the transient tab open.
					this.disposeActiveEditorListener()
					this.cancelDeferredScroll()

					await this.runTeardown(
						async () => {
							let discardSucceeded = !updatedDocument.isDirty
							if (updatedDocument.isDirty) {
								// Discard only what this save submitted. The buffer text was read before the
								// publish, the guard takes awaits to reach its verdict, and a keystroke in that
								// window is newer than what was rejected; the paths that did commit apply the
								// same text equality (the post-save reconcile below, and after an adopted
								// publish). A buffer that moved on stays dirty, is reported, and counts as an
								// incomplete discard: as with a failed revert it can still be saved by the editor,
								// so the new-file placeholder is left in place rather than unlinked under it.
								if (updatedDocument.getText() === editedContent) {
									discardSucceeded = await this.revertDocument(updatedDocument)
								} else {
									console.error(
										`saveChanges: the guard rejected the publish for ${this.relPath} while the buffer held text that differs from the content this save submitted; the buffer is left dirty with those edits and the discard was skipped.`,
									)
									discardSucceeded = false
								}
							}
							if (discardSucceeded && this.editType === "create" && this.placeholderVersion) {
								// Cleanup has to be serialized with the same resolved-path advisory lock
								// every other writer to this file uses. A token check and an unlink in
								// separate steps let a peer writer commit in the gap and lose its write.
								// A differing token, or a lock that cannot be taken, leaves the file in place.
								await withFileLock(await resolveLockKey(absolutePath), async () => {
									const placeholderStats = await fs
										.stat(absolutePath, { bigint: true })
										.catch(() => undefined)
									if (
										!placeholderStats ||
										versionTokenOfStat(placeholderStats) !== this.placeholderVersion
									) {
										return
									}
									let unlinked = false
									try {
										await fs.unlink(absolutePath)
										unlinked = true
									} catch {
										// the placeholder vanished or the unlink failed
									}
									if (!unlinked) {
										return
									}
									// The file is gone, so its tab must go too: closing only the diff
									// views would leave a clean plain-text tab for a deleted file.
									await this.closeFileTab(absolutePath)
									// The directories open() created for the new file must go with it,
									// innermost first. rmdir refuses a directory another writer populated
									// in the meantime, so the cleanup stops at the first failure.
									for (let i = this.createdDirs.length - 1; i >= 0; i--) {
										try {
											await fs.rmdir(this.createdDirs[i])
										} catch {
											break
										}
									}
								})
							}
							await this.closeOwnDiffView(absolutePath)
						},
						// The tail of the pass belongs to the same guard: a caller that joined this teardown
						// must not repeat it, and a caller that lands while these steps are still running must
						// not start a new pass.
						async () => {
							// Opening the diff evicted any preview tab the file had. This path closes its own diff
							// view and rethrows, so this pass is the only one that can put that preview state back;
							// a caller that merely waited for it must not restore the tabs a second time. reset()
							// stays with the tool caller's error handling, which owns the provider lifecycle.
							await this.restorePreviewTabs()
						},
					)
				} catch {
					// cleanup is best-effort; the guard verdict below is the outcome
				}
				throw error
			}
		}

		// The publish wrote the buffer's exact content to disk, but the
		// document still carries its pre-save dirty flag and the close helpers
		// skip dirty tabs. Revert from disk (content is identical — no write,
		// no token change) to clear the dirty state before the close logic.
		// document.save() would re-publish through the unguarded VS Code file
		// service and advance the on-disk token, so the revert is the
		// content-safe way to clear it.
		// Stop tracking touches and cancel any pending scroll-to-diff before any
		// programmatic editor activation: showTextDocument below can change the
		// active editor even with preserveFocus, so a listener still attached would
		// record this programmatic revert as a user touch and keep the transient
		// tab open against the auto-close preference.
		// A cancellation or disposal that reached teardown while the guarded publish was awaiting
		// already owns this session: that teardown closed the diff views and applied the auto-close
		// preferences. Running this save's own post-publish cleanup on top of it would tear the same
		// session down twice, so the save reports that it did not complete a save flow of its own.
		if (this.teardownPasses > 0) {
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}

		// The post-publish cleanup is a teardown pass like any other, so it goes through the same
		// serialization revertChanges() uses: a cancellation that lands while it runs waits for it
		// instead of closing the same tabs underneath it.
		await this.runTeardown(async () => {
			this.disposeActiveEditorListener()
			this.cancelDeferredScroll()

			// Revert only while the buffer is still exactly what the guard published.
			// Keystrokes typed during the publish would be discarded by a revert, so a
			// buffer that moved on stays dirty: the close helpers skip dirty tabs and
			// the user's text survives in the editor.
			if (updatedDocument.isDirty && updatedDocument.getText() === editedContent) {
				const reconciled = await this.revertDocument(updatedDocument)
				if (!reconciled) {
					// The verdict is load-bearing here for the same reason it is in saveDirectly below:
					// a buffer that stays dirty holds the bytes the guard just published, and an ordinary
					// save - VS Code's own file service, or a later write - can put them back over a newer
					// file. Close and reopen from the published bytes; if that still leaves the buffer
					// dirty, report the committed-write conflict instead of proceeding into the save-over
					// and returning ordinary success, so the caller cannot treat a committed publish as an
					// edit it is free to re-apply.
					await this.closeFileTab(absolutePath)
					await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath))
					const reopened = await this.findReconciliationDocument(absolutePath)
					if (reopened?.isDirty) {
						throw new CommittedWriteBufferConflictError(
							absolutePath,
							"saveChanges: the diff-view save committed its content but could not clear the open buffer.",
						)
					}
				}
			}

			// A save belongs to one task, so its post-publish cleanup closes only this provider's
			// diff tab. closeAllDiffViews() would also close a concurrent task's clean diff view
			// while that task still holds its activation listener and deferred scroll timer against
			// a tab that is gone - the same reason the failure teardown above and reset() scope the
			// close to this provider's own file.
			await this.closeOwnDiffView(absolutePath)

			// Read auto-close preferences from state; fall back to defaults that
			// preserve the existing behavior when unset (saveTask was resolved above
			// for the guarded publish).
			const saveState = await saveTask?.providerRef.deref()?.getState()

			await this.keepOrCloseEditedFile(
				absolutePath,
				this.userTouchedDiffEditor,
				saveState?.autoCloseZooOpenedFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
				saveState?.autoCloseZooOpenedFilesAfterUserEdited ??
					DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
				saveState?.autoCloseZooOpenedNewFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
			)

			// Restore any preview tabs the diff evicted, reconstructing the user's
			// prior not-yet-edited tab state.
			await this.restorePreviewTabs()
		})

		if (this.teardownCancellationRequested) {
			// A cancellation or disposal reached revertChanges() while this save owned the post-publish
			// pass. The publish is on disk, but the session is closing: the waiting caller finalizes
			// it, and diagnostics or the EOL/patch tail below read provider state (newContent,
			// relPath) that the finalization clears. Report no completed save instead.
			this.teardownCancellationRequested = false
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}

		// Getting diagnostics before and after the file edit is a better approach than
		// automatically tracking problems in real-time. This method ensures we only
		// report new problems that are a direct result of this specific edit.
		// Since these are new problems resulting from Roo's edit, we know they're
		// directly related to the work he's doing. This eliminates the risk of Roo
		// going off-task or getting distracted by unrelated issues, which was a problem
		// with the previous auto-debug approach. Some users' machines may be slow to
		// update diagnostics, so this approach provides a good balance between automation
		// and avoiding potential issues where Roo might get stuck in loops due to
		// outdated problem information. If no new problems show up by the time the user
		// accepts the changes, they can always debug later using the '@problems' mention.
		// This way, Roo only becomes aware of new problems resulting from his edits
		// and can address them accordingly. If problems don't change immediately after
		// applying a fix, won't be notified, which is generally fine since the
		// initial fix is usually correct and it may just take time for linters to catch up.

		let newProblemsMessage = ""

		if (diagnosticsEnabled) {
			// Add configurable delay to allow linters time to process and clean up issues
			// like unused imports (especially important for Go and other languages)
			// Ensure delay is non-negative
			const safeDelayMs = Math.max(0, writeDelayMs)

			try {
				await delay(safeDelayMs)
			} catch (error) {
				// Log error but continue - delay failure shouldn't break the save operation
				console.warn(`Failed to apply write delay: ${error}`)
			}

			const postDiagnostics = vscode.languages.getDiagnostics()

			// Get diagnostic settings from state
			const task = this.taskRef.deref()
			const state = await task?.providerRef.deref()?.getState()
			const includeDiagnosticMessages = state?.includeDiagnosticMessages ?? true
			const maxDiagnosticMessages = state?.maxDiagnosticMessages ?? 50

			const newProblems = await diagnosticsToProblemsString(
				getNewDiagnostics(savePreDiagnostics, postDiagnostics),
				[
					vscode.DiagnosticSeverity.Error, // only including errors since warnings can be distracting (if user wants to fix warnings they can use the @problems mention)
				],
				this.cwd,
				includeDiagnosticMessages,
				maxDiagnosticMessages,
			) // Will be empty string if no errors.

			newProblemsMessage =
				newProblems.length > 0 ? `\n\nNew problems detected after saving the file:\n${newProblems}` : ""
		}

		if (this.sessionEpoch !== saveEpoch) {
			// A newer session is open on this provider, so everything below would read - and the
			// two assignments below would write - state the newer session owns. Report no
			// completed save of this save's own and leave the stored results to that session.
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}

		// If the edited content has different EOL characters, we don't want to
		// show a diff with all the EOL differences.
		const newContentEOL = saveNewContent.includes("\r\n") ? "\r\n" : "\n"

		// Normalize EOL characters without trimming content
		const normalizedEditedContent = editedContent.replace(/\r\n|\n/g, newContentEOL)

		// Just in case the new content has a mix of varying EOL characters.
		const normalizedNewContent = saveNewContent.replace(/\r\n|\n/g, newContentEOL)

		if (normalizedEditedContent !== normalizedNewContent) {
			// User made changes before approving edit.
			const userEdits = formatResponse.createPrettyPatch(
				saveRelPath.toPosix(),
				normalizedNewContent,
				normalizedEditedContent,
			)

			// Store the results as class properties for formatFileWriteResponse to use
			this.newProblemsMessage = newProblemsMessage
			this.userEdits = userEdits

			return { newProblemsMessage, userEdits, finalContent: normalizedEditedContent }
		} else {
			// No changes to Roo's edits.
			// Store the results as class properties for formatFileWriteResponse to use
			this.newProblemsMessage = newProblemsMessage
			this.userEdits = undefined

			return { newProblemsMessage, userEdits: undefined, finalContent: normalizedEditedContent }
		}
	}

	/**
	 * Formats a standardized response for file write operations
	 *
	 * @param task Task instance to get protocol info
	 * @param cwd Current working directory for path resolution
	 * @param isNewFile Whether this is a new file or an existing file being modified
	 * @returns Formatted message (JSON)
	 */
	async pushToolWriteResult(task: Task, cwd: string, isNewFile: boolean): Promise<string> {
		if (!this.relPath) {
			throw new Error("No file path available in DiffViewProvider")
		}

		// Only send user_feedback_diff if userEdits exists
		if (this.userEdits) {
			// Create say object for UI feedback
			const say: ClineSayTool = {
				tool: isNewFile ? "newFileCreated" : "editedExistingFile",
				path: getReadablePath(cwd, this.relPath),
				diff: this.userEdits,
			}

			// Send the user feedback
			await task.say("user_feedback_diff", JSON.stringify(say))
		}

		// Build notices array
		const notices = [
			"You do not need to re-read the file, as you have seen all changes",
			"Proceed with the task using these changes as the new baseline.",
			...(this.userEdits
				? [
						"If the user's edits have addressed part of the task or changed the requirements, adjust your approach accordingly.",
					]
				: []),
		]

		const result: {
			path: string
			operation: "created" | "modified"
			notice: string
			user_edits?: string
			problems?: string
		} = {
			path: this.relPath,
			operation: isNewFile ? "created" : "modified",
			notice: notices.join(" "),
		}

		if (this.userEdits) {
			result.user_edits = this.userEdits
		}

		if (this.newProblemsMessage) {
			result.problems = this.newProblemsMessage
		}

		return JSON.stringify(result)
	}

	async revertChanges(): Promise<void> {
		if (!this.relPath || !this.activeDiffEditor) {
			return
		}

		const fileExists = this.editType === "modify"
		const updatedDocument = this.activeDiffEditor.document
		const absolutePath = path.resolve(this.cwd, this.relPath)

		// Stop tracking touches and cancel any pending scroll-to-diff before any
		// programmatic editor activation below.
		this.disposeActiveEditorListener()
		this.cancelDeferredScroll()

		// The publish this save has awaiting has either already run its commit rename or is going
		// to fail without having written anything; only its outcome says which, and committedPublish
		// is not filled in until the publish returns. Deciding now would read "nothing committed" for
		// content that is already on disk and let the branches below unlink or overwrite it. Wait for
		// the outcome, then re-read the session: the publish's own tail may have closed it while this
		// teardown waited.
		const publish = this.publishInFlight
		if (publish !== undefined) {
			// The publish reports its own failure to the save that submitted it; this teardown only
			// needs the state it settled in.
			await publish.catch(() => undefined)
			if (!this.relPath || !this.activeDiffEditor) {
				return
			}
		}

		// A publish that already committed is not undone by a cancellation. The modify branch below
		// would put originalContent back through an unguarded document.save() - the one writer left
		// using the call the comment above saveChanges says every other path avoids - and the create
		// branch would unlink a file the save had just published, which also discards whatever a
		// third party built on it. Same name for the same state as the no-diff path uses: the commit
		// is the point of no return, and the caller that asked for the undo is told so.
		// Read after the wait above: the gate has to describe the publish's outcome, not the state
		// this teardown started in.
		const committedAfterPublish =
			this.committedPublish !== undefined && arePathsEqual(this.committedPublish.path, absolutePath)
		const committedContent = this.committedPublish?.content

		// Set inside the pass when the committed buffer survives every attempt to clear it; read by the
		// report after the pass. A local, because only this cancellation's teardown can establish it.
		let committedBufferUncleared = false
		const ownedTeardown = await this.runTeardown(
			async () => {
				if (committedAfterPublish) {
					// Clear the dirty flag from the published bytes rather than writing over them, and only
					// while the buffer still holds exactly what landed: text typed after the accept survives.
					if (updatedDocument.isDirty && updatedDocument.getText() === committedContent) {
						const reconciled = await this.revertDocument(updatedDocument)
						if (!reconciled) {
							// The verdict is load-bearing here for the same reason it is in the save teardown above
							// (:861-:867): a buffer that stays dirty holds the bytes the guard published, and an
							// ordinary save - VS Code's own file service, or a later write - can put them back over a
							// newer file. Close and reopen from the published bytes, which is the same second chance
							// that path gives, and remember whether it left the buffer dirty.
							//
							// The reason is recorded rather than thrown here: the tab work, the preview restore and
							// the reset still have to run, and the report below is already placed after the pass for
							// that reason. Throwing from inside the pass would leave a cancellation waiting on a
							// teardown that had stopped half-way through the tabs.
							// Fail-closed on the reopen itself. A second chance that could not run left the buffer
							// uncleared just as surely as one that ran and came back dirty, and nothing here can
							// prove otherwise, so the flag is set before the attempt rather than only after it.
							committedBufferUncleared = true
							try {
								await this.closeFileTab(absolutePath)
								await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath))
								committedBufferUncleared =
									(await this.findReconciliationDocument(absolutePath))?.isDirty === true
							} catch {
								// best-effort: the flag already says the only thing the failure proves, and the pass
								// has to go on to the tab work, the preview restore and the reset. A teardown that
								// stopped at its own reconciliation would abandon a session whose caller is waiting
								// for it to finalize.
							}
						}
					}
					await this.closeOwnDiffView(absolutePath)
					// The tab rules are the modify branch's, because the tab situation is the same: a
					// committed file the user may or may not have touched.
					const committedState = await this.taskRef.deref()?.providerRef.deref()?.getState()
					await this.keepOrCloseEditedFile(
						absolutePath,
						false,
						committedState?.autoCloseZooOpenedFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
						committedState?.autoCloseZooOpenedFilesAfterUserEdited ??
							DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
						committedState?.autoCloseZooOpenedNewFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
					)
					return
				}
				if (!fileExists) {
					if (updatedDocument.isDirty) {
						await updatedDocument.save()
					}

					// A rejection belongs to one task, so this teardown closes only this provider's
					// diff tab rather than every clean diff view in the workbench.
					await this.closeOwnDiffView(absolutePath)
					// The file was newly created for this edit; close its transiently
					// opened tab before deleting it from disk.
					await this.closeFileTab(absolutePath)
					await fs.unlink(absolutePath)

					// Remove only the directories we created, in reverse order.
					for (let i = this.createdDirs.length - 1; i >= 0; i--) {
						await fs.rmdir(this.createdDirs[i])
					}
				} else {
					// Revert document. The undo removes exactly what the preview wrote and
					// keeps whatever the buffer gained after the preview landed - edits
					// the user typed and saved while the approval prompt was still open.
					// Rolling back to originalContent across the whole buffer is only
					// justified when nobody touched the buffer in between, and the recorded
					// preview text is what says so: while the buffer still equals it, the
					// whole-buffer restore below is byte-for-byte the rollback this method
					// has always performed. Once the buffer differs, each previewed region
					// is undone on its own and a region the user rewrote out from under the
					// preview keeps the user's text - a refused edit may discard the edit,
					// never an unrelated save. Nothing here re-reads the file: after a user
					// save the disk text already contains the preview, so the buffer is the
					// only truth to undo within.
					const edit = new vscode.WorkspaceEdit()
					const currentText = updatedDocument.getText()
					const previewed = this.previewAppliedContent

					if (previewed === undefined || currentText === previewed) {
						const fullRange = new vscode.Range(
							updatedDocument.positionAt(0),
							updatedDocument.positionAt(currentText.length),
						)

						edit.replace(updatedDocument.uri, fullRange, this.stripAllBOMs(this.originalContent ?? ""))
					} else {
						for (const undo of this.previewUndoRegions(
							this.originalContent ?? "",
							previewed,
							currentText,
						)) {
							edit.replace(
								updatedDocument.uri,
								new vscode.Range(
									updatedDocument.positionAt(undo.start),
									updatedDocument.positionAt(undo.end),
								),
								undo.text,
							)
						}
					}

					// Apply the edit and save. With an untouched buffer this is the
					// historical full rollback and still shows in local history only when
					// the user made changes of their own; a dirty buffer keeps those changes.
					await vscode.workspace.applyEdit(edit)
					await updatedDocument.save()

					// Same scoping as the create branch above: the revert is this task's, so only this
					// provider's diff tab goes.
					await this.closeOwnDiffView(absolutePath)

					// Read auto-close preferences from state; fall back to defaults that
					// preserve the existing behavior when unset.
					const revertTask = this.taskRef.deref()
					const revertState = await revertTask?.providerRef.deref()?.getState()

					await this.keepOrCloseEditedFile(
						absolutePath,
						false,
						revertState?.autoCloseZooOpenedFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
						revertState?.autoCloseZooOpenedFilesAfterUserEdited ??
							DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
						revertState?.autoCloseZooOpenedNewFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
					)
				}
			},
			// The tail of the pass belongs to the same guard: a caller that joined this teardown
			// must not repeat it, and a caller that lands while these steps are still running must
			// not start a new pass.
			async () => {
				// Another teardown started first and already ran the pass over this session's buffers,
				// tabs and preview state. Restoring preview tabs or resetting here again would be that
				// same work a second time, and the reset would clear state whose closing this provider
				// does not own. The pass that started the teardown finalizes the session.
				// Restore any preview tabs the diff evicted, reconstructing the user's
				// prior not-yet-edited tab state.
				// Edit is done.
				// The claim, not a flag read back afterwards, is what keeps a caller that joined this
				// pass from closing the session a second time.
				await this.restorePreviewTabs()
				await this.finalizeSession(() => this.reset())
			},
		)

		if (!ownedTeardown) {
			// The pass that started the teardown owns the tab work, so this caller must not repeat
			// it. A pass that carries its own finalization (revertChanges passes do) has already
			// claimed the close. A pass without one - a save's post-publish cleanup, or a rejected
			// save's discard cleanup - leaves the session open, and the tool caller whose error
			// handling owns that reset may never come back after a cancellation or disposal. Whoever
			// gets here first claims it; a second waiter joins the claim instead of resetting again.
			await this.finalizeSession(() => this.reset())
		}
		if (committedAfterPublish) {
			// Reported after the pass so the tab work, the preview restore and the reset all still
			// happen: a cancellation that lands on a committed publish closes the session, it just
			// cannot roll the content back. Both the owner and any caller that joined the pass see the
			// same signal, because both were waiting on this outcome.
			throw new CommittedWriteBufferConflictError(
				absolutePath,
				// The detail says which of the two things happened: the cancellation arriving late, or the
				// buffer surviving the attempt to clear it. They are different states and the caller's next
				// step differs - one is settled content the caller must not reapply, the other is settled
				// content with a live buffer that can still be saved over it.
				committedBufferUncleared
					? "revertChanges: the publish committed and the open buffer could not be cleared from its content."
					: "revertChanges: a cancellation arrived after the guarded publish had committed.",
			)
		}
	}

	/**
	 * Close every clean Zoo diff tab in the workbench. After the per-task teardowns were
	 * scoped, only the fallback in reset() still calls this, for the case where the provider
	 * no longer knows which file it was editing; every teardown that has a path in scope
	 * closes just its own view, so one task's rejected or saved edit cannot disturb another
	 * task's open diff view.
	 */
	private async closeAllDiffViews(): Promise<void> {
		const closeOps = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter((tab) => {
				// Check for standard diff views with our URI scheme
				if (
					tab.input instanceof vscode.TabInputTextDiff &&
					tab.input.original.scheme === DIFF_VIEW_URI_SCHEME &&
					!tab.isDirty
				) {
					return true
				}

				// Also check by tab label for our specific diff views
				// This catches cases where the diff view might be created differently
				// when files are pre-opened as text documents
				if (tab.label.includes(DIFF_VIEW_LABEL_CHANGES) && !tab.isDirty) {
					return true
				}

				return false
			})
			.map((tab) =>
				vscode.window.tabGroups.close(tab).then(
					() => undefined,
					(err) => {
						console.error(`Failed to close diff tab ${tab.label}`, err)
					},
				),
			)

		await Promise.all(closeOps)
	}

	/**
	 * Close only this provider's diff tab. closeAllDiffViews() closes every clean
	 * diff tab in the workbench, so a rejected save would also close another task's
	 * diff view while that task's provider still holds its activation listener and
	 * deferred scroll timer against a tab that is gone. A rejection belongs to one
	 * task, so the cleanup must stay inside that task's view.
	 */
	private async closeOwnDiffView(absolutePath: string): Promise<void> {
		const target = path.resolve(absolutePath)
		const tabs = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter((tab) => {
				if (tab.isDirty) {
					return false
				}
				if (tab.input instanceof vscode.TabInputTextDiff) {
					// Only Zoo's own diff tabs, not a Source Control diff the user has open
					// for the same file.
					return (
						// The comparison is the shared one, not a spelling compare: openDiffEditor() reuses a
						// tab through arePathsEqual, so a tab it handed this provider can come back under the
						// other casing on Windows and still have to be found here.
						tab.input.original.scheme === DIFF_VIEW_URI_SCHEME &&
						arePathsEqual(tab.input.modified.fsPath, target)
					)
				}
				// A diff tab for a file that was already open is identified by its label
				// rather than by the URI scheme. A basename alone cannot tell two tasks in
				// different directories apart, so the label only counts when the tab's own
				// URI points at this provider's target.
				const uri = (tab.input as { uri?: { fsPath?: string } })?.uri
				return (
					// The tab's own URI decides, through the same comparison the opener used to pick this
					// tab up: arePathsEqual normalizes and, on Windows, folds case - which is how a tab
					// ends up carrying a different spelling of the file the provider is tracking. The
					// closer gets no independent case rule: it may not be more eager than the opener.
					typeof uri?.fsPath === "string" &&
					arePathsEqual(uri.fsPath, target) &&
					typeof tab.label === "string" &&
					tab.label.startsWith(`${path.basename(target)}: ${DIFF_VIEW_LABEL_CHANGES}`)
				)
			})
		for (const tab of tabs) {
			try {
				await vscode.window.tabGroups.close(tab)
			} catch {
				// best-effort: the tab stays open
			}
		}
	}
	/**
	 * Only one teardown path may act on a document at a time. A cancellation can reach
	 * revertChanges() while a rejected save is already discarding the same buffer, and
	 * both would edit the document and close the same tabs. The second caller awaits the
	 * cleanup already in flight instead of repeating it.
	 */
	private async runTeardown(
		cleanup: () => Promise<void>,
		// Steps that belong to the same teardown pass but run after the cleanup callback: the
		// preview-tab restore and reset(). They have to sit inside the tracked promise, or a
		// cancellation landing after the callback settled and before these finished would see
		// no teardown in flight and run the whole pass - document revert, tab closing, restore,
		// reset - a second time.
		finalize?: () => Promise<void>,
	): Promise<boolean> {
		if (this.teardownInFlight !== undefined) {
			// Record the cancellation before waiting: the pass that owns the session has to know a
			// cancellation is waiting on it, and the waiting caller must not leave the session
			// mid-edit if that pass turns out not to finalize it.
			this.teardownCancellationRequested = true
			await this.teardownInFlight
			// A rejection here is the owning pass telling this caller its cleanup failed: the
			// content it was waiting behind may still be dirty and its tab still open, so this
			// caller must not claim the close as though the session had been tidied.
			// Not ours: the caller that started this teardown owns everything that
			// belongs to it, including the steps that follow the callback.
			return false
		}
		// A gate, not the cleanup promise itself: the tracked promise stays in place until
		// the finalization settles, so a late caller waits for the whole pass.
		// A pass starts clean: a cancellation recorded for an earlier pass must not leak into
		// this one.
		this.teardownCancellationRequested = false
		// The gate carries the pass's outcome, not only its completion. A caller that joined a
		// pass whose cleanup threw has to learn that the buffer may still be dirty and the tab
		// still open, instead of resuming as though the session had been tidied and claiming the
		// close of a session it never tidied.
		let release!: () => void
		let failGate!: (error: unknown) => void
		const tracked = new Promise<void>((resolve, reject) => {
			release = resolve
			failGate = reject
		})
		// The pass that owns the gate never awaits it, so a failed pass with no waiter would
		// leave this rejection unhandled. Attaching a handler here does not change what a
		// waiter sees: they await `tracked` itself, and it still rejects for them.
		tracked.catch(() => {})
		this.teardownInFlight = tracked
		this.teardownPasses++
		let failure: unknown
		let cleanedUp = false
		try {
			await cleanup()
			if (finalize) {
				await finalize()
			}
			cleanedUp = true
		} catch (error) {
			failure = error
			throw error
		} finally {
			this.teardownInFlight = undefined
			if (cleanedUp) {
				release()
			} else {
				failGate(failure)
			}
		}
		return true
	}

	/**
	 * Run the session's finalization exactly once. The first caller claims it and runs it;
	 * anyone who arrives while it is running awaits that attempt rather than starting their own,
	 * and anyone who arrives after it is done does nothing. A pass that owns its own teardown and
	 * a caller that merely waited for one go through here, which is what keeps "only one caller
	 * owns reset()" true regardless of how many cancellations piled onto the same pass.
	 */
	private async finalizeSession(finalize: () => Promise<void>): Promise<void> {
		if (this.finalizationInFlight) {
			await this.finalizationInFlight
			return
		}
		if (this.sessionFinalizationClaimed) {
			return
		}
		const inFlight = finalize()
		this.finalizationInFlight = inFlight
		try {
			await inFlight
			this.sessionFinalizationClaimed = true
		} finally {
			this.finalizationInFlight = undefined
		}
	}

	// Stop tracking user activation of the target file. Called before any
	// programmatic showTextDocument so our own re-show never counts as a "touch".
	private disposeActiveEditorListener(): void {
		this.activeEditorListener?.dispose()
		this.activeEditorListener = undefined
		this.diffEditorSelectionListener?.dispose()
		this.diffEditorSelectionListener = undefined
		this.diffScrollListener?.dispose()
		this.diffScrollListener = undefined
	}

	// Cancel any pending deferred scroll-to-diff. Must run as soon as the user
	// accepts/denies (before saveChanges/revertChanges restore the pre-edit
	// viewport), otherwise a late timer could fire after the scroll-restore and
	// yank the file back to the diff target. With auto-approve this window is
	// especially tight because save runs immediately after scrollToFirstDiff.
	private cancelDeferredScroll(): void {
		if (this.deferredScrollTimer !== undefined) {
			clearTimeout(this.deferredScrollTimer)
			this.deferredScrollTimer = undefined
		}
	}

	// Shared accept/deny cleanup: applies the user's auto-close preferences to
	// decide whether to keep or close the edited file's tab after the diff settles.
	//
	// Decision table (evaluated in order; first match wins):
	//   1. File was already open before the edit -> always keep (closing it would
	//      be destructive; user-opened tabs are never auto-closed).
	//   2. editType==="create" AND autoCloseZooOpenedNewFiles -> close the new file's tab.
	//   3. userTouchedDocument OR keepIfTouchedDiff -> the "keep if touched" guard
	//      applies; it is overridden (close) only when BOTH autoCloseZooOpenedFiles
	//      and autoCloseZooOpenedFilesAfterUserEdited are enabled. The override is a
	//      refinement of the base auto-close, so it has no effect when the base
	//      setting is off.
	//   4. autoCloseZooOpenedFiles=false -> keep the transiently-opened tab.
	//   5. autoCloseZooOpenedFiles=true -> close the transiently-opened tab.
	//
	// The default value of autoCloseZooOpenedFiles is false (opt-in), so by default
	// branch 4 applies and the edited file stays open. See DEFAULT_AUTO_CLOSE_* in
	// @roo-code/types for the single source of truth for these defaults.
	//
	// keepIfTouchedDiff is passed as true from saveChanges() when the user clicked
	// or typed inside the diff editor itself.
	private async keepOrCloseEditedFile(
		absolutePath: string,
		keepIfTouchedDiff = false,
		autoCloseZooOpenedFiles = DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
		autoCloseZooOpenedFilesAfterUserEdited = DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
		autoCloseZooOpenedNewFiles = DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
	): Promise<void> {
		// Files the user already had open are never auto-closed.
		if (this.documentWasOpen) {
			await this.showEditedFileWithoutDisruptingFocus(absolutePath)
			return
		}

		// New files on the accept path: close when autoCloseZooOpenedNewFiles is enabled.
		if (this.editType === "create" && autoCloseZooOpenedNewFiles) {
			await this.closeFileTab(absolutePath)
			return
		}

		const userInteracted = this.userTouchedDocument || keepIfTouchedDiff
		if (userInteracted) {
			// Override the "keep if touched" guard only when the base auto-close is
			// also enabled; the override is a refinement, not an independent toggle.
			if (autoCloseZooOpenedFiles && autoCloseZooOpenedFilesAfterUserEdited) {
				await this.closeFileTab(absolutePath)
			} else {
				await this.showEditedFileWithoutDisruptingFocus(absolutePath)
			}
			return
		}

		// Transient tab opened by Zoo: close only when auto-close is enabled (opt-in);
		// keep and re-show it otherwise (the default).
		if (autoCloseZooOpenedFiles) {
			await this.closeFileTab(absolutePath)
		} else {
			await this.showEditedFileWithoutDisruptingFocus(absolutePath)
		}
	}

	// Re-show the edited file so it stays open after the diff closes and restore
	// its pre-edit scroll position, WITHOUT disrupting wherever the user is
	// currently looking. showTextDocument activates the target's tab in its
	// group, so if the user navigated to a different file during the diff (e.g.
	// they clicked back to file-1 while file-2 was being edited), naively showing
	// the edited file would yank the active editor onto it. We capture the user's
	// active editor first and re-activate it afterward when it differs.
	private async showEditedFileWithoutDisruptingFocus(absolutePath: string): Promise<void> {
		const userActiveEditor = vscode.window.activeTextEditor
		const userWasElsewhere =
			!!userActiveEditor &&
			!(
				userActiveEditor.document.uri.scheme === "file" &&
				arePathsEqual(userActiveEditor.document.uri.fsPath, absolutePath)
			)

		// When the tab needs re-pinning we must briefly focus it, since
		// workbench.action.pinEditor only acts on the active editor. Otherwise we
		// keep the user's focus undisturbed with preserveFocus.
		const editor = await vscode.window.showTextDocument(vscode.Uri.file(absolutePath), {
			preview: false,
			preserveFocus: !this.documentWasPinned,
		})
		// Determine the scroll line to restore. Prefer the most-recently-scrolled
		// source: if the user scrolled in the diff, reveal that line; if they
		// scrolled in the target file's own editor, use that position; otherwise
		// fall back to the scroll position the file had before the edit began.
		const restoreScrollLine =
			this.lastScrolledSource === "targetFile"
				? this.targetFileScrollLine
				: this.lastScrolledSource === "diff"
					? this.diffScrollLine
					: this.preEditScrollLine
		if (restoreScrollLine !== undefined) {
			editor.revealRange(
				new vscode.Range(restoreScrollLine, 0, restoreScrollLine, 0),
				vscode.TextEditorRevealType.AtTop,
			)
		}

		// Restore the pin state that was dropped when the tab was closed to open
		// the diff. The edited file is active here (we focused it above), so the
		// command targets the correct tab.
		if (this.documentWasPinned) {
			try {
				await vscode.commands.executeCommand("workbench.action.pinEditor")
			} catch (err) {
				console.error(`Failed to re-pin edited file`, err)
			}
		}

		// If the user was viewing a different editor, re-activate it so the edited
		// file stays open in the background instead of stealing the foreground.
		if (userWasElsewhere && userActiveEditor) {
			try {
				await vscode.window.showTextDocument(userActiveEditor.document, {
					viewColumn: userActiveEditor.viewColumn,
					preserveFocus: false,
				})
			} catch (err) {
				console.error(`Failed to restore user's active editor`, err)
			}
		}
	}

	// Capture unrelated preview tabs (italicized, not-yet-edited) along with their
	// current scroll position and editor group. Opening the diff reuses the group's
	// single preview slot and evicts these tabs; the snapshot lets us restore them
	// in the correct group after the diff session ends. The diff target is excluded
	// since it is about to be replaced by the diff view anyway.
	private captureUnrelatedPreviewTabs(
		diffTargetPath: string,
	): Array<{ uri: vscode.Uri; scrollLine: number | undefined; viewColumn: vscode.ViewColumn }> {
		return vscode.window.tabGroups.all.flatMap((group) =>
			group.tabs
				.filter(
					(tab) =>
						tab.isPreview &&
						tab.input instanceof vscode.TabInputText &&
						tab.input.uri.scheme === "file" &&
						!arePathsEqual(tab.input.uri.fsPath, diffTargetPath),
				)
				.map((tab) => {
					const uri = (tab.input as vscode.TabInputText).uri
					const visibleEditor = vscode.window.visibleTextEditors.find(
						(e) => e.document.uri.scheme === "file" && arePathsEqual(e.document.uri.fsPath, uri.fsPath),
					)
					return {
						uri,
						scrollLine: visibleEditor?.visibleRanges?.[0]?.start.line,
						viewColumn: group.viewColumn,
					}
				}),
		)
	}

	// Restore preview tabs captured before the diff opened, but only those VS Code
	// evicted. Each is re-opened in preview mode (preserving the user's
	// not-yet-edited state) without stealing focus, and its prior scroll position
	// is reapplied.
	private async restorePreviewTabs(): Promise<void> {
		for (const snapshot of this.snapshotPreviewTabs) {
			const stillOpen = vscode.window.tabGroups.all
				.flatMap((group) => group.tabs)
				.some(
					(tab) =>
						tab.input instanceof vscode.TabInputText &&
						tab.input.uri.scheme === "file" &&
						arePathsEqual(tab.input.uri.fsPath, snapshot.uri.fsPath),
				)

			if (stillOpen) {
				continue
			}

			// The file may have been deleted, renamed, or moved during the diff
			// session. Skip restoring a tab whose underlying file no longer exists.
			try {
				await fs.access(snapshot.uri.fsPath)
			} catch {
				continue
			}

			try {
				const editor = await vscode.window.showTextDocument(snapshot.uri, {
					preview: true,
					preserveFocus: true,
					viewColumn: snapshot.viewColumn,
				})
				if (snapshot.scrollLine !== undefined) {
					editor.revealRange(
						new vscode.Range(snapshot.scrollLine, 0, snapshot.scrollLine, 0),
						vscode.TextEditorRevealType.AtTop,
					)
				}
			} catch (err) {
				console.error(`Failed to restore preview tab ${snapshot.uri.fsPath}`, err)
			}
		}
		this.snapshotPreviewTabs = []
	}

	// Close the plain (non-diff) editor tab for the target file. Used when the
	// file was opened transiently for the diff and the user never interacted
	// with it, so it should not linger after accept/deny.
	private async closeFileTab(absolutePath: string): Promise<void> {
		const tabs = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter(
				(tab) =>
					tab.input instanceof vscode.TabInputText &&
					tab.input.uri.scheme === "file" &&
					arePathsEqual(tab.input.uri.fsPath, absolutePath) &&
					!tab.isDirty,
			)

		for (const tab of tabs) {
			try {
				await vscode.window.tabGroups.close(tab)
			} catch (err) {
				console.error(`Failed to close file tab ${tab.label}`, err)
			}
		}
	}

	private async openDiffEditor(): Promise<vscode.TextEditor> {
		if (!this.relPath) {
			throw new Error(
				"No file path set for opening diff editor. Ensure open() was called before openDiffEditor()",
			)
		}

		const uri = vscode.Uri.file(path.resolve(this.cwd, this.relPath))

		// If this diff editor is already open (ie if a previous write file was
		// interrupted) then we should activate that instead of opening a new
		// diff.
		const diffTab = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.find(
				(tab) =>
					tab.input instanceof vscode.TabInputTextDiff &&
					tab.input?.original?.scheme === DIFF_VIEW_URI_SCHEME &&
					arePathsEqual(tab.input.modified.fsPath, uri.fsPath),
			)

		if (diffTab && diffTab.input instanceof vscode.TabInputTextDiff) {
			const editor = await vscode.window.showTextDocument(diffTab.input.modified, { preserveFocus: true })
			return editor
		}

		// Open new diff editor.
		return new Promise<vscode.TextEditor>((resolve, reject) => {
			const fileName = path.basename(uri.fsPath)
			const fileExists = this.editType === "modify"
			const DIFF_EDITOR_TIMEOUT = 10_000 // ms

			let timeoutId: NodeJS.Timeout | undefined
			const disposables: vscode.Disposable[] = []

			const cleanup = () => {
				if (timeoutId) {
					clearTimeout(timeoutId)
					timeoutId = undefined
				}
				disposables.forEach((d) => d.dispose())
				disposables.length = 0
			}

			// Set timeout for the entire operation
			timeoutId = setTimeout(() => {
				cleanup()
				reject(
					new Error(
						`Failed to open diff editor for ${uri.fsPath} within ${DIFF_EDITOR_TIMEOUT / 1000} seconds. The editor may be blocked or VS Code may be unresponsive.`,
					),
				)
			}, DIFF_EDITOR_TIMEOUT)

			// Listen for document open events - more efficient than scanning all tabs
			disposables.push(
				vscode.workspace.onDidOpenTextDocument(async (document) => {
					// Only match file:// scheme documents to avoid git diffs
					if (document.uri.scheme === "file" && arePathsEqual(document.uri.fsPath, uri.fsPath)) {
						// Wait a tick for the editor to be available
						await new Promise((r) => setTimeout(r, 0))

						// Find the editor for this document
						const editor = vscode.window.visibleTextEditors.find(
							(e) => e.document.uri.scheme === "file" && arePathsEqual(e.document.uri.fsPath, uri.fsPath),
						)

						if (editor) {
							cleanup()
							resolve(editor)
						}
					}
				}),
			)

			// Also listen for visible editor changes as a fallback
			disposables.push(
				vscode.window.onDidChangeVisibleTextEditors((editors) => {
					const editor = editors.find((e) => {
						const isFileScheme = e.document.uri.scheme === "file"
						const pathMatches = arePathsEqual(e.document.uri.fsPath, uri.fsPath)
						return isFileScheme && pathMatches
					})
					if (editor) {
						cleanup()
						resolve(editor)
					}
				}),
			)

			// Pre-open the file as a text document to ensure it doesn't open in preview mode
			// This fixes issues with files that have custom editor associations (like markdown preview)
			vscode.window
				.showTextDocument(uri, { preview: false, viewColumn: vscode.ViewColumn.Active, preserveFocus: true })
				.then(() => {
					// Execute the diff command after ensuring the file is open as text
					return vscode.commands.executeCommand(
						"vscode.diff",
						vscode.Uri.parse(`${DIFF_VIEW_URI_SCHEME}:${fileName}`).with({
							query: Buffer.from(this.originalContent ?? "").toString("base64"),
						}),
						uri,
						`${fileName}: ${fileExists ? `${DIFF_VIEW_LABEL_CHANGES}` : "New File"} (Editable)`,
						{ preserveFocus: true },
					)
				})
				.then(
					() => {
						// Command executed successfully, now wait for the editor to appear
					},
					(err: unknown) => {
						cleanup()
						const message = err instanceof Error ? err.message : String(err)
						reject(new Error(`Failed to execute diff command for ${uri.fsPath}: ${message}`))
					},
				)
		})
	}

	private scrollEditorToLine(line: number) {
		if (this.activeDiffEditor) {
			const scrollLine = line + 4

			this.activeDiffEditor.revealRange(
				new vscode.Range(scrollLine, 0, scrollLine, 0),
				vscode.TextEditorRevealType.InCenter,
			)
		}
	}

	scrollToFirstDiff() {
		const editor = this.activeDiffEditor
		if (!editor) {
			return
		}

		const targetLine = this.findFirstDiffLine(editor)
		if (targetLine === undefined) {
			return
		}

		// Reveal on the live modified-side editor, then once more after the diff
		// editor's late layout pass settles. When the file was already open and
		// scrolled away from the top, the vscode.diff command re-lays-out the diff
		// and momentarily snaps the viewport to the top; a single synchronous
		// reveal can be overridden by that pass. The deferred reveal is gated on
		// the diff still being active so a stale timer can never act on a diff
		// opened by a later edit.
		this.revealDiffLine(this.resolveLiveEditor(editor), targetLine)

		this.cancelDeferredScroll()
		this.deferredScrollTimer = setTimeout(() => {
			this.deferredScrollTimer = undefined
			if (this.activeDiffEditor === editor) {
				this.revealDiffLine(this.resolveLiveEditor(editor), targetLine)
			}
		}, 100)
	}

	// The TextEditor reference captured when the diff opened can be a stale,
	// detached instance whose visibleRanges no longer reflect the on-screen diff
	// widget (this happens when the file was already open before the edit). A
	// revealRange on that stale editor is a silent no-op because it believes the
	// target line is already visible. Re-resolve the current modified-side editor
	// for the same document at scroll time so the reveal drives the live viewport.
	private resolveLiveEditor(editor: vscode.TextEditor): vscode.TextEditor {
		return (
			vscode.window.visibleTextEditors.find(
				(e) => e.document.uri.scheme === "file" && e.document === editor.document,
			) ?? editor
		)
	}

	// Index of the first change in the MODIFIED (right-hand) document, or
	// undefined when there is no change. For removals this is the line that now
	// occupies the position of the removed block.
	private findFirstDiffLine(editor: vscode.TextEditor): number | undefined {
		const document = editor.document
		const currentContent = document.getText()
		const diffs = diff.diffLines(this.originalContent || "", currentContent)

		let lineCount = 0

		for (const part of diffs) {
			if (part.added || part.removed) {
				// A pure removal at the end of the file leaves the first-change line
				// at (or past) the end of the modified document. Revealing a range at
				// that out-of-bounds line clamps to the last line and the composite
				// diff widget never moves. Clamp the target into the document so the
				// reveal always lands on a real line.
				const lastLine = Math.max(0, document.lineCount - 1)
				return Math.min(lineCount, lastLine)
			}

			if (!part.removed) {
				lineCount += part.count || 0
			}
		}

		return undefined
	}

	private revealDiffLine(editor: vscode.TextEditor, targetLine: number) {
		// Clamp again at reveal time: deferred reveals can run after a later edit
		// shortened the document, and an out-of-bounds selection would snap the
		// composite diff widget back to the top and leave it stuck there.
		const lastLine = Math.max(0, editor.document.lineCount - 1)
		const safeLine = Math.min(Math.max(0, targetLine), lastLine)

		// Anchor the selection on the target line before revealing. update() parks
		// the selection at (0,0) to keep it out of the stream animation; moving the
		// selection to the target first nudges the composite diff widget toward the
		// change. preserveFocus semantics are unaffected because we never activate
		// the editor here.
		const targetPosition = new vscode.Position(safeLine, 0)
		editor.selection = new vscode.Selection(targetPosition, targetPosition)

		const lineLength = editor.document.lineAt ? editor.document.lineAt(safeLine).text.length : 0
		editor.revealRange(new vscode.Range(safeLine, 0, safeLine, lineLength), vscode.TextEditorRevealType.InCenter)
	}

	/**
	 * The rollback list for a buffer that moved after the preview landed. changed
	 * runs come from diffLines of original against previewed; a run whose previewed
	 * text the buffer still carries verbatim is swapped back to the original text,
	 * and a run the buffer no longer carries was rewritten by the user and stays
	 * untouched. Search anchors come from the unchanged runs beside each changed
	 * run - so a pure insertion or a pure deletion is still a findable region - and
	 * narrow step by step (both anchors, one anchor, the inserted text alone, and
	 * for a pure deletion the bare insertion point). Every accepted match must sit
	 * on line boundaries, so a short line cannot match inside a longer one, and
	 * matches are consumed left to right without overlapping an earlier accepted
	 * region: the edits apply to the buffer as it stands now.
	 */
	private previewUndoRegions(
		original: string,
		previewed: string,
		current: string,
	): { start: number; end: number; text: string }[] {
		// Region text is built from the original and the recorded preview, and
		// both may carry LF while the buffer the search runs on was saved with CRLF.
		// Rewriting the inputs to the buffer's endings keeps the needles and the text
		// put back in the form the buffer actually holds - a CRLF file's rollback
		// neither mis-locates its regions nor inserts LF blocks into a CRLF file.
		const alignedOriginal = this.matchLineEndings(original, current)
		const alignedPreviewed = this.matchLineEndings(previewed, current)
		const changes = diff.diffLines(this.stripAllBOMs(alignedOriginal), alignedPreviewed)
		const regions: { start: number; end: number; text: string }[] = []
		let lastUnchanged = ""
		// The search boundary for the runs after this one: the offset a later region may not
		// land before. It is written once per changed run, from what that run's own scan found
		// (regionEnd below), and never read off the edits list. A run the buffer refuses to
		// place has no edit to derive an advance from, and a boundary left behind a refused
		// region lets the next region match a copy that stands before it.
		let prevEnd = 0
		for (let i = 0; i < changes.length; i++) {
			const run = changes[i]
			if (!run.added && !run.removed) {
				lastUnchanged = run.value
				continue
			}
			const removed = run.removed ? run.value : ""
			let added = run.added ? run.value : ""
			if (run.removed) {
				const paired = changes[i + 1]
				if (paired && paired.added) {
					added = paired.value
					i++
				}
			}
			const following = changes[i + 1]
			const after = following && !following.added && !following.removed ? following.value.slice(0, 40) : ""
			// A left neighbour is only a neighbour the line-edge tests can use when it begins on a
			// line edge: a tail cut out of the middle of a line wider than the limit starts
			// inside that line, and every edge test below then refuses a neighbour that
			// survived whole. So the tail is grown back to the start of the line it begins
			// in, and never past it.
			const neighbourTail = lastUnchanged.slice(-40)
			const tailCutInsideALine = lastUnchanged.length > 40 && lastUnchanged[lastUnchanged.length - 41] !== "\n"
			const neighbourStart = tailCutInsideALine
				? lastUnchanged.lastIndexOf("\n", lastUnchanged.length - 41)
				: lastUnchanged.length - neighbourTail.length - 1
			const before = lastUnchanged.slice(neighbourStart + 1)
			// Which anchors a needle really carries decides which check protects its accept: a needle built
			// from both neighbours has to be the only such copy, a needle built from one neighbour has to
			// agree with the far side about the place, a needle with no neighbour at all is accepted where it
			// first lands as before, and the previewed text on its own stays guarded by the veto below.
			type AttemptSide = "framed" | "right" | "left" | "none" | "bare"
			const attempts: { needle: string; lead: number; width: number; side: AttemptSide }[] = [
				{
					needle: before + added + after,
					lead: before.length,
					width: added.length,
					side:
						before !== "" && after !== ""
							? "framed"
							: after !== ""
								? "right"
								: before !== ""
									? "left"
									: "none",
				},
			]
			if (added !== "") {
				attempts.push(
					// A one-sided needle is only one-sided when its anchor is there to hold it: with no line
					// before the region, the needle built from that neighbour is the previewed text on its
					// own, and the bare attempt below searches the very same text under stricter terms.
					// Building it anyway let an anchor-less copy win the region on an anchor the record
					// never had, which is a place no neighbour frames.
					...(after !== ""
						? [{ needle: added + after, lead: 0, width: added.length, side: "right" as const }]
						: []),
					...(before !== ""
						? [
								{
									needle: before + added,
									lead: before.length,
									width: added.length,
									side: "left" as const,
								},
							]
						: []),
					// The previewed text on its own is a needle the buffer answers anywhere. The very
					// line the preview wrote can sit untouched where the preview never reached - the
					// unchanged tail of the file is the usual copy - and swapping that copy for the
					// original text discards a line no preview ever touched. A bare match counts only
					// where the neighbours still say the preview landed, and only while nothing says
					// the choice is not in the buffer to make.
					{ needle: added, lead: 0, width: added.length, side: "bare" },
				)
			}
			if (added === "" && before !== "" && after !== "") {
				attempts.push({ needle: before + after, lead: before.length, width: added.length, side: "framed" })
			}
			let placed = false
			let bareOnly: { start: number; end: number } | undefined
			let ambiguousBare = false
			// Two more ways the buffer declines to name the place: the fully framed copy sits in it twice,
			// and the two sides of the region each name a different copy. Both end the way an ambiguous
			// bare copy ends - no edit at all, plus a report that says which state it ended in.
			let framedTwice = false
			let sidesDiffer = false
			// The same side can frame the region twice as well: the previewed text sits on two
			// line edges with the same surviving neighbour, and nothing in the buffer says which
			// copy the preview wrote. It ends the way the other two do - no edit, plus a report.
			let sameSideTwice = false
			// What this run's own scan learned about the region's places, kept apart from the
			// edits list: regionEnd is the offset past the last eligible place the scan can find,
			// and regionScans are the searches that have to run to their end before that offset is
			// known. An accepted place sets it directly; a refusal pushes it with the searches.
			let regionEnd = prevEnd
			const regionScans: {
				needle: string
				lead: number
				width: number
				landing?: { before: string; after: string }
			}[] = []
			for (const attempt of attempts) {
				if (placed || ambiguousBare || framedTwice || sameSideTwice || sidesDiffer) {
					break
				}
				// An empty needle is not a search: every offset answers it, so the scan would land on
				// the last line edge in the buffer for a region that has no previewed text and no
				// surviving neighbour - a place a search ran out to, not one the buffer names.
				if (attempt.needle === "") {
					continue
				}
				let from = prevEnd
				for (;;) {
					const found = current.indexOf(attempt.needle, from)
					// Past the end, indexOf clamps the search index back to the end: a match
					// at a lower position than the search started from is that clamp, not a
					// place to try again.
					if (found === -1 || found < from) {
						break
					}
					const start = found + attempt.lead
					const end = start + attempt.width
					// Changed runs are whole lines: a region starts just after a newline and ends on the
					// newline its last line carries. The exception is the tail of a record: a previewed run
					// that ended the recorded text carried no separator of its own, and once the user
					// appends a line the separator the buffer shows after that run is the user's. The
					// region then ends just before that separator - still a line edge - and putting the
					// original text back leaves the newline the user typed exactly where the user typed it.
					if (!this.previewRegionOnLineEdges(current, start, end)) {
						from = found + 1
						continue
					}
					if (attempt.side !== "bare") {
						// A framed match is only the answer when it is the only framed copy: the buffer
						// can hold the whole neighbourhood twice, and then which copy the preview wrote is
						// not a fact the buffer holds.
						if (
							attempt.side === "framed" &&
							this.secondEligibleCopy(current, attempt.needle, attempt.lead, attempt.width, found + 1)
						) {
							framedTwice = true
							regionScans.push({ needle: attempt.needle, lead: attempt.lead, width: attempt.width })
							break
						}
						// A one-sided match is only the answer while the neighbour on the far side does not
						// name a different copy of the previewed text. The right-side search runs first, so
						// without this the earlier copy wins over a place the left neighbour names. A framed
						// match needs no such agreement - both neighbours are already inside its needle.
						const otherSide =
							attempt.side === "right" || attempt.side === "left"
								? this.otherSidePlace(current, attempt.side, before, added, after, prevEnd)
								: undefined
						if (otherSide !== undefined && otherSide !== start) {
							sidesDiffer = true
							regionScans.push({ needle: attempt.needle, lead: attempt.lead, width: attempt.width })
							regionScans.push({
								needle: attempt.side === "right" ? before + added : added + after,
								lead: attempt.side === "right" ? before.length : 0,
								width: added.length,
							})
							break
						}
						// A second copy of the previewed text framed by the same side is the same refusal
						// the fully framed text already gets: which copy the preview wrote is not a fact this
						// buffer holds, so the region gets no edit and the report says the copy is doubled.
						// The far side answering the very same offset is no second copy - that answer is this
						// match, and the scan below starts after it, so it is not counted again.
						if (
							(attempt.side === "right" || attempt.side === "left") &&
							this.secondEligibleCopy(current, attempt.needle, attempt.lead, attempt.width, found + 1)
						) {
							sameSideTwice = true
							regionScans.push({ needle: attempt.needle, lead: attempt.lead, width: attempt.width })
							break
						}
						regions.push({ start, end, text: removed })
						regionEnd = end
						placed = true
						break
					}
					// A bare copy is the preview s own line only where the surviving neighbours
					// frame it; a second framed copy says the buffer cannot say which copy
					// the preview wrote.
					if (!this.previewLandedHere(current, start, end, before, after)) {
						from = found + 1
						continue
					}
					if (bareOnly) {
						ambiguousBare = true
						// A bare copy is eligible only where the surviving neighbours agree with it, so
						// this is the one needle whose copies have to be checked against them.
						regionScans.push({
							needle: attempt.needle,
							lead: attempt.lead,
							width: attempt.width,
							landing: { before, after },
						})
						break
					}
					bareOnly = { start, end }
					from = found + 1
				}
			}
			if (!placed) {
				let at: { start: number; end: number } | undefined
				// A skip is only honest if it says why: no neighbour line survived at all, or
				// surviving neighbours disagree about the place.
				let reason: "ambiguous" | "absent" | "conflicting" = sidesDiffer ? "conflicting" : "ambiguous"
				if (ambiguousBare || framedTwice || sameSideTwice || sidesDiffer) {
					// Two eligible copies of the previewed text - framed twice, or framed twice over by
					// one surviving neighbour - and no fact in the buffer picks between them: this region
					// gets no edit at all.
					at = undefined
				} else if (bareOnly) {
					// Exactly one does: that is the place the preview mapped to.
					at = bareOnly
				} else {
					// Nothing the preview wrote survives as text, so the region has no width in
					// the buffer now. Its place is then either a fact about the neighbours - one
					// surviving neighbour line, occurring exactly once - or it is not known. The
					// answer used to be the next line edge after the last accepted region, which
					// lands on the mapped place only by luck; unknown means the buffer keeps the
					// bytes the user saved and the rollback says which region it refused to guess
					// about.
					const offset = this.missingRegionOffset(current, before, after, prevEnd)
					at = offset === undefined ? undefined : { start: offset, end: offset }
					// Which refusal this is has to be read off the buffer, not off the record: a neighbour
					// the record names and the buffer does not hold leaves the region with no surviving
					// line framing it, the same state as one where the record named none. The other way
					// a refusal lands is a neighbour line the buffer holds twice - there a surviving line
					// does frame the region, and the buffer itself is what tells the two apart.
					reason = this.rollbackAnchorsSurvive(current, before, after) ? "ambiguous" : "absent"
				}
				if (at === undefined) {
					// Which class the refusal belongs to is read off the buffer, not off which search
					// failed: when nothing the record names survives in the buffer, no line frames the
					// region twice - nothing frames it, whatever the previewed text did on its own.
					// The refusal still moves the boundary: the buffer holds this region at every one
					// of these places and names none of them, so a later region may only land after the
					// last. Deriving the boundary from the edits list instead would leave it behind the
					// region it just refused, because a refusal is exactly the case with no edit.
					// Every scan in this loop starts from the boundary the region itself was searched
					// from, not from where the scan before it stopped. A copy that begins before that
					// stop and ends past it is invisible to a scan that starts at it, and skipping such
					// a copy leaves the boundary short of the last place the buffer holds this region,
					// which is what lets a later region land on a line the user wrote. The boundary is
					// the furthest of the scan results, so a region framed once still rolls back.
					for (const scan of regionScans) {
						const past = this.lastEligibleCopyEnd(
							current,
							scan.needle,
							scan.lead,
							scan.width,
							prevEnd,
							scan.landing,
						)
						if (past !== undefined && past > regionEnd) {
							regionEnd = past
						}
					}
					this.reportRollbackConflict(
						removed,
						this.rollbackAnchorsSurvive(current, before, after) ? reason : "absent",
					)
				} else {
					regions.push({ start: at.start, end: at.end, text: removed })
					regionEnd = at.end
				}
			}
			// The boundary the next run searches from, written by this run's scan whichever
			// way the run ended: an accepted place, the place the neighbours name, or past the
			// last eligible place of a region the buffer refused to place.
			prevEnd = regionEnd
			lastUnchanged = ""
		}
		return regions
	}

	/**
	 * True when the text around this candidate is the text the preview's own neighbours
	 * carried. A candidate that fails this is a copy of the previewed line the preview
	 * never wrote, and rewriting it would discard a line the user already had.
	 */
	private previewLandedHere(current: string, start: number, end: number, before: string, after: string): boolean {
		const leftOk = before === "" || current.slice(0, start).endsWith(before)
		const rightOk = after === "" || current.startsWith(after, end)
		return leftOk && rightOk
	}

	/**
	 * True when a candidate region starts just after a newline and ends on one too - the test
	 * every accepted match has to pass, shared so the searches added below ask the same
	 * question the scan itself asks.
	 *
	 * A buffer that separates its lines with CRLF ends the line after a previewed EOF line
	 * with a pair the record never mentions, because the recorded run carried no separator of
	 * its own. The region ends where that pair begins and consumes neither byte, so the pair
	 * keeps the place the user gave it. A carriage return that begins no pair stays inside a
	 * line and is not an edge.
	 */
	private previewRegionOnLineEdges(current: string, start: number, end: number): boolean {
		return (
			(start === 0 || current.charAt(start - 1) === "\n") &&
			(end === current.length ||
				current.charAt(end - 1) === "\n" ||
				current.charAt(end) === "\n" ||
				(current.charAt(end) === "\r" && current.charAt(end + 1) === "\n"))
		)
	}

	/**
	 * True when the needle the search just accepted sits on line edges again after that copy.
	 * The scan asks this about a fully framed match and about a match one surviving neighbour
	 * framed on its own: either way, two eligible copies and nothing in the buffer picks
	 * between them, so the region gets no edit at all.
	 */
	private secondEligibleCopy(current: string, needle: string, lead: number, width: number, from: number): boolean {
		let searchFrom = from
		for (;;) {
			const found = current.indexOf(needle, searchFrom)
			// Past the end, indexOf clamps the search index back to the end: a match at a
			// lower position than the search started from is that clamp, not a second copy.
			if (found === -1 || found < searchFrom) {
				return false
			}
			const start = found + lead
			if (this.previewRegionOnLineEdges(current, start, start + width)) {
				return true
			}
			searchFrom = found + 1
		}
	}

	/**
	 * The end of the last copy of a needle that sits on line edges at or after from,
	 * or nothing when the buffer holds no such copy. secondEligibleCopy answers whether
	 * a second place exists and stops at the first one it finds; this runs to the end,
	 * because a refused region has to leave the search boundary past every place it
	 * could have landed on and the last of them is the only answer that does that. The
	 * framed and one-sided needles already carry the neighbour that framed them, so a
	 * copy of one counts on line edges alone; a bare needle carries no neighbour at
	 * all, so its copies count only where the surviving neighbours agree with them.
	 */
	private lastEligibleCopyEnd(
		current: string,
		needle: string,
		lead: number,
		width: number,
		from: number,
		landing?: { before: string; after: string },
	): number | undefined {
		let last: number | undefined
		let searchFrom = from
		for (;;) {
			const found = current.indexOf(needle, searchFrom)
			// Past the end, indexOf clamps the search index back to the end: a match at a
			// lower position than the search started from is that clamp, not a copy.
			if (found === -1 || found < searchFrom) {
				return last
			}
			const start = found + lead
			const end = start + width
			const eligible =
				this.previewRegionOnLineEdges(current, start, end) &&
				(landing === undefined || this.previewLandedHere(current, start, end, landing.before, landing.after))
			if (eligible) {
				last = end
			}
			searchFrom = found + 1
		}
	}

	/**
	 * The place the surviving neighbour on the other side of the region frames, when it frames
	 * one at all. A one-sided match earns an edit only while this answer either does not exist
	 * or names the very same region.
	 */
	private otherSidePlace(
		current: string,
		side: "right" | "left",
		before: string,
		added: string,
		after: string,
		from: number,
	): number | undefined {
		const otherAnchor = side === "right" ? before : after
		if (otherAnchor === "") {
			return undefined
		}
		const needle = side === "right" ? before + added : added + after
		const lead = side === "right" ? before.length : 0
		let searchFrom = from
		for (;;) {
			const found = current.indexOf(needle, searchFrom)
			if (found === -1 || found < searchFrom) {
				return undefined
			}
			const start = found + lead
			if (this.previewRegionOnLineEdges(current, start, start + added.length)) {
				return start
			}
			searchFrom = found + 1
		}
	}

	/**
	 * The one place the surviving neighbours name for a region the buffer no longer
	 * carries: just after the neighbour line that came before it, or, when that line is
	 * gone, just before the neighbour line that came after it. A neighbour the buffer
	 * holds twice names no single place, and neither does the absence of both.
	 */
	private missingRegionOffset(current: string, before: string, after: string, from: number): number | undefined {
		if (before !== "") {
			const at = current.indexOf(before)
			if (at === -1 || current.indexOf(before, at + 1) !== -1) {
				return undefined
			}
			const end = at + before.length
			// The neighbour has to have survived as one of the user's own lines, so the test is on
			// where the occurrence starts: the tail of a longer line is not a line to anchor to.
			// Its end is then a line start on its own, because the record stores the neighbour
			// together with its line ending.
			return end >= from && (at === 0 || current.charAt(at - 1) === "\n") ? end : undefined
		}
		if (after !== "") {
			const at = current.indexOf(after)
			if (at === -1 || current.indexOf(after, at + 1) !== -1) {
				return undefined
			}
			return at >= from && (at === 0 || current.charAt(at - 1) === "\n") ? at : undefined
		}
		return undefined
	}

	/**
	 * The answer that replaces a guessed rollback: the buffer keeps the bytes it was saved
	 * with, and the log names the region the rollback refused to place.
	 */
	/**
	 * True when a neighbour line the preview record names is still in the buffer. Only
	 * then can a refusal honestly be called a region the surviving lines frame twice;
	 * when neither neighbour survives the save, no line frames it at all.
	 */
	private rollbackAnchorsSurvive(current: string, before: string, after: string): boolean {
		return this.survivesAsLine(current, before) || this.survivesAsLine(current, after)
	}

	/**
	 * True when the text occurs in the buffer as one of the lines the user saved: an occurrence that
	 * starts on a line edge and ends on one. A neighbour that only fits inside a longer line is not a
	 * line anything survived as, and a refusal that names one has to say which line it read. Both
	 * edges are the shared test the scan itself asks (previewRegionOnLineEdges), applied here to the
	 * neighbour rather than to a region: the accept half of this rule and the accept half of the
	 * region search have to be one rule, or a save whose lines end in pairs answers one and not the
	 * other. A carriage return that begins no pair stays inside a line here exactly as it does
	 * there, and an anchor that carries its own line ending still ends the line it starts on.
	 */
	private survivesAsLine(current: string, anchor: string): boolean {
		if (anchor === "") {
			return false
		}
		let searchFrom = 0
		for (;;) {
			const found = current.indexOf(anchor, searchFrom)
			// Past the end indexOf clamps the search index back to the end: a lower position
			// than the search started from is that clamp, not another occurrence.
			if (found === -1 || found < searchFrom) {
				return false
			}
			// `tail` at the start of `tailspin` begins on a line edge and is still not a line that
			// survived: the end edge is what tells the two apart, and on a save whose lines end in pairs
			// the end of a line is the pair, not the single byte this test used to read.
			if (this.previewRegionOnLineEdges(current, found, found + anchor.length)) {
				return true
			}
			searchFrom = found + 1
		}
	}

	private reportRollbackConflict(removed: string, reason: "ambiguous" | "absent" | "conflicting"): void {
		const detail =
			removed === "" ? "a previewed addition" : "the original text " + JSON.stringify(removed.slice(0, 40))
		const why =
			reason === "ambiguous"
				? "surviving lines frame it twice"
				: reason === "absent"
					? "no surviving line frames it"
					: "its two sides name different lines"
		console.warn(
			`previewUndoRegions: rollback conflict (${reason}) - ${detail} (${why}) could not be` +
				` placed; the buffer was left exactly as saved.`,
		)
	}

	/** Return text rewritten to the line endings the sample string uses. */
	private matchLineEndings(text: string, sample: string): string {
		const eol = sample.includes("\r\n") ? "\r\n" : "\n"
		return text.replace(/\r\n/g, "\n").replace(/\n/g, eol)
	}

	private stripAllBOMs(input: string): string {
		let result = input
		let previous

		do {
			previous = result
			result = stripBom(result)
		} while (result !== previous)

		return result
	}

	async reset(): Promise<void> {
		// A reset closes the session whoever calls it through, so the finalization is claimed
		// here as well: a teardown waiter that arrives afterwards must not run a second one.
		this.sessionFinalizationClaimed = true

		// Withdraw a preview observation that no save path restored. Every caller
		// reaches reset() - tool catch blocks call it, and revertChanges arrives
		// through finalizeSession - so this single hook covers the exits that never
		// touch saveChanges' restore. The entry is dropped only while it still
		// holds the exact entry object it wrote: any later observe() - a successful
		// publish, a model read (even a partial one at the same token and flag) -
		// replaces the entry with a fresh object, so earned observations survive.
		const previewRecorded = this.previewRecordedObservation
		this.previewRecordedObservation = undefined
		if (previewRecorded) {
			const previewTask = this.taskRef.deref()
			// Ownership by object identity: the stored object still being the one
			// this preview wrote means no read has claimed the entry since.
			if (previewTask && previewTask.observationRegistry.get(previewRecorded.path) === previewRecorded.entry) {
				previewTask.observationRegistry.forget(previewRecorded.path)
			}
		}
		// Dispose touch listeners and cancel any pending deferred scroll BEFORE any
		// async editor manipulation. closeAllDiffViews() awaits tab-close operations,
		// so leaving listeners/timers live across that await could let a stale handler
		// act on an editor mid-teardown. This mirrors the ordering used in
		// saveChanges()/revertChanges().
		this.disposeActiveEditorListener()
		this.cancelDeferredScroll()

		// A reset belongs to one task. Closing every clean diff tab would close another
		// task's view while that task's provider still holds its activation listener and
		// deferred scroll timer against a tab that is gone, so the cleanup stays inside
		// this provider's view whenever it knows which file it was editing.
		if (this.relPath) {
			await this.closeOwnDiffView(path.resolve(this.cwd, this.relPath))
		} else {
			await this.closeAllDiffViews()
		}
		this.editType = undefined
		this.isEditing = false
		this.originalContent = undefined
		this.createdDirs = []
		this.documentWasOpen = false
		this.documentWasPinned = false
		this.activeDiffEditor = undefined
		this.fadedOverlayController = undefined
		this.activeLineController = undefined
		this.streamedLines = []
		this.preDiagnostics = []
		this.preEditScrollLine = undefined
		this.diffScrollLine = undefined
		this.targetFileScrollLine = undefined
		this.lastScrolledSource = undefined
		this.userTouchedDocument = false
		this.userTouchedDiffEditor = false
		this.snapshotPreviewTabs = []
		this.placeholderVersion = undefined
		this.preOpenObservation = undefined
		this.committedPublish = undefined
		this.previewAppliedContent = undefined
	}

	/**
	 * Directly save content to a file without showing diff view
	 * Used when preventFocusDisruption experiment is enabled
	 *
	 * @param relPath - Relative path to the file
	 * @param content - Content to write to the file
	 * @param openFile - Whether to show the file in editor (false = open in memory only for diagnostics)
	 * @param writeKind - Guarded-write kind that selects the S4a guard for this publish.
	 *   Defaults to "create" because this method always publishes a complete file
	 *   content: an unobserved target may only be created when absent, and an
	 *   observed target must still carry the current observation token.
	 * @returns Result of the save operation including any new problems detected
	 */
	async saveDirectly(
		relPath: string,
		content: string,
		openFile: boolean = true,
		diagnosticsEnabled: boolean = true,
		writeDelayMs: number = DEFAULT_WRITE_DELAY_MS,
		writeKind: GuardedWriteKind = "create",
		// Completeness the caller earned elsewhere; a move carries the source's
		// view through the publish instead of claiming completeness for lines it never read.
		completeOverride?: boolean,
		// Approved by the user for a target outside every workspace root (see saveChanges).
		approvedOutsideWorkspace?: boolean,
		// The canonical identity of the approved target, captured by the tool BEFORE it
		// asked for approval. Threaded to guardedWrite, which refuses a publish whose name
		// no longer resolves to it.
		approvedCanonicalTarget?: string,
	): Promise<{
		newProblemsMessage: string | undefined
		userEdits: string | undefined
		finalContent: string | undefined
	}> {
		const absolutePath = path.resolve(this.cwd, relPath)

		// Get diagnostics before editing the file
		this.preDiagnostics = vscode.languages.getDiagnostics()

		// Publish through the S4 guarded-write API (epic #1375): an unobserved
		// write to an existing file and a stale observed version are rejected
		// with a re-read-then-retry remediation instead of overwriting the file.
		// Concurrent in-process writes to the same path are already ordered by
		// the guard's per-path FIFO chain, so no additional locking is added here.
		const task = this.taskRef.deref()
		if (!task) {
			// Fail closed: without the owning task the observation registry is
			// unreachable and the write cannot be guarded.
			throw new Error("Cannot guard the write: the owning task is no longer available")
		}
		// No pre-guard mkdir: safeWriteText creates missing parent directories at publish
		// time, so a rejected guard leaves NO directories behind - including outside the
		// workspace, where a rejected write must not leave a trace.
		// A rename that committed while its parent-directory fsync failed leaves this save's bytes at
		// the target path: safeWriteText raises PostCommitDurabilityError after the commit, and the
		// class documents that the commit stands whether or not the post-commit stat could name the
		// version (safeWriteText.ts:120-126). Letting that error fly straight out of here would skip
		// both the state below and the buffer reconciliation after it, which is the pair that keeps a
		// dirty buffer from republishing stale text over bytes that are already on disk, and keeps a
		// later cancellation out of the rollback branch (revertChanges reads it at :1102 and reports
		// the conflict at :1269). Record it, reconcile, then rethrow at the end of this method.
		let committedButNotDurable: PostCommitDurabilityError | undefined
		try {
			await guardedWrite(task, relPath, content, writeKind, completeOverride, {
				approvedOutsideWorkspace: approvedOutsideWorkspace === true,
				approvedCanonicalTarget,
				additionalRoots: this.additionalWorkspaceRoots(),
			})
		} catch (error) {
			if (error instanceof PostCommitDurabilityError) {
				committedButNotDurable = error
			} else {
				throw error
			}
		}
		// The publish committed (durable or not): a later revertChanges on this session reports the
		// committed-write conflict instead of rolling the content back.
		this.committedPublish = { path: absolutePath, content }

		// The guarded publish wrote the bytes to disk directly. If the target
		// document is already open, its buffer still holds the pre-publish text:
		// a dirty buffer would republish those stale bytes over what the guard
		// committed through VS Code's unguarded save path, and a clean one only
		// catches up when the file watcher fires. Reconcile it before returning -
		// reverting reloads the published bytes and clears the dirty flag - so no
		// open buffer is left whose text differs from the publish. Reverting a
		// document that already matches the disk is a no-op.
		const openTarget = await this.findReconciliationDocument(absolutePath)
		if (openTarget !== undefined) {
			// A dirty buffer holds edits the user has not saved. The guarded publish wrote the
			// accepted content to disk, so reverting would discard those edits. Only a clean
			// buffer (or one whose text already equals the published content) may be reloaded;
			// a buffer with different unsaved edits is retained and the conflict is reported.
			if (openTarget.isDirty && openTarget.getText() !== content) {
				// The publish already committed: report the committed-write buffer conflict.
				// A generic error would tell the model to retry a non-idempotent edit
				// (SearchReplaceTool/EditTool would re-read and duplicate the change). When the durability
				// step failed too, the conflict names both and carries the durability error as its cause:
				// the buffer is the caller's next step, and the durability fact is not dropped on the way.
				throw bufferConflictAfterPublish(
					absolutePath,
					"saveDirectly: the buffer held unsaved edits that differ from the content the guard published.",
					committedButNotDurable,
				)
			}
			const reconciled = await this.revertDocument(openTarget).catch(() => false)
			if (!reconciled) {
				// The revert failed or the buffer stayed dirty: its stale bytes could
				// still be republished by VS Code's ordinary save path over what the
				// guard committed. Close the tab and reopen the document from disk so
				// no dirty buffer survives; if the reopened buffer is still dirty,
				// fail the operation rather than reporting success over it - the
				// diagnostics/open path must not run while the target is dirty.
				try {
					await this.closeFileTab(absolutePath)
				} catch {
					// best-effort close: the reopened-document check below decides
				}
				await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath))
				const reopened = await this.findReconciliationDocument(absolutePath)
				if (reopened?.isDirty) {
					// Same error the branch above uses: the publish committed, so what the caller must not
					// do is re-apply the edit. The stale-bytes hazard is named in the detail line, and the
					// no-retry guidance comes from the shared error. A durability failure that came with the
					// publish is carried along in the same report and as its cause.
					throw bufferConflictAfterPublish(
						absolutePath,
						`saveDirectly: the open document at ${absolutePath} is still dirty after the guarded publish -- ` +
							"reverting and reopening it did not reconcile the buffer, so its stale bytes could overwrite " +
							"the published content on the next save.",
						committedButNotDurable,
					)
				}
			}
		}

		// The buffer is reconciled, closed, or absent: nothing in this session can now put stale
		// text over what committed, so the durability failure goes back to the caller unchanged.
		// Its own guidance says do not re-issue the write, which is right - the content landed - and
		// swallowing it here would report a publish whose directory entry never reached storage as a
		// clean save.
		if (committedButNotDurable !== undefined) {
			throw committedButNotDurable
		}
		// Open the document to ensure diagnostics are loaded
		// When openFile is false (PREVENT_FOCUS_DISRUPTION enabled), we only open in memory
		if (openFile) {
			// Show the document in the editor
			await vscode.window.showTextDocument(vscode.Uri.file(absolutePath), {
				preview: false,
				preserveFocus: true,
			})
		} else {
			// Just open the document in memory to trigger diagnostics without showing it.
			// Do not save here: the guarded publish already committed the accepted content,
			// and saving a dirty buffer would republish its stale bytes through VS Code's
			// unguarded save path, over what the guard wrote.
			await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath))

			// Force a small delay to ensure diagnostics are triggered
			await new Promise((resolve) => setTimeout(resolve, 100))
		}

		let newProblemsMessage = ""

		if (diagnosticsEnabled) {
			// Add configurable delay to allow linters time to process
			const safeDelayMs = Math.max(0, writeDelayMs)

			try {
				await delay(safeDelayMs)
			} catch (error) {
				console.warn(`Failed to apply write delay: ${error}`)
			}

			const postDiagnostics = vscode.languages.getDiagnostics()

			// Get diagnostic settings from state
			const task = this.taskRef.deref()
			const state = await task?.providerRef.deref()?.getState()
			const includeDiagnosticMessages = state?.includeDiagnosticMessages ?? true
			const maxDiagnosticMessages = state?.maxDiagnosticMessages ?? 50

			const newProblems = await diagnosticsToProblemsString(
				getNewDiagnostics(this.preDiagnostics, postDiagnostics),
				[vscode.DiagnosticSeverity.Error],
				this.cwd,
				includeDiagnosticMessages,
				maxDiagnosticMessages,
			)

			newProblemsMessage =
				newProblems.length > 0 ? `\n\nNew problems detected after saving the file:\n${newProblems}` : ""
		}

		// Store the results for formatFileWriteResponse
		this.newProblemsMessage = newProblemsMessage
		this.userEdits = undefined
		this.relPath = relPath
		this.newContent = content

		return {
			newProblemsMessage,
			userEdits: undefined,
			finalContent: content,
		}
	}
}
