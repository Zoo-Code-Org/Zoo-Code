import * as vscode from "vscode"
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

import { DecorationController } from "./DecorationController"

/** Narrow ENOENT test so a rollback can tolerate a file or dir that never landed. */
function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
}

function isEnotempty(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOTEMPTY"
}

/**
 * The approved document save reported failure: the content the user accepted never reached disk.
 * Typed so the caller's failure handling can tell a failed write from an unrelated teardown error,
 * and so a discarded boolean can never let the success bookkeeping run on a write that did not land.
 */
export class DocumentSaveFailedError extends Error {
	constructor(absolutePath: string) {
		super(
			`Failed to save ${absolutePath}: the document save reported failure; the approved content is not on disk.`,
		)
		this.name = "DocumentSaveFailedError"
	}
}

export const DIFF_VIEW_URI_SCHEME = "cline-diff"
export const DIFF_VIEW_LABEL_CHANGES = "Original ↔ Zoo's Changes"

/**
 * What one save computed for its own edit: the patch the user typed into the diff view and the
 * problems that showed up after that save. saveChanges() also parks this pair on the provider, and
 * a retry or a second write on the same provider can park its own pair before the first save's
 * report is serialized, so the report is built from the pair that travelled with the call.
 */
export interface WriteSaveResults {
	newProblemsMessage: string | undefined
	userEdits: string | undefined
	relPath?: string
}

// TODO: https://github.com/cline/cline/pull/3354
export class DiffViewProvider {
	// Properties to store the results of saveChanges
	newProblemsMessage?: string
	userEdits?: string
	editType?: "create" | "modify"
	isEditing = false
	// Set once saveChanges() or saveDirectly() has passed its commit point. revertChanges() must
	// then stand down: the write is durable, and an abort-driven teardown must not restore the old
	// content over it (or unlink a newly created file).
	private writeCommitted = false
	// Monotonic token incremented whenever open() or reset() changes the active transaction, so a
	// stale save whose write finishes after a later reset()/open() cannot set writeCommitted for
	// the newer transaction.
	private transactionGeneration = 0
	originalContent: string | undefined
	private createdDirs: string[] = []
	// Directories a caller (WriteToFileTool.execute) created before this transaction.
	// open() folds them into createdDirs so revertChanges() removes them too: without
	// them the caller's preflight mkdir left parent directories on disk after a rollback.
	private adoptedCreatedDirs: string[] = []
	private documentWasOpen = false
	// Tracks whether the target file's tab was pinned before the diff session.
	// Closing the tab to open the diff drops VS Code's pin state, so we restore
	// it when re-showing the edited file afterward.
	private documentWasPinned = false
	private relPath?: string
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

	constructor(
		private cwd: string,
		task: Task,
	) {
		this.taskRef = new WeakRef(task)
	}

	/**
	 * Record directories a caller created before this diff transaction so the rollback
	 * removes them too. revertChanges() only deletes what createdDirs holds, and a
	 * pre-created directory makes the provider's own mkdir return nothing.
	 */
	adoptCreatedDirs(createdDirs: string[]): void {
		this.adoptedCreatedDirs.push(...createdDirs)
	}

	async open(relPath: string): Promise<void> {
		this.relPath = relPath
		const fileExists = this.editType === "modify"
		const absolutePath = path.resolve(this.cwd, relPath)
		this.isEditing = true
		this.writeCommitted = false
		const generation = ++this.transactionGeneration
		const isStale = () => this.transactionGeneration !== generation || !this.isEditing
		const anotherTransactionOwnsPath = () =>
			this.isEditing &&
			this.relPath !== undefined &&
			arePathsEqual(path.resolve(this.cwd, this.relPath), absolutePath)
		const transferCreatedDirs = (dirs: string[]) => {
			if (dirs.length === 0) return
			const missingCreated = dirs.filter((d) => !this.createdDirs.includes(d))
			if (missingCreated.length > 0) {
				this.createdDirs = [...missingCreated, ...this.createdDirs]
			}
			const missingAdopted = dirs.filter((d) => !this.adoptedCreatedDirs.includes(d))
			if (missingAdopted.length > 0) {
				this.adoptedCreatedDirs = [...missingAdopted, ...this.adoptedCreatedDirs]
			}
		}
		const cleanupOrTransferDirs = async (dirs: string[]) => {
			if (anotherTransactionOwnsPath()) {
				transferCreatedDirs(dirs)
				return
			}
			const remaining = [...dirs]
			for (let i = dirs.length - 1; i >= 0; i--) {
				if (anotherTransactionOwnsPath()) {
					transferCreatedDirs(remaining)
					return
				}
				try {
					await fs.rmdir(dirs[i])
					remaining.splice(i, 1)
				} catch (err) {
					if (isEnoent(err)) {
						remaining.splice(i, 1)
					}
				}
			}
			if (remaining.length > 0 && anotherTransactionOwnsPath()) {
				transferCreatedDirs(remaining)
			}
		}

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
			this.originalContent = await fs.readFile(absolutePath, "utf-8")
		} else {
			this.originalContent = ""
		}

		// For new files, create any necessary directories and keep track of new
		// directories to delete if the user denies the operation. Keep them local
		// until the stale checks pass so a cancelled open cannot overwrite a newer
		// transaction's createdDirs.
		let localCreatedDirs: string[]
		try {
			localCreatedDirs = await createDirectoriesForFile(absolutePath)
		} catch (err) {
			if (!isEnoent(err) || isStale()) {
				throw err
			}
			localCreatedDirs = await createDirectoriesForFile(absolutePath)
		}
		if (isStale()) {
			await cleanupOrTransferDirs(localCreatedDirs)
			return
		}

		// Make sure the file exists before we open it.
		if (!fileExists) {
			try {
				await fs.writeFile(absolutePath, "")
			} catch (err) {
				if (isStale()) {
					await cleanupOrTransferDirs(localCreatedDirs)
					throw err
				}
				if (!isEnoent(err)) {
					this.createdDirs = [...this.adoptedCreatedDirs, ...localCreatedDirs]
					throw err
				}
				// A stale rmdir may have removed parent directories after creation; recreate and retry once.
				const recreatedDirs = await createDirectoriesForFile(absolutePath)
				for (const dir of recreatedDirs) {
					if (!localCreatedDirs.includes(dir)) {
						localCreatedDirs.push(dir)
					}
				}
				if (isStale()) {
					await cleanupOrTransferDirs(localCreatedDirs)
					return
				}
				try {
					await fs.writeFile(absolutePath, "")
				} catch (retryErr) {
					if (isStale()) {
						await cleanupOrTransferDirs(localCreatedDirs)
					} else {
						this.createdDirs = [...this.adoptedCreatedDirs, ...localCreatedDirs]
					}
					throw retryErr
				}
			}
			if (isStale()) {
				if (anotherTransactionOwnsPath()) {
					transferCreatedDirs(localCreatedDirs)
					return
				}
				try {
					const size = (await fs.stat(absolutePath)).size
					if (anotherTransactionOwnsPath()) {
						transferCreatedDirs(localCreatedDirs)
						return
					}
					if (size === 0) {
						await fs.unlink(absolutePath).catch(() => {})
					}
				} catch {
					if (anotherTransactionOwnsPath()) {
						transferCreatedDirs(localCreatedDirs)
						return
					}
				}
				await cleanupOrTransferDirs(localCreatedDirs)
				return
			}
		}

		this.createdDirs = [...this.adoptedCreatedDirs, ...localCreatedDirs]

		// If the file was already open, close it (must happen after showing the
		// diff view since if it's the only tab the column will close).
		this.documentWasOpen = false
		this.documentWasPinned = false

		// Close the tab if it's open (it's already saved above).
		const tabs = vscode.window.tabGroups.all
			.map((tg) => tg.tabs)
			.flat()
			.filter((tab) => {
				// A new-file diff session's tab is a TabInputTextDiff, not a plain TabInputText:
				// matching only the latter left the dirty diff document open when the user had no
				// plain tab for the file, one save away from persisting the unapproved content.
				const input = tab.input
				if (input instanceof vscode.TabInputText) {
					return input.uri.scheme === "file" && arePathsEqual(input.uri.fsPath, absolutePath)
				}
				if (input instanceof vscode.TabInputTextDiff) {
					return input.modified.scheme === "file" && arePathsEqual(input.modified.fsPath, absolutePath)
				}
				return false
			})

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
			// Only a plain text tab means the file was open for the user: a TabInputTextDiff
			// match is the previous diff session's own tab, and treating it as "was open"
			// would make keepOrCloseEditedFile() open (and leave) a plain tab afterward.
			if (tab.input instanceof vscode.TabInputText) {
				this.documentWasOpen = true
			}
		}

		// Snapshot unrelated preview tabs so we can restore them if opening the
		// diff evicts them (VS Code reuses the group's single preview slot).
		this.snapshotPreviewTabs = this.captureUnrelatedPreviewTabs(absolutePath)

		const diffEditor = await this.openDiffEditor()
		if (isStale()) {
			if (!anotherTransactionOwnsPath()) {
				const staleDiffTabs = vscode.window.tabGroups.all
					.flatMap((tg) => tg.tabs)
					.filter(
						(tab) =>
							tab.input instanceof vscode.TabInputTextDiff &&
							tab.input.modified.scheme === "file" &&
							arePathsEqual(tab.input.modified.fsPath, absolutePath),
					)
				for (const tab of staleDiffTabs) {
					try {
						await vscode.window.tabGroups.close(tab)
					} catch (err) {
						console.error(`Failed to close stale diff tab ${tab.label}`, err)
					}
				}
			}
			return
		}
		this.activeDiffEditor = diffEditor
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
			const finalEdit = new vscode.WorkspaceEdit()

			finalEdit.replace(
				document.uri,
				new vscode.Range(0, 0, document.lineCount, 0),
				this.stripAllBOMs(accumulatedContent),
			)

			await vscode.workspace.applyEdit(finalEdit)

			// Clear all decorations at the end (after applying final edit).
			this.fadedOverlayController.clear()
			this.activeLineController.clear()
		}
	}

	async saveChanges(
		diagnosticsEnabled: boolean = true,
		writeDelayMs: number = DEFAULT_WRITE_DELAY_MS,
		onCommit?: () => void,
	): Promise<{
		newProblemsMessage: string | undefined
		userEdits: string | undefined
		finalContent: string | undefined
		relPath?: string
	}> {
		if (!this.relPath || !this.newContent || !this.activeDiffEditor) {
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined, relPath: undefined }
		}

		const transactionGeneration = this.transactionGeneration
		const absolutePath = path.resolve(this.cwd, this.relPath)
		const updatedDocument = this.activeDiffEditor.document
		const editedContent = updatedDocument.getText()
		// Capture the fields the continuation below reads, as editedContent is already captured. saveChanges
		// awaits provider state twice, the tab closes, and the diagnostics window before it
		// normalizes EOLs and builds the user-edits patch, and reset() can land inside any of
		// those awaits: Task.ts resets the provider at the top of every new API attempt, and
		// this tool resets it on its own teardown paths. Reading this.newContent or this.relPath
		// after those awaits threw a TypeError for a write that had already saved and had
		// already passed the commit point, and getNewDiagnostics compared against the empty
		// list reset() installs, so every current problem looked new. Measured: interleaving
		// reset() into the provider-state await throws
		// "Cannot read properties of undefined (reading 'includes')" at the EOL line with
		// document.save() already called once.
		const newContentForEol = this.newContent
		const relPathForPatch = this.relPath
		const preDiagnosticsForCompare = this.preDiagnostics

		if (updatedDocument.isDirty) {
			const saved = await updatedDocument.save()
			// A save that reports false never landed: the buffer is still dirty and the file holds
			// the previous content (or nothing for a new file). Throw before the commit point and
			// before any success bookkeeping, so the caller keeps its rollback and the existing
			// failure handling runs. A save that rejects still propagates as before.
			if (!saved) {
				throw new DocumentSaveFailedError(absolutePath)
			}
		}

		// The write is irreversible from here: a clean document already matches disk, and a saved
		// one has landed. Everything below (closing the diff views, tab bookkeeping, diagnostics)
		// can still reject, and a caller that rolls the tool call back after this point would undo
		// a write the user approved - so it is told, at the commit point rather than on return.
		onCommit?.()
		const ownsTransaction = () => this.transactionGeneration === transactionGeneration
		if (ownsTransaction()) {
			this.writeCommitted = true

			// Stop tracking touches and cancel any pending scroll-to-diff before any
			// programmatic editor activation below.
			this.disposeActiveEditorListener()
			this.cancelDeferredScroll()

			await this.closeAllDiffViews()

			// Read auto-close preferences from state; fall back to defaults that
			// preserve the existing behavior when unset.
			if (ownsTransaction()) {
				const userTouchedDiffEditor = this.userTouchedDiffEditor
				const saveTask = this.taskRef.deref()
				const saveState = await saveTask?.providerRef.deref()?.getState()

				if (ownsTransaction()) {
					await this.keepOrCloseEditedFile(
						absolutePath,
						userTouchedDiffEditor,
						saveState?.autoCloseZooOpenedFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
						saveState?.autoCloseZooOpenedFilesAfterUserEdited ??
							DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
						saveState?.autoCloseZooOpenedNewFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
					)
				}
			}

			// Restore any preview tabs the diff evicted, reconstructing the user's
			// prior not-yet-edited tab state.
			if (ownsTransaction()) {
				await this.restorePreviewTabs(ownsTransaction)
			}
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
				getNewDiagnostics(preDiagnosticsForCompare, postDiagnostics),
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

		// If the edited content has different EOL characters, we don't want to
		// show a diff with all the EOL differences.
		const newContentEOL = newContentForEol.includes("\r\n") ? "\r\n" : "\n"

		// Normalize EOL characters without trimming content
		const normalizedEditedContent = editedContent.replace(/\r\n|\n/g, newContentEOL)

		// Just in case the new content has a mix of varying EOL characters.
		const normalizedNewContent = newContentForEol.replace(/\r\n|\n/g, newContentEOL)

		if (normalizedEditedContent !== normalizedNewContent) {
			// User made changes before approving edit.
			const userEdits = formatResponse.createPrettyPatch(
				relPathForPatch!.toPosix(),
				normalizedNewContent,
				normalizedEditedContent,
			)

			// Store the results as class properties for formatFileWriteResponse to use
			if (ownsTransaction()) {
				this.newProblemsMessage = newProblemsMessage
				this.userEdits = userEdits
			}

			return { newProblemsMessage, userEdits, finalContent: normalizedEditedContent, relPath: relPathForPatch }
		} else {
			// No changes to Roo's edits.
			// Store the results as class properties for formatFileWriteResponse to use
			if (ownsTransaction()) {
				this.newProblemsMessage = newProblemsMessage
				this.userEdits = undefined
			}

			return {
				newProblemsMessage,
				userEdits: undefined,
				finalContent: normalizedEditedContent,
				relPath: relPathForPatch,
			}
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
	async pushToolWriteResult(
		task: Task,
		cwd: string,
		isNewFile: boolean,
		// The results of the save whose call this reports, taken from that save rather than from the
		// copies it parked on the provider: a retry or a second write on the same provider parks its own
		// pair before this call runs, and the parked pair then describes a different edit.
		savedResults?: WriteSaveResults,
	): Promise<string> {
		const relPath = savedResults?.relPath ?? this.relPath
		if (!relPath) {
			throw new Error("No file path available in DiffViewProvider")
		}

		// The pair this report is about. When the caller handed one over, the report is scoped to that
		// save; when it did not, the report falls back to the pair parked on the provider, which is the
		// behaviour the tools that have not threaded a result yet depend on.
		const userEdits = savedResults === undefined ? this.userEdits : savedResults.userEdits
		const newProblemsMessage =
			savedResults === undefined ? this.newProblemsMessage : savedResults.newProblemsMessage

		// Only send user_feedback_diff if userEdits exists
		if (userEdits) {
			// Create say object for UI feedback
			const say: ClineSayTool = {
				tool: isNewFile ? "newFileCreated" : "editedExistingFile",
				path: getReadablePath(cwd, relPath),
				diff: userEdits,
			}

			// Send the user feedback
			await task.say("user_feedback_diff", JSON.stringify(say))
		}

		// Build notices array
		const notices = [
			"You do not need to re-read the file, as you have seen all changes",
			"Proceed with the task using these changes as the new baseline.",
			...(userEdits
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
			path: relPath,
			operation: isNewFile ? "created" : "modified",
			notice: notices.join(" "),
		}

		if (userEdits) {
			result.user_edits = userEdits
		}

		if (newProblemsMessage) {
			result.problems = newProblemsMessage
		}

		return JSON.stringify(result)
	}

	/**
	 * Remove a file this edit created. Tolerates ENOENT: when open() failed before the
	 * placeholder was written (or the write itself failed) there is nothing to delete, and
	 * that must not abort the rollback.
	 */
	private async removeCreatedFile(absolutePath: string): Promise<void> {
		try {
			await fs.unlink(absolutePath)
		} catch (error: unknown) {
			if (!isEnoent(error)) {
				throw error
			}
		}
	}

	/** Same tolerance for a directory this edit created that never made it to disk. */
	private async removeCreatedDir(dirPath: string): Promise<void> {
		try {
			await fs.rmdir(dirPath)
		} catch (error: unknown) {
			if (!isEnoent(error)) {
				throw error
			}
		}
	}

	async revertChanges(): Promise<void> {
		// Both guards are required. relPath survives a completed edit, so without isEditing a later
		// teardown would take the new-file branch for the PREVIOUS edit's target and unlink an
		// existing user file - permanently. isEditing alone is not enough: open() sets it before the
		// first await, and that is exactly the state a failed open() leaves behind, where the
		// placeholder and the created directories still have to be rolled back.
		if (!this.relPath || !this.isEditing || this.writeCommitted) {
			return
		}

		const generation = this.transactionGeneration
		const fileExists = this.editType === "modify"
		const absolutePath = path.resolve(this.cwd, this.relPath)
		const localCreatedDirs = [...this.createdDirs]
		const ownsSamePath = () =>
			this.isEditing &&
			this.relPath !== undefined &&
			arePathsEqual(path.resolve(this.cwd, this.relPath), absolutePath)
		const transferCreatedDirs = (dirs: string[]) => {
			if (dirs.length === 0) {
				return
			}
			const missingCreated = dirs.filter((d) => !this.createdDirs.includes(d))
			if (missingCreated.length > 0) {
				this.createdDirs = [...missingCreated, ...this.createdDirs]
			}
			const missingAdopted = dirs.filter((d) => !this.adoptedCreatedDirs.includes(d))
			if (missingAdopted.length > 0) {
				this.adoptedCreatedDirs = [...missingAdopted, ...this.adoptedCreatedDirs]
			}
		}

		// Stop tracking touches and cancel any pending scroll-to-diff before any
		// programmatic editor activation below.
		this.disposeActiveEditorListener()
		this.cancelDeferredScroll()

		if (!fileExists) {
			// open() creates the parent directories and an empty placeholder file BEFORE it
			// awaits openDiffEditor(). If that await rejects there is no activeDiffEditor, and
			// the previous early return here left the placeholder and the new directories on
			// disk: the next execute() then saw an empty file and treated the requested new file
			// as an existing one, so a denial preserved the debris. The filesystem rollback runs
			// either way; only the document work needs an editor.
			if (this.activeDiffEditor) {
				const updatedDocument = this.activeDiffEditor.document
				if (updatedDocument.isDirty) {
					// The buffer holds the streamed content of a write that was never approved. Saving
					// it here persisted exactly what this rollback is undoing - local history, file
					// watchers, and, if the delete below fails, the content itself. Discard the buffer
					// (force-close the tab) instead; the file goes away a moment later anyway.
					await this.discardFileTab(absolutePath)
					await this.closeAllDiffViews()
				} else {
					await this.closeAllDiffViews()
					// The file was newly created for this edit; close its transiently
					// opened tab before deleting it from disk.
					await this.closeFileTab(absolutePath)
				}
			}

			if (this.activeDiffEditor) {
				await this.removeCreatedFile(absolutePath)
			} else {
				// open() failed before the diff editor existed, so the file is still the empty
				// placeholder this edit created. Another process may have written the path in the
				// meantime; an in-place write keeps the inode, so check the content instead and
				// leave a non-empty file alone.
				let stillEmptyPlaceholder = false
				try {
					stillEmptyPlaceholder = (await fs.stat(absolutePath)).size === 0
				} catch (error: unknown) {
					if (!isEnoent(error)) {
						throw error
					}
				}
				if (this.transactionGeneration !== generation) {
					if (ownsSamePath()) {
						transferCreatedDirs(localCreatedDirs)
						return
					}
					// The newer transaction targets a different path or the provider is idle;
					// finish cleaning up this cancelled target without touching newer state.
					if (stillEmptyPlaceholder) {
						await this.removeCreatedFile(absolutePath)
					}
					const remaining = [...localCreatedDirs]
					const rmdirFailures: Array<{ dir: string; err: unknown }> = []
					for (let i = localCreatedDirs.length - 1; i >= 0; i--) {
						const dir = localCreatedDirs[i]
						if (ownsSamePath()) {
							transferCreatedDirs(remaining)
							return
						}
						try {
							await fs.rmdir(dir)
							remaining.splice(i, 1)
						} catch (err) {
							if (isEnoent(err)) {
								remaining.splice(i, 1)
							} else if (!isEnotempty(err)) {
								rmdirFailures.push({ dir, err })
							}
						}
					}
					if (remaining.length > 0 && ownsSamePath()) {
						transferCreatedDirs(remaining)
						return
					}
					if (rmdirFailures.length > 0) {
						const failedDirs = rmdirFailures.map((f) => f.dir).join(", ")
						throw new Error(`Failed to remove stale directories: ${failedDirs}`, {
							cause: rmdirFailures[0].err,
						})
					}
					return
				}
				if (stillEmptyPlaceholder) {
					await this.removeCreatedFile(absolutePath)
				}
			}

			// Remove only the directories we created, in reverse order.
			if (this.transactionGeneration !== generation) {
				return
			}
			for (let i = this.createdDirs.length - 1; i >= 0; i--) {
				if (this.transactionGeneration !== generation) {
					return
				}
				await this.removeCreatedDir(this.createdDirs[i])
			}
		} else {
			// Only reachable after a successful open(), or while open() is still pending.
			const updatedDocument = this.activeDiffEditor?.document
			if (!updatedDocument) {
				await this.reset()
				return
			}

			// Revert document.
			const edit = new vscode.WorkspaceEdit()

			const fullRange = new vscode.Range(
				updatedDocument.positionAt(0),
				updatedDocument.positionAt(updatedDocument.getText().length),
			)

			edit.replace(updatedDocument.uri, fullRange, this.stripAllBOMs(this.originalContent ?? ""))

			// Apply the edit and save, since contents shouldn't have changed
			// this won't show in local history unless of course the user made
			// changes and saved during the edit. applyEdit() resolves false when the workspace
			// refused the edit and save() resolves false when the editor refused the save: both
			// booleans were dropped, so a rollback whose restore never applied or whose save never
			// landed was reported to the caller as a completed rollback. Capture each result the
			// way the pre-stream restore and the refused close do, keep a rejection as the cause,
			// and throw before any later bookkeeping so nothing proceeds on the assumption that
			// the original content came back and reached disk.
			let applied: boolean
			let applyError: Error | undefined
			try {
				applied = await vscode.workspace.applyEdit(edit)
			} catch (error) {
				applied = false
				applyError = error instanceof Error ? error : new Error(String(error))
			}
			if (!applied) {
				throw new Error(
					`Rollback could not restore the original content for ${absolutePath}; the workspace edit was not applied, so the document may still hold the unapproved content.`,
					{ cause: applyError },
				)
			}

			let saved: boolean
			let saveError: Error | undefined
			try {
				saved = await updatedDocument.save()
			} catch (error) {
				saved = false
				saveError = error instanceof Error ? error : new Error(String(error))
			}
			if (!saved) {
				throw new Error(
					`Rollback could not save the restored document for ${absolutePath}; the original content may not be on disk.`,
					{ cause: saveError },
				)
			}

			await this.closeAllDiffViews()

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

		// Restore any preview tabs the diff evicted, reconstructing the user's
		// prior not-yet-edited tab state.
		if (this.transactionGeneration !== generation) {
			return
		}
		await this.restorePreviewTabs()

		// Edit is done.
		if (this.transactionGeneration !== generation) {
			return
		}
		await this.reset()
	}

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
	private async restorePreviewTabs(ownsTransaction?: () => boolean): Promise<void> {
		const isCurrentTransaction = ownsTransaction ?? (() => true)
		const snapshots = this.snapshotPreviewTabs
		for (const snapshot of snapshots) {
			if (!isCurrentTransaction()) {
				return
			}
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

			if (!isCurrentTransaction()) {
				return
			}

			try {
				const editor = await vscode.window.showTextDocument(snapshot.uri, {
					preview: true,
					preserveFocus: true,
					viewColumn: snapshot.viewColumn,
				})
				if (snapshot.scrollLine !== undefined && isCurrentTransaction()) {
					editor.revealRange(
						new vscode.Range(snapshot.scrollLine, 0, snapshot.scrollLine, 0),
						vscode.TextEditorRevealType.AtTop,
					)
				}
			} catch (err) {
				console.error(`Failed to restore preview tab ${snapshot.uri.fsPath}`, err)
			}
		}
		if (isCurrentTransaction() && this.snapshotPreviewTabs === snapshots) {
			this.snapshotPreviewTabs = []
		}
	}

	// Close the plain (non-diff) editor tab for the target file. Used when the
	// file was opened transiently for the diff and the user never interacted
	// with it, so it should not linger after accept/deny.
	/**
	 * Close the tab for this path WITHOUT saving. Used by the new-file rollback, where the
	 * buffer holds unapproved streamed content that must never reach disk; closeFileTab()
	 * deliberately skips dirty tabs, so a dirty buffer needs the forced close.
	 *
	 * A close that fails or is refused is a rollback failure: the buffer would still hold the
	 * content the user never approved, one save away from disk. Put the pre-stream content back
	 * so nothing saveable survives, and propagate - the caller must not keep deleting around a
	 * buffer it could not discard.
	 */
	private async discardFileTab(absolutePath: string): Promise<void> {
		const tabs = vscode.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter((tab) => {
				const input = tab.input
				if (input instanceof vscode.TabInputText) {
					return input.uri.scheme === "file" && arePathsEqual(input.uri.fsPath, absolutePath)
				}
				// A composite diff tab for the same file counts too. The plain tab can be closed while
				// the diff tab survives - the user closes it, or it was never opened separately -
				// and TabInputTextDiff is not a TabInputText, so a text-only filter left the tab
				// holding the unapproved content open while the rollback unlinked the file under it.
				// closeAllDiffViews() will not take it either: it skips dirty tabs. This is the only
				// place that can restore and close it before the unlink.
				if (input instanceof vscode.TabInputTextDiff) {
					return input.modified.scheme === "file" && arePathsEqual(input.modified.fsPath, absolutePath)
				}
				return false
			})

		for (const tab of tabs) {
			// tabGroups.close()'s second argument is preserveFocus, not a force-discard flag: a
			// dirty tab prompts or is refused, which is how unapproved streamed content survived a
			// "forced" close. Restore the buffer to its pre-stream content and save it clean first,
			// so close() never sees a dirty tab and nothing unapproved reaches disk. saveBufferClean
			// reports a save that did not land, so a false there stops this loop before the close is
			// attempted: the tab stays open on the restored buffer instead of being closed on a dirty
			// one, and the caller keeps its failure instead of receiving a misattributed close error.
			await this.restorePreStreamBuffer(absolutePath)
			await this.saveBufferClean(absolutePath)

			let closed: boolean
			let closeError: Error | undefined
			try {
				closed = await vscode.window.tabGroups.close(tab)
			} catch (error) {
				closed = false
				closeError = error instanceof Error ? error : new Error(String(error))
			}
			if (!closed) {
				throw new Error(
					`Rollback could not close the restored buffer for ${absolutePath}; its content was put back to the pre-stream state but the tab is still open.`,
					{ cause: closeError },
				)
			}
		}
	}

	/**
	 * Replace an open buffer's content with what it held before streaming started. Runs before
	 * the rollback closes the tab, so an unapproved buffer is never handed to close() dirty and
	 * never survives a close that the editor vetoes. An edit the workspace did not apply is a
	 * failed restore and throws, so the rollback cannot report success on a buffer that never
	 * came back.
	 */
	private async restorePreStreamBuffer(absolutePath: string): Promise<void> {
		const document = vscode.workspace.textDocuments.find(
			(document) => document.uri.scheme === "file" && arePathsEqual(document.uri.fsPath, absolutePath),
		)
		if (!document) {
			return
		}
		const edit = new vscode.WorkspaceEdit()
		const range = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length))
		edit.replace(document.uri, range, this.originalContent ?? "")
		// applyEdit() resolves false when the edit was not applied: the buffer would still hold the
		// unapproved streamed content, and the save that follows would persist exactly what this
		// rollback is undoing. Capture the result like the close below does, treat false as a
		// failed restore, and throw before saveBufferClean runs so the caller keeps its failure.
		// A rejection is kept as the cause.
		let applied: boolean
		let applyError: Error | undefined
		try {
			applied = await vscode.workspace.applyEdit(edit)
		} catch (error) {
			applied = false
			applyError = error instanceof Error ? error : new Error(String(error))
		}
		if (!applied) {
			throw new Error(
				`Rollback could not restore the pre-stream buffer for ${absolutePath}; the workspace edit was not applied, so the buffer may still hold the unapproved content.`,
				{ cause: applyError },
			)
		}
	}

	/**
	 * Save a restored buffer so it is clean when the rollback closes it. close() has no
	 * force-discard parameter, so a dirty tab would prompt or be refused; saving the restored
	 * content is what makes the close unconditional. For a new file the placeholder is unlinked
	 * a moment later, so the saved content is transient by design.
	 *
	 * The save result is read here, before the caller attempts the close, exactly as the
	 * existing-file rollback reads it. A save that reports false never landed: the buffer is still
	 * dirty, so the close would hand content the user never approved to the editor and the failure
	 * the rollback reported would name the close rather than the save that failed. Reporting it
	 * here stops this attempt before the close is tried: the tab is still open on the
	 * restored-but-unsaved buffer when the error is raised, the rollback does not unlink the file
	 * underneath it, and a later attempt may still close that tab. A save that rejects still
	 * propagates as before.
	 */
	private async saveBufferClean(absolutePath: string): Promise<void> {
		const document = vscode.workspace.textDocuments.find(
			(document) => document.uri.scheme === "file" && arePathsEqual(document.uri.fsPath, absolutePath),
		)
		if (document?.isDirty) {
			const saved = await document.save()
			if (!saved) {
				throw new Error(
					`Rollback could not save the restored buffer for ${absolutePath}: the document save reported failure, so this attempt stopped before closing the tab, rather than closing on content the user never approved.`,
				)
			}
		}
	}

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
		// Advance generation, dispose listeners/timers, and clear all transaction
		// state synchronously BEFORE closeAllDiffViews() yields, so nothing running
		// during the tab-close await can observe stale fields or get cleared afterward.
		this.transactionGeneration++
		this.disposeActiveEditorListener()
		this.cancelDeferredScroll()

		this.relPath = undefined
		this.newContent = undefined
		this.editType = undefined
		this.isEditing = false
		this.writeCommitted = false
		this.originalContent = undefined
		this.createdDirs = []
		this.adoptedCreatedDirs = []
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

		await this.closeAllDiffViews()
	}

	/**
	 * Directly save content to a file without showing diff view
	 * Used when preventFocusDisruption experiment is enabled
	 *
	 * @param relPath - Relative path to the file
	 * @param content - Content to write to the file
	 * @param openFile - Whether to show the file in editor (false = open in memory only for diagnostics)
	 * @returns Result of the save operation including any new problems detected
	 */
	async saveDirectly(
		relPath: string,
		content: string,
		openFile: boolean = true,
		diagnosticsEnabled: boolean = true,
		writeDelayMs: number = DEFAULT_WRITE_DELAY_MS,
		onCommit?: () => void,
	): Promise<{
		newProblemsMessage: string | undefined
		userEdits: string | undefined
		finalContent: string | undefined
		relPath?: string
	}> {
		const transactionGeneration = this.transactionGeneration
		const absolutePath = path.resolve(this.cwd, relPath)

		// Get diagnostics before editing the file
		const preDiagnosticsForCompare = vscode.languages.getDiagnostics()
		this.preDiagnostics = preDiagnosticsForCompare

		// Write the content directly to the file
		await createDirectoriesForFile(absolutePath)
		await fs.writeFile(absolutePath, content, "utf-8")

		// The write is irreversible from here: the approved content is on disk. Later work
		// (opening the document, diagnostics, getState()) can still reject, and a caller that
		// rolls the tool call back after this point would undo a write the user approved - so
		// it is told, at the commit point rather than on return.
		// Only mark the shared provider committed if this save still owns the current transaction;
		// a late write finishing after reset()/open() must not disarm rollback for the newer write.
		onCommit?.()
		if (this.transactionGeneration === transactionGeneration) {
			this.writeCommitted = true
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
			// Just open the document in memory to trigger diagnostics without showing it
			const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath))

			// Save the document to ensure VSCode recognizes it as saved and triggers diagnostics
			if (doc.isDirty) {
				await doc.save()
			}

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
				getNewDiagnostics(preDiagnosticsForCompare, postDiagnostics),
				[vscode.DiagnosticSeverity.Error],
				this.cwd,
				includeDiagnosticMessages,
				maxDiagnosticMessages,
			)

			newProblemsMessage =
				newProblems.length > 0 ? `\n\nNew problems detected after saving the file:\n${newProblems}` : ""
		}

		// Store the results for formatFileWriteResponse only if this save still owns the active
		// transaction; a late save finishing after reset()/open() must not overwrite the newer
		// transaction's relPath or state (which rollback relies on).
		if (this.transactionGeneration === transactionGeneration) {
			this.newProblemsMessage = newProblemsMessage
			this.userEdits = undefined
			this.relPath = relPath
			this.newContent = content
		}

		return {
			newProblemsMessage,
			userEdits: undefined,
			finalContent: content,
			relPath,
		}
	}
}
