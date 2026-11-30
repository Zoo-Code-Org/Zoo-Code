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
import type { FileObservation } from "../../core/task/observationRegistry"
import { versionTokenOfStat } from "../../utils/versionToken"
import { withFileLock } from "../../utils/fileLock"
import { resolveLockKey } from "../../services/file-safety/safeWriteText"
import {
	guardedWrite,
	GuardRejectedError,
	GuardStaleVersionError,
	replaceIfVersion,
	type GuardedWriteKind,
} from "../../core/tools/guardedWrite"

import { DecorationController } from "./DecorationController"

export const DIFF_VIEW_URI_SCHEME = "cline-diff"
export const DIFF_VIEW_LABEL_CHANGES = "Original ↔ Zoo's Changes"

// TODO: https://github.com/cline/cline/pull/3354
/**
 * The rollback of a cancelled edit found content on disk that this session did
 * not write: a peer published after the session's last write settled. The
 * rollback preserved the peer's bytes instead of restoring or deleting them;
 * the caller must surface that the revert did not happen.
 */
export class RollbackConflictError extends Error {
	readonly absolutePath: string
	readonly oursToken: string
	readonly diskToken: string
	constructor(absolutePath: string, oursToken: string, diskToken: string) {
		super(
			`The cancelled edit's rollback found a newer write at ${absolutePath} (this session left ${oursToken}, disk carries ${diskToken}) -- the newer content was preserved and the revert did not run.`,
		)
		this.name = "RollbackConflictError"
		this.absolutePath = absolutePath
		this.oursToken = oursToken
		this.diskToken = diskToken
	}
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
	 * A cancellation (revertChanges) that arrived while another pass already owned this
	 * session. The owning pass reads it when its cleanup returns, so a save does not run
	 * diagnostics or read provider state that a cancellation is closing underneath it.
	 */
	private teardownCancellationRequested = false
	/**
	 * The guarded publish saveChanges() currently has in flight, if any. A cancellation that
	 * lands while the publish is awaiting cannot be allowed to write its rollback underneath
	 * the pending commit rename: the rename would land the cancelled edit on top of the
	 * rollback. revertChanges() waits for this promise before touching the document, so the
	 * rollback is the last writer and a cancelled save never leaves its edit published.
	 */
	private guardedSaveInFlight: Promise<unknown> | undefined
	/**
	 * The adoption probe and discard cleanup that a rejected saveChanges() runs after its
	 * guarded publish settles, if any. The publish gate above only covers the write: the
	 * probe reads the disk to decide whether autosave had already published the bytes, and
	 * the cleanup reloads the buffer and closes the session's tabs. A rollback starting
	 * inside that window would be judged against its own write - the probe would match the
	 * rollback's bytes, not the published ones - or would re-write originalContent over the
	 * newer disk bytes the cleanup just preserved. revertChanges() waits for this promise,
	 * and skips its rollback entirely when the cleanup handled the session.
	 */
	private rejectedSaveCleanupInFlight: Promise<boolean> | undefined
	/**
	 * Whether a rejected save's discard cleanup ran over this session. The cleanup reverts
	 * the buffer to the disk content, closes the diff views and restores the preview tabs;
	 * a cancellation that arrives after it must finalize the session without applying
	 * originalContent, because that write is the exact loss the cleanup exists to prevent.
	 */
	private rejectedSaveCleanupHandled = false
	/**
	 * The version token the bytes THIS session last wrote carry on disk: set when a
	 * guarded publish lands (or its bytes are adopted) and never by a peer's write.
	 * The rollback compares the disk token against it under the file lock: a
	 * different token means a peer published after this session's last write, and
	 * restoring or unlinking then would discard content this session never wrote.
	 * Undefined while this session has written nothing - there is then no baseline
	 * to compare against and the rollback proceeds.
	 */
	private lastWrittenToken: string | undefined

	/**
	 * Whether this edit session has been closed (its reset has been claimed). A caller that
	 * waited for someone else's teardown cannot decide this by reading provider state: isEditing
	 * and activeDiffEditor are exactly what the finalization changes, so two callers that both
	 * waited on a pass which never resets would each see the session still open and each close it.
	 * The claim is what makes "exactly one of us finalizes" a fact rather than a race.
	 */
	private sessionFinalizationClaimed = false
	private finalizationInFlight: Promise<void> | undefined
	// A session transition that has been reserved but not yet claimed. open() writes this
	// synchronously, before its first await, so a reset() arriving in the gap joins the
	// transition instead of finalizing underneath a session that is still starting.
	private sessionStartInFlight: Promise<void> | undefined
	// Counts the teardown passes this provider has actually run; a caller that awaited an
	// in-flight pass does not count. A save uses it to tell its own post-publish cleanup apart
	// from a teardown a cancellation or disposal started underneath it: once any teardown has
	// begun the session is being taken down, and a second pass over the same buffers and tabs is
	// duplicate cleanup.
	private teardownPasses = 0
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
	 * The (dev, ino) identity of the file open() created for a new file, taken from the
	 * stat it performs right after the write. placeholderVersion needs a stat-matched
	 * read of the content, and that can fail or disagree; ownership of the placeholder
	 * must not depend on it, or a rejected save leaves behind a file this call created
	 * that nobody can tell is theirs to remove. The identity is only ever used to remove
	 * a file that is still EMPTY, so the worst it can act on is a 0-byte file.
	 */
	private placeholderIdentity: { dev: bigint; ino: bigint } | undefined = undefined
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
	// object), if any. performFinalReset() withdraws only that object: the preview
	// is the tool's own look, not a read the model made, and on the exit paths
	// that never reach saveChanges' restore (rejected update saves, cancelled
	// tools, reverts) a leftover entry would authorize a later targeted edit for a
	// file the model never read. Identity, not version/completeness: a model
	// partial read while the diff is open replaces the entry with a fresh object
	// at the same token and flag, and that read earned its own authorization.
	private previewRecordedObservation: { path: string; entry: FileObservation } | undefined = undefined
	// The on-disk version open() stat-matched, kept so accept-time adoption can
	// verify the save was authorized against that exact version.
	private openToken: string | undefined = undefined

	constructor(
		private cwd: string,
		task: Task,
	) {
		this.taskRef = new WeakRef(task)
	}

	async open(relPath: string): Promise<void> {
		// A new session may not start while the previous one is still finalizing or tearing
		// down. performFinalReset() clears the session fields wholesale when it resumes from
		// its awaits, so a session started underneath it would lose its flags, listeners and
		// deferred scroll timer to the old cleanup - and a runTeardown() still in flight would
		// be joined by the new session's first save, skipping that save's own cleanup.
		// Serialize: the prior finalization and teardown settle before this session claims
		// the provider.
		// Reserve the transition before the first await. Everything below is claimed only after
		// these promises settle, so a reset() that lands in between has to join the reservation:
		// otherwise the interleaving is open() suspending on the previous session's cleanup,
		// reset() running its whole teardown and finishing, and open() resuming to claim isEditing,
		// listeners and a deferred scroll timer that no live session owns.
		// The reservation settles only when the transition ends, not when the previous session's cleanup
		// does, so a reset() that joins it finalizes a session whose claiming is finished instead of
		// running against fields open() has not written yet. The transition runs inside try/finally so
		// that every exit settles it: a throw from existingDocument.save(), the existing-file read,
		// directory or placeholder creation, or undoPartialOpen() used to leave a pending reservation
		// that reset() then waited on forever while isEditing stayed set.
		let settleSessionStart: () => void = () => {}
		const startReservation = new Promise<void>((resolve) => {
			settleSessionStart = resolve
		})
		this.sessionStartInFlight = startReservation
		try {
			await this.runOpenTransition(relPath)
		} finally {
			// Clear the field only while it still refers to this reservation. A newer open() that began
			// while this one was unwinding owns it, and this exit must not release someone else's claim.
			if (this.sessionStartInFlight === startReservation) {
				this.sessionStartInFlight = undefined
			}
			settleSessionStart()
		}
	}

	/** The transition itself. open() guards it with the session reservation. */
	private async runOpenTransition(relPath: string): Promise<void> {
		await this.finalizationInFlight?.catch(() => {})
		await this.teardownInFlight?.catch(() => {})
		this.relPath = relPath
		const fileExists = this.editType === "modify"
		const absolutePath = path.resolve(this.cwd, relPath)
		this.isEditing = true
		// A new diff session may reuse this provider after a cancelled one, so the teardown marker
		// starts clean: otherwise every later save would report itself cancelled without publishing.
		this.teardownPasses = 0
		// The cancellation claim belongs to the same marker: a cancellation that joined a pass
		// of the previous session and was never read back must not make this session's first
		// save report itself cancelled without publishing.
		this.teardownCancellationRequested = false
		// The rejected-save cleanup verdict belongs to a save of the previous session: a new
		// session's cancellation must not inherit it and skip its own rollback.
		this.rejectedSaveCleanupHandled = false
		// The rollback baseline belongs to this session's own writes: a token left
		// by the previous session would compare this session's file against bytes
		// it never wrote and report a false conflict.
		this.lastWrittenToken = undefined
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
			if (preStats && postStats && versionTokenOfStat(preStats) === versionTokenOfStat(postStats)) {
				// The version this preview stat-matched. Adoption at accept time is only
				// sound when the save was authorized against exactly this version, so it is
				// recorded whether or not the registry already had an observation for the
				// path - the case it exists for is a prior read followed by an external
				// writer moving the file before this preview ran.
				this.openToken = versionTokenOfStat(preStats)
				if (displayTask && !displayTask.observationRegistry.has(absolutePath)) {
					displayTask.observationRegistry.observe(absolutePath, this.openToken, false)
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
			await fs.writeFile(absolutePath, "")
			// S4b follow-up (#44 / epic #1375): the empty placeholder is fully
			// known (empty), but verify it with the same S2 stat-matched contract
			// as the modify branch above: a stat-mismatched or non-empty read
			// means another writer touched the placeholder in the window after
			// open() wrote it, and that writer's token must not be observed as
			// complete (observing it would claim we saw content we never read, and
			// the token-guarded cleanup would unlink their file) - nothing is
			// recorded and the save fails closed instead. When the placeholder is
			// verified empty, its token replaces any prior observation for the
			// path: a prior observation describes a file that no longer exists, and
			// keeping it would make the accept-time CAS (the placeholder token on
			// disk vs. the vanished file's token) fail every time, so recreating
			// the file would always fail. The placeholder token is the correct
			// baseline for the new file: an external change to the placeholder
			// before the accept moves the on-disk token and fails the CAS. The
			// cleanup token is captured whether or not the task is still live:
			// a rejected save must not leave the placeholder behind even when the
			// owning task has been collected.
			const placeholderPreStats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
			if (placeholderPreStats) {
				const placeholderContent = await fs.readFile(absolutePath, "utf-8").catch(() => undefined)
				const placeholderPostStats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
				const placeholderToken = versionTokenOfStat(placeholderPreStats)
				// Ownership first, independent of whether the token below can be trusted:
				// this is the file open() just created, and its identity is what a later
				// cleanup re-checks when no stat-matched token is available.
				this.placeholderIdentity = { dev: placeholderPreStats.dev, ino: placeholderPreStats.ino }
				// Stat-matched (S2): the read is trusted only while the bracketing
				// stats agree and the content is exactly the empty placeholder.
				if (
					placeholderPostStats &&
					placeholderToken === versionTokenOfStat(placeholderPostStats) &&
					placeholderContent === ""
				) {
					// Remember the placeholder token so a rejected save can remove
					// the placeholder only while it is still the exact file open()
					// wrote.
					this.placeholderVersion = placeholderToken
					const displayTask = this.taskRef.deref()
					if (displayTask) {
						displayTask.observationRegistry.observe(absolutePath, placeholderToken, true)
					}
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

		try {
			this.activeDiffEditor = await this.openDiffEditor()
		} catch (error) {
			// open() has already created the parent directories and, for a new file, written
			// an empty placeholder. With no active diff editor there is nothing for
			// revertChanges() to undo, so the unapproved file (and the directories made for
			// it) would stay on disk: undo that part of the open here.
			await this.undoPartialOpen(absolutePath)
			this.isEditing = false
			this.createdDirs = []
			this.placeholderVersion = undefined
			this.lastWrittenToken = undefined
			this.placeholderIdentity = undefined
			throw error
		}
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

	/**
	 * Whether the path still holds the placeholder this provider created.
	 * The stat-matched token is the strongest proof; when open() could not produce one
	 * (a failed or disagreeing bracketing read), ownership falls back to the identity
	 * captured at creation plus "still empty". A file that carries content is never
	 * removed on the fallback, so a peer that wrote through the placeholder keeps it.
	 */
	private async _placeholderStillOurs(absolutePath: string): Promise<boolean> {
		const stats = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		if (!stats) {
			return false
		}
		if (this.placeholderVersion !== undefined) {
			return versionTokenOfStat(stats) === this.placeholderVersion
		}
		const identity = this.placeholderIdentity
		if (!identity) {
			return false
		}
		return stats.dev === identity.dev && stats.ino === identity.ino && stats.size === 0n
	}

	/**
	 * Undo the on-disk side effects of an open() that failed before the diff editor was
	 * created. open() creates the parent directories and writes an empty placeholder
	 * for a new file; if the diff editor never opens, revertChanges() has no diff
	 * editor to revert and the unapproved file would stay on disk. The placeholder is
	 * removed only while it is still the exact file this open() wrote (same version
	 * token), under the same resolved-path advisory lock every other writer to this
	 * path uses; the directories this call created then go, innermost first, stopping
	 * at the first directory another writer populated in the meantime.
	 */
	private async undoPartialOpen(absolutePath: string): Promise<void> {
		if (this.editType !== "create") {
			return
		}
		const ownsPlaceholder = this.placeholderVersion !== undefined || this.placeholderIdentity !== undefined
		try {
			await withFileLock(await resolveLockKey(absolutePath), async () => {
				if (ownsPlaceholder) {
					if (!(await this._placeholderStillOurs(absolutePath))) {
						// Another writer owns the path now: leave their file alone.
						return
					}
					try {
						await fs.unlink(absolutePath)
					} catch {
						// The placeholder vanished or the unlink failed; keep the directories.
						return
					}
				}
				for (let i = this.createdDirs.length - 1; i >= 0; i--) {
					try {
						await fs.rmdir(this.createdDirs[i])
					} catch {
						break
					}
				}
			})
		} catch {
			// Best-effort: the open() failure is the outcome the caller sees.
		}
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
		this.lastWrittenToken = versionTokenOfStat(after)
		return true
	}
	/**
	 * The version this session's own Auto Save left on disk, when the bytes prove it.
	 *
	 * A rejection never publishes, so the rollback has no lastWrittenToken to bind to and
	 * falls back on openToken. Auto Save (afterDelay or onFocusChange) writes the diff's
	 * modified document - the real file URI - so a rejection can find the proposed edit on
	 * disk under a token this session never recorded. Those bytes came from this session,
	 * which makes them a session write rather than a peer mutation: the rollback has to be
	 * able to recognise them. This is the principle adoptAlreadyPublishedContent() already
	 * encodes for the publish path, with the same stat-bracketed read.
	 *
	 * The comparison is against the encoded text of the buffer exactly as the publish path
	 * would write it - encoding and line endings included - so a CRLF target is not matched
	 * against LF text. A disk state that matches neither originalContent nor the buffer is a
	 * genuine peer write: this answers undefined and the caller keeps reporting
	 * RollbackConflictError. The bracketed read declines to answer when the version moved
	 * across the read, because such a token is already unsafe to bind.
	 */
	private async sessionAutoSavedToken(
		absolutePath: string,
		bufferText: string,
		encoding: string,
	): Promise<string | undefined> {
		const before = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		if (before === undefined) {
			return undefined
		}
		const disk = await fs.readFile(absolutePath).catch(() => undefined)
		if (disk === undefined) {
			return undefined
		}
		const after = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		if (after === undefined || versionTokenOfStat(before) !== versionTokenOfStat(after)) {
			return undefined
		}
		const encodedBuffer = vscode.workspace.encode
			? await vscode.workspace.encode(bufferText, { encoding })
			: undefined
		const bufferBytes = encodedBuffer ?? new Uint8Array(Buffer.from(bufferText, "utf8"))
		if (Buffer.compare(Buffer.from(disk), Buffer.from(bufferBytes)) !== 0) {
			return undefined
		}
		return versionTokenOfStat(after)
	}

	/**
	 * Whether a byte-for-byte match on disk may be adopted as this save's publish.
	 *
	 * Adoption exists for one shape: the preview (or an autosave of it) already put
	 * the accepted content on disk, so the compare-and-swap rejects on a moved token
	 * even though the intended publish is satisfied. That reading is only sound when
	 * the save was authorized against the exact version open() stat-matched.
	 */
	private canAdoptPublishedContent(writeKind: GuardedWriteKind, rejection: GuardRejectedError): boolean {
		// Ownership first. A create placeholder is the file open() itself wrote: open() verified the
		// empty content and recorded it as this session's baseline, so the session owns the bytes it is
		// publishing and the compare-and-swap baseline is the placeholder token. For that session nothing
		// in the pre-open snapshot decides the question - preOpenObservation describes the file as it was
		// BEFORE open() ran, and that file may already have been gone (a partial slice of it, or nothing
		// at all), which says nothing about the verified empty placeholder that replaced it or about the
		// complete registry observation that authorized this write. The exception stays gated on the
		// rejection the placeholder can actually explain: an "already exists and was not read" rejection
		// means somebody else's file is at the target, and a matching read of it is what a clobber looks
		// like from here. Deciding the refusals first made adoption depend on which stale snapshot the
		// session happened to carry, which is the same failure mode the null case had.
		if (this.placeholderVersion !== undefined) {
			return rejection instanceof GuardStaleVersionError
		}
		// A preview over a target the model never read: the rejection is about authorization, not a
		// moved token, for every write kind. Adopting the match would record an observation for content
		// the model never read and authorize a later full-file replacement.
		if (this.preOpenObservation === null) {
			return false
		}
		// A full-file publish rejected for a partial read is not a moved-token rejection:
		// the completeness gate refused before any compare-and-swap ran, so the matching
		// bytes on disk are the un-authorized replacement, not this save's satisfied
		// autosave. Adopting them would report a successful full-file replacement for a
		// write the completeness gate rejected. A targeted edit is authorized by a
		// partial read, so only the full-file kinds take this branch. The undefined case is the
		// no-snapshot case and is settled by its own branch below, so the completeness check
		// only ever runs on a snapshot that exists.
		if (this.preOpenObservation !== undefined && writeKind !== "edit" && !this.preOpenObservation.complete) {
			return false
		}
		// open() snapshots the authorization as it stood before the preview. No
		// snapshot means no preview ran, so there is no pairing to verify.
		if (this.preOpenObservation === undefined) {
			return true
		}
		// The caller's observation must still name the version the preview saw. If a
		// different writer moved the file first, the guard was right to reject and the
		// matching bytes are the clobber it warned about.
		return this.openToken !== undefined && this.preOpenObservation.version === this.openToken
	}

	async saveChanges(
		diagnosticsEnabled: boolean = true,
		writeDelayMs: number = DEFAULT_WRITE_DELAY_MS,
		writeKind: GuardedWriteKind = "update",
	): Promise<{
		newProblemsMessage: string | undefined
		userEdits: string | undefined
		finalContent: string | undefined
	}> {
		if (!this.relPath || !this.newContent || !this.activeDiffEditor) {
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}
		// A fresh attempt owns a fresh cleanup verdict: a rejection earlier in this session
		// must not make a later cancellation skip this save's rollback.
		this.rejectedSaveCleanupHandled = false

		const absolutePath = path.resolve(this.cwd, this.relPath)
		const updatedDocument = this.activeDiffEditor.document
		const editedContent = updatedDocument.getText()

		// S4b follow-up (#44 / epic #1375): the accepted diff is a full-file
		// replacement, so publish it through the guarded-write API instead of
		// saving the document raw. open() observed the on-disk version the
		// preview was built on; replaceIfVersion rejects the save when the file
		// changed after the preview or the target was never observed, with the
		// standard re-read-then-retry remediation.
		const saveTask = this.taskRef.deref()
		// A cancellation that lands while this save is still encoding has to be able to see this save.
		// revertChanges() records the cancellation, then waits on guardedSaveInFlight before starting its
		// teardown pass; a save that has taken off but has not built its publish yet is invisible to that
		// wait, and its publish would land on top of the rollback the cancellation asked for. Register a
		// placeholder for this save before the first await below and replace it with the publish promise
		// as soon as one exists. Declared outside the try so the catch can settle it too: a handle only
		// the success path settles would strand a rollback that waited on it.
		let settlePendingSave: () => void = () => {}
		const pendingSaveRegistration = new Promise<void>((resolve) => {
			settlePendingSave = resolve
		})
		this.guardedSaveInFlight = pendingSaveRegistration
		let encodedContent: Uint8Array | undefined
		// Set the moment a publish is dispatched below. The catch needs to know whether this save
		// ever reached the guarded write: a failure before that never touched the target file.
		let saveDispatched = false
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
			// The encode above is the only await between the placeholder registered above and the
			// publish that replaces it below, so this is where a cancellation that landed while this
			// save was encoding becomes visible - and the cancellation could see this save the whole
			// time, because the placeholder named it before the encode started. A
			// teardown pass already owns the session by then: its rollback puts the pre-edit bytes
			// back, and a publish on this side of the window would land the cancelled edit on top
			// of it. Report no completed save instead of writing. The signal read here is the
			// teardown claim (teardownCancellationRequested), not a general cancellation token:
			// revertChanges and runTeardown set it while a cancellation is blocked on a pass or a
			// publish that is already in flight, so a cancellation nobody is waiting on never sets
			// it. As in the post-publish report below, a claim is read once - cleared here for the
			// cancellation this save answered, so a later save of the same session cannot report
			// itself cancelled for a claim that has already been settled.
			if (this.teardownCancellationRequested) {
				this.teardownCancellationRequested = false
				settlePendingSave()
				// The placeholder is this save's link until the publish replaces it; a save that
				// answers a cancellation without ever publishing must not leave it behind, or a later
				// cancellation would wait on a promise that can never settle again.
				if (this.guardedSaveInFlight === pendingSaveRegistration) {
					this.guardedSaveInFlight = undefined
				}
				return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
			}
			// The preview must not authorize the save it made unverifiable. Restore
			// the observation that existed before open() so the compare-and-swap runs
			// against the version the caller's content was built on; when there was
			// none, drop the preview's entry so the unobserved-edit guard rejects the
			// write and the caller gets the re-read remediation instead.
			if (writeKind === "edit" && this.preOpenObservation !== undefined) {
				if (this.preOpenObservation) {
					saveTask.observationRegistry.observe(
						absolutePath,
						this.preOpenObservation.version,
						this.preOpenObservation.complete,
					)
				} else {
					saveTask.observationRegistry.forget(absolutePath)
				}
			}
			const guardedSave = guardedWrite(saveTask, this.relPath, encodedContent, writeKind)
			saveDispatched = true
			// From here on the target may already carry the bytes of this save, so a later failure keeps
			// the cleanup below rather than handing the session to a cancellation.
			// Register the publish before awaiting it: a cancellation that lands
			// mid-publish waits on this promise (revertChanges) instead of racing its
			// rollback against the commit rename. Cleared only while the entry is still
			// this save's link, so a retried save's promise is never dropped by an
			// earlier save finishing late.
			this.guardedSaveInFlight = guardedSave
			// Release a cancellation that started waiting on the placeholder above the moment the
			// publish settles, whichever way it settles: waiting on a rejected publish is correct
			// for the same reason the wait exists at all (a rejected publish wrote nothing).
			void guardedSave.then(
				() => settlePendingSave(),
				() => settlePendingSave(),
			)
			let landedToken: string | undefined
			try {
				landedToken = await guardedSave
			} finally {
				if (this.guardedSaveInFlight === guardedSave) {
					this.guardedSaveInFlight = undefined
				}
			}
			if (landedToken !== undefined) {
				// The guard read this token back under its own lock: the bytes at
				// the target are this publish's and carry this token. The rollback
				// compares against it instead of treating its own publish as a peer.
				this.lastWrittenToken = landedToken
			}
		} catch (error) {
			// Read the claim synchronously at the top of the catch: the release below hands this session
			// to that cancellation, and a read after an await could report a claim from another pass.
			const cancellationClaimed = this.teardownCancellationRequested
			// This path can be reached before any publish exists (no owning task, a failed encode),
			// so the placeholder registered above is settled and dropped here too: a rollback that
			// waited on it must be released even when this save never reached guardedWrite.
			settlePendingSave()
			if (this.guardedSaveInFlight === pendingSaveRegistration) {
				this.guardedSaveInFlight = undefined
			}
			// A failure that never dispatched a publish left the target exactly as it was: only the rollback
			// the cancellation asked for can put the pre-edit bytes back. The cleanup below marks the
			// session handled, and a waiting rollback skips its restore once the cleanup has handled the
			// session - which would leave the Auto Save preview of the cancelled edit as the final state
			// of the file. Hand the session to that cancellation and report the error this save earned
			// unchanged. A dispatched failure keeps the cleanup: there the newer disk bytes are the
			// truth the cleanup exists to preserve.
			if (cancellationClaimed && !saveDispatched) {
				throw error
			}
			// Autosave can publish the modified side of the diff before the user
			// accepts, so the bytes on disk may already be exactly what this save
			// intended. The compare-and-swap still rejects because the version token
			// moved, and the cleanup below would report a failure for content that is
			// already published. When a stat-matched read returns the same bytes the
			// write already happened, so adopt that state instead of failing.
			// The whole decision runs as one registered pass: the publish gate above
			// released when guardedWrite settled, but this tail keeps working the same
			// disk bytes and session tabs. revertChanges() waits on this promise instead
			// of writing its rollback while the adoption probe reads the disk, and skips
			// the rollback entirely once the discard cleanup has handled the session.
			const rejectedSaveCleanup = (async (): Promise<boolean> => {
				if (
					error instanceof GuardRejectedError &&
					saveTask &&
					encodedContent &&
					// The match must be attributable to THIS save: adoption exists for the
					// autosave shape, where the preview already put the accepted bytes on disk and
					// only the version token moved. A rejection caused by an external writer, or
					// by a save that was never authorized at all, must stay a rejection - the
					// matching bytes are what the clobber looks like from here.
					this.canAdoptPublishedContent(writeKind, error) &&
					// Only the autosave shape: a clean buffer means its content is what autosave
					// already put on disk. A dirty buffer means the disk content came from
					// someone else, so the discard cleanup below is still the right outcome.
					!updatedDocument.isDirty &&
					(await this.adoptAlreadyPublishedContent(saveTask, absolutePath, encodedContent))
				) {
					// The publish is already satisfied; fall through to the normal
					// post-save flow rather than reporting a rejection.
					return true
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

						await this.runTeardown(async () => {
							let discardSucceeded = !updatedDocument.isDirty
							if (updatedDocument.isDirty) {
								discardSucceeded = await this.revertDocument(updatedDocument)
							}
							if (
								discardSucceeded &&
								this.editType === "create" &&
								(this.placeholderVersion !== undefined || this.placeholderIdentity !== undefined)
							) {
								// Cleanup has to be serialized with the same resolved-path advisory lock
								// every other writer to this file uses. A token check and an unlink in
								// separate steps let a peer writer commit in the gap and lose its write.
								// A differing token, or a lock that cannot be taken, leaves the file in place.
								await withFileLock(await resolveLockKey(absolutePath), async () => {
									if (!(await this._placeholderStillOurs(absolutePath))) {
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
							// Opening the diff evicted any preview tab the file had. This path closes its own diff
							// view and rethrows, so this pass is the only one that can put that preview state back;
							// a caller that merely waited for it must not restore the tabs a second time. It runs
							// INSIDE the pass rather than after it: the pass is what owns the session, and a
							// cancellation that arrives while the tabs are being put back has to wait for that
							// pass instead of starting a second teardown over the same tabs. reset() stays with
							// the tool caller's error handling, which owns the provider lifecycle.
							await this.restorePreviewTabs()
						})
					} catch {
						// cleanup is best-effort; the guard verdict below is the outcome
					}
					// The discard pass has run over this session. Whatever each step
					// managed, the buffer and tabs are now the cleanup's resting state, and a
					// rollback applying originalContent here would overwrite the newer disk
					// bytes the cleanup exists to preserve.
					this.rejectedSaveCleanupHandled = true
					return false
				}
			})()
			this.rejectedSaveCleanupInFlight = rejectedSaveCleanup
			let adopted = false
			try {
				adopted = await rejectedSaveCleanup
			} finally {
				// Cleared only while the entry is still this save's link, so a retried
				// save's promise is never dropped by an earlier save finishing late.
				if (this.rejectedSaveCleanupInFlight === rejectedSaveCleanup) {
					this.rejectedSaveCleanupInFlight = undefined
				}
			}
			if (!adopted) {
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
		// A cancellation that landed during the publish but has not started its pass yet claims
		// the session through teardownCancellationRequested before it waits for the publish to
		// settle; the claim is the same report, because that rollback - not this save's cleanup -
		// will be the last writer to the target.
		if (this.teardownPasses > 0 || this.teardownCancellationRequested) {
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}

		// The post-publish cleanup is a teardown pass like any other, so it goes through the same
		// serialization revertChanges() uses: a cancellation that lands while it runs waits for it
		// instead of closing the same tabs underneath it.
		const ownedTeardown = await this.runTeardown(async () => {
			this.disposeActiveEditorListener()
			this.cancelDeferredScroll()

			// Revert only while the buffer is still exactly what the guard published.
			// Keystrokes typed during the publish would be discarded by a revert, so a
			// buffer that moved on stays dirty: the close helpers skip dirty tabs and
			// the user's text survives in the editor.
			if (updatedDocument.isDirty && updatedDocument.getText() === editedContent) {
				await this.revertDocument(updatedDocument)
			}

			await this.closeAllDiffViews()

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

		if (!ownedTeardown) {
			// A teardown that started first owns this session: it closed the diff views and applied the
			// auto-close preferences. Reporting diagnostics and a completed-save result for a session
			// that was torn down underneath this save would present a save that never finished.
			return { newProblemsMessage: undefined, userEdits: undefined, finalContent: undefined }
		}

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
				getNewDiagnostics(this.preDiagnostics, postDiagnostics),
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
		const newContentEOL = this.newContent.includes("\r\n") ? "\r\n" : "\n"

		// Normalize EOL characters without trimming content
		const normalizedEditedContent = editedContent.replace(/\r\n|\n/g, newContentEOL)

		// Just in case the new content has a mix of varying EOL characters.
		const normalizedNewContent = this.newContent.replace(/\r\n|\n/g, newContentEOL)

		if (normalizedEditedContent !== normalizedNewContent) {
			// User made changes before approving edit.
			const userEdits = formatResponse.createPrettyPatch(
				this.relPath.toPosix(),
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

		// A guarded publish still in flight owns the target's bytes until it settles: its
		// commit rename can land after a rollback save that started during the publish,
		// leaving the cancelled edit as the final content. Claim the cancellation first - a
		// save that settles underneath this wait sees the claim and reports no completed
		// save instead of running its own post-publish cleanup - then wait for the publish
		// to settle so this rollback is the last writer. A rejected publish wrote nothing,
		// so waiting on a rejection is correct for the same reason.
		this.teardownCancellationRequested = true
		const pendingGuardedSave = this.guardedSaveInFlight
		if (pendingGuardedSave) {
			await pendingGuardedSave.catch(() => {})
		}
		// The publish gate only covers the write itself. A rejected publish keeps working
		// the same bytes and tabs after it settles: its adoption probe reads the disk and
		// its discard cleanup reloads the buffer and closes the session's views. A rollback
		// starting inside that window would apply originalContent while the probe reads
		// (judging the published bytes against the rollback's own write) or re-write
		// originalContent after the cleanup already preserved the newer disk content, so
		// the rollback waits for the decision too.
		const pendingRejectedSaveCleanup = this.rejectedSaveCleanupInFlight
		if (pendingRejectedSaveCleanup) {
			await pendingRejectedSaveCleanup.catch(() => {})
		}
		if (this.rejectedSaveCleanupHandled) {
			// The rejected save's cleanup already handled this session: the buffer was
			// reloaded from disk, the diff views closed, and a create's placeholder
			// unlinked. Applying originalContent and saving it now would overwrite the
			// newer disk bytes that caused the rejection - the same loss the cleanup exists
			// to prevent, one pass later. Finalize the session; the tabs and buffers are
			// already in the cleanup's resting state.
			await this.reset()
			return
		}

		const fileExists = this.editType === "modify"
		const updatedDocument = this.activeDiffEditor.document
		const absolutePath = path.resolve(this.cwd, this.relPath)
		// Captured while narrowed: the CAS below runs after awaits inside the
		// teardown closure.
		const displayRelPath = this.relPath

		// Stop tracking touches and cancel any pending scroll-to-diff before any
		// programmatic editor activation below.
		this.disposeActiveEditorListener()
		this.cancelDeferredScroll()

		let ownedTeardown: boolean
		try {
			ownedTeardown = await this.runTeardown(
				async () => {
					// Run the rollback under the same per-file advisory lock every other writer
					// to this path takes. The publish gate above orders this rollback against
					// THIS session's publish only; after that settled, a peer writer can land
					// before the rollback acts, and an unguarded restore or unlink would
					// clobber or delete bytes this session never wrote.
					await withFileLock(await resolveLockKey(absolutePath), async () => {
						if (!fileExists) {
							// Decide against the disk state under the lock: the rollback may
							// remove the file only while it still carries the token this session
							// left there (the post-publish observation or the placeholder token).
							// A different token means a peer published in the settled window:
							// preserve the peer's bytes, close this session's views, and report
							// the conflict explicitly. The same token source the publish and
							// adoption paths use, so the comparison is apples to apples with
							// what this session recorded.
							const diskStat = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
							const diskToken = diskStat === undefined ? undefined : versionTokenOfStat(diskStat)
							let oursToken = this.lastWrittenToken ?? this.placeholderVersion
							// The same recognition as the modify rollback: Auto Save writes the create preview's
							// buffer to the real file URI, which moves the token off placeholderVersion and leaves the
							// rejected edit standing in the file this session created. When the file holds exactly the
							// encoded text of that buffer, the version is this session's own write and the unlink may
							// bind to it. Bytes that match neither the placeholder nor the buffer are a peer's, and the
							// conflict stays.
							if (diskToken !== undefined && oursToken !== diskToken) {
								const autoSavedToken = await this.sessionAutoSavedToken(
									absolutePath,
									updatedDocument.getText(),
									updatedDocument.encoding,
								)
								if (autoSavedToken !== undefined && autoSavedToken === diskToken) {
									oursToken = autoSavedToken
								}
							}
							if (oursToken === undefined || diskToken === undefined || diskToken !== oursToken) {
								// Ownership is unknown - this session recorded no token (an
								// identity-only or failed stat-bracketed create), or the disk
								// reports none - or mismatched (a peer replaced the placeholder).
								// In every one of those cases the unlink would delete bytes this
								// rollback cannot prove it owns: preserve the path and report the
								// conflict explicitly instead.
								await this.closeAllDiffViews()
								throw new RollbackConflictError(
									absolutePath,
									oursToken ?? "<no-session-version>",
									diskToken ?? "<absent>",
								)
							}
							// Discard the rejected edit from the buffer BEFORE closing and
							// deleting: update() leaves the create preview dirty and both close
							// helpers skip dirty tabs, so the cancelled content would stay in an
							// open tab over a file that no longer exists - one Save or Auto Save
							// away from recreating it. Reloading the empty placeholder from disk
							// is the discard the rejected-save cleanup uses; it writes nothing
							// (the placeholder is already empty) and clears the dirty flag.
							const discarded = await this.revertDocument(updatedDocument)
							if (!discarded) {
								// Keep the placeholder rather than deleting a file whose buffer
								// still holds the cancelled edit: the hazard is reported instead.
								await this.closeAllDiffViews()
								throw new RollbackConflictError(absolutePath, oursToken, diskToken ?? "<absent>")
							}
							await this.closeAllDiffViews()
							// The file was newly created for this edit; close its transiently
							// opened tab before deleting it from disk.
							await this.closeFileTab(absolutePath)
							await fs.unlink(absolutePath)

							// Remove only the directories we created, in reverse order, and stop at the first failure: a peer
							// that drops a file into one of them makes rmdir reject with ENOTEMPTY, and a rejection escaping
							// this cleanup aborts the teardown before restorePreviewTabs() and reset() run - isEditing would
							// stay true, the preview observation would not be withdrawn, and abortStream() would receive a raw
							// rejection for a cleanup that has nothing left to protect. undoPartialOpen() and the rejected-save
							// cleanup already stop at the first rmdir failure for exactly this reason.
							for (let i = this.createdDirs.length - 1; i >= 0; i--) {
								try {
									await fs.rmdir(this.createdDirs[i])
								} catch {
									break
								}
							}
						}
						// The modify rollback publishes through replaceIfVersion below: it
						// takes this same lock itself, and withFileLock is not reentrant.
					})

					if (fileExists) {
						// Revert the existing file with an atomic guarded compare-and-swap
						// publish: the original bytes reach the disk only while the path still
						// carries the token this session last wrote, with the version check and
						// the publish inside one acquisition of the shared advisory lock
						// (replaceIfVersion). The old check-then-save applied the buffer through
						// VS Code's save path without binding the publish to the checked
						// version, so a peer publish landing after the check was silently
						// overwritten. On a CAS rejection the peer's bytes stay on disk and the
						// rollback reports the conflict.
						// Encode with the document's own codec: replaceIfVersion takes bytes and
						// a plain string would be UTF-8-encoded, writing different bytes than the
						// forward save used for a non-UTF-8 document. vscode.workspace.encode
						// mirrors the editor's codec; the UTF-8 fallback keeps environments whose
						// host does not expose it working.
						const originalText = this.stripAllBOMs(this.originalContent ?? "")
						const encodedOriginal = vscode.workspace.encode
							? await vscode.workspace.encode(originalText, { encoding: updatedDocument.encoding })
							: undefined
						const originalBytes = encodedOriginal ?? new Uint8Array(Buffer.from(originalText, "utf8"))
						let expectedToken = this.lastWrittenToken
						// The CAS needs both sides of the comparison: the version this session
						// left and the version the disk reports. The probe below only decides
						// eligibility - replaceIfVersion re-reads the version under the lock,
						// and that read is the authoritative check the publish is bound to.
						const diskStat = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
						// This session's own Auto Save is not a peer mutation. A rejection never publishes, so
						// lastWrittenToken is undefined here, while Auto Save of the diff's modified document -
						// which is the real file URI - has moved the disk version off openToken and left this
						// session's proposed bytes on disk. When the target holds exactly the encoded text of the
						// buffer being rolled back, that version is this session's own write and the restore may
						// bind to it instead of reporting a conflict no peer caused. Bytes that match neither the
						// buffer nor originalContent are a genuine peer write, and the conflict stays.
						if (expectedToken === undefined && diskStat !== undefined) {
							const autoSavedToken = await this.sessionAutoSavedToken(
								absolutePath,
								updatedDocument.getText(),
								updatedDocument.encoding,
							)
							if (autoSavedToken !== undefined) {
								expectedToken = autoSavedToken
							}
						}
						if (expectedToken === undefined || diskStat === undefined) {
							// One side of the comparison has no version: the session never
							// recorded what it left (a publish whose token read failed), or the
							// disk reports no version at all. There is nothing to bind a publish
							// to, and an unguarded save here could overwrite a peer's bytes with
							// originalContent - the exact loss the CAS exists to prevent.
							const diskToken = diskStat === undefined ? "<absent>" : versionTokenOfStat(diskStat)
							// Exception: the session never published, and the disk still carries
							// exactly the version open() read. There is no peer content to protect,
							// so the rejected edit is discarded by reloading the original bytes
							// instead of stranding it in a dirty tab that Save or Auto Save could
							// write. The conflict path stays for a missing disk version, a changed
							// one, or a failed reload.
							const diskMatchesOpen =
								expectedToken === undefined &&
								diskStat !== undefined &&
								this.openToken !== undefined &&
								diskToken === this.openToken
							if (diskMatchesOpen && (await this.revertDocument(updatedDocument))) {
								// Same tail as the normal modify rollback: the restore re-showed a file
								// that was open before the edit (open() closed its tab), restores the pin
								// state, and applies the auto-close preferences to the transient tab.
								await this.closeAllDiffViews()
								const restoreTask = this.taskRef.deref()
								const restoreState = await restoreTask?.providerRef.deref()?.getState()
								await this.keepOrCloseEditedFile(
									absolutePath,
									false,
									restoreState?.autoCloseZooOpenedFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES,
									restoreState?.autoCloseZooOpenedFilesAfterUserEdited ??
										DEFAULT_AUTO_CLOSE_ZOO_OPENED_FILES_AFTER_USER_EDITED,
									restoreState?.autoCloseZooOpenedNewFiles ?? DEFAULT_AUTO_CLOSE_ZOO_OPENED_NEW_FILES,
								)
								return
							}
							// Preserve the disk state and report the conflict explicitly.
							await this.closeAllDiffViews()
							throw new RollbackConflictError(
								absolutePath,
								expectedToken ?? "<no-session-version>",
								diskToken,
							)
						}
						try {
							await replaceIfVersion(absolutePath, expectedToken, originalBytes, displayRelPath)
						} catch (error: unknown) {
							if (error instanceof GuardRejectedError) {
								// The CAS rejected: the peer's bytes are preserved. Report the
								// conflict with the disk token the rejection is about.
								const conflictStat = await fs
									.stat(absolutePath, { bigint: true })
									.catch(() => undefined)
								const diskToken =
									conflictStat === undefined ? "<absent>" : versionTokenOfStat(conflictStat)
								await this.closeAllDiffViews()
								throw new RollbackConflictError(absolutePath, expectedToken, diskToken)
							}
							throw error
						}

						// Restore the buffer to the original content.
						const edit = new vscode.WorkspaceEdit()

						const fullRange = new vscode.Range(
							updatedDocument.positionAt(0),
							updatedDocument.positionAt(updatedDocument.getText().length),
						)

						// The buffer restore takes text; the bytes published through the CAS are
						// the codec-encoded form of the same original text.
						edit.replace(updatedDocument.uri, fullRange, originalText)
						await vscode.workspace.applyEdit(edit)

						// The CAS published the original bytes outside VS Code's save path:
						// reconcile the buffer with the disk - reverting reloads the published
						// bytes and clears the dirty flag - instead of saving the buffer back
						// over the disk through the unguarded path this rollback replaced.
						await this.revertDocument(updatedDocument)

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
				},
				async () => {
					// Restore any preview tabs the diff evicted, reconstructing the user's prior
					// not-yet-edited tab state, then finalize the session. Both belong to the owner of the
					// pass and both run INSIDE the claim: releasing the claim before them would leave a
					// window in which a second revertChanges() - a cancellation arriving while this pass is
					// still finalizing - starts a second rollback pass over a session that is already being
					// closed, and that second pass reports a conflict this session never caused.
					await this.restorePreviewTabs()
					await this.finalizeSessionFromTeardownTail()
				},
			)
		} catch (error) {
			if (error instanceof RollbackConflictError) {
				// The rollback refused to touch a peer's bytes, but the session must
				// not stay open behind the rejection: restore the evicted preview
				// tabs and finalize the session, then let the conflict propagate.
				await this.restorePreviewTabs()
				await this.reset()
			}
			throw error
		}

		if (!ownedTeardown) {
			// Another teardown started first and already ran the pass over this session's buffers,
			// tabs and preview state, so restoring the preview tabs here would be that same work a
			// second time. Finalizing the session is still owed when the owning pass is one that
			// never resets - a save's post-publish cleanup, or a rejected save's discard cleanup,
			// whose reset belongs to a tool caller that a cancellation or disposal may never let
			// come back. Whoever gets here first claims it; a second waiter joins the claim
			// instead of running a second reset.
			await this.reset()
			return
		}
		// Edit is done: the owner's tail (preview tabs + finalization) already ran inside the
		// pass above, so there is nothing left to do here.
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
		// Steps the owner owes after the cleanup, still inside the claim. A tail that runs after the
		// claim is released leaves a window in which a second caller starts a second pass over the
		// same session, so the claim is held until the tail settles too.
		tail?: () => Promise<void>,
	): Promise<boolean> {
		if (this.teardownInFlight !== undefined) {
			// Record the cancellation before waiting: the pass that owns the session has to know a
			// cancellation is waiting on it, and the waiting caller must not leave the session
			// mid-edit if that pass turns out not to finalize it.
			this.teardownCancellationRequested = true
			await this.teardownInFlight
			// The pass belongs to whoever started it; that caller also owns the finalization
			// steps (preview tabs, reset), so the caller is told it did not own this pass.
			return false
		}
		// A pass starts clean: a cancellation recorded for an earlier pass must not leak into
		// this one.
		this.teardownCancellationRequested = false
		const inFlight = (async () => {
			await cleanup()
			await tail?.()
		})()
		this.teardownPasses++
		this.teardownInFlight = inFlight
		try {
			await inFlight
		} finally {
			this.teardownInFlight = undefined
		}
		return true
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

	private stripAllBOMs(input: string): string {
		let result = input
		let previous

		do {
			previous = result
			result = stripBom(result)
		} while (result !== previous)

		return result
	}

	/**
	 * Close the session, finalizing it exactly once per session.
	 *
	 * The guard sits on this public entry point rather than on an internal helper, because a guard
	 * that only protects a private path is not a guard: Task and every edit tool call reset()
	 * directly, and two of them can reach the same session at once. It is the same defect class as
	 * the lock key in #1408 naming a different inode than the publish replaced - a guard aimed at
	 * one object while the operation runs on another guards nothing.
	 *
	 * The claim lasts one session: open() clears both fields when a new diff starts, so a provider
	 * reused by the next tool call is finalizable again.
	 */
	async reset(): Promise<void> {
		if (this.sessionFinalizationClaimed) {
			return
		}
		// Join a session transition that was reserved but has not finished claiming. open() writes
		// this before its first await; waiting for it means this finalization sees the session that
		// is starting and tears down what that session actually set up, instead of clearing fields
		// open() claims after it. A reservation that already settled is a no-op to join.
		const starting = this.sessionStartInFlight
		if (starting !== undefined) {
			await starting.catch(() => {})
		}
		if (this.finalizationInFlight) {
			// Join the attempt already running instead of starting a second teardown.
			await this.finalizationInFlight
			return
		}
		const inFlight = this.performFinalReset()
		this.finalizationInFlight = inFlight
		try {
			await inFlight
			this.sessionFinalizationClaimed = true
		} finally {
			this.finalizationInFlight = undefined
		}
	}

	/**
	 * Finalization invoked from inside a teardown pass (revertChanges' tail). It must
	 * NOT join a session-start reservation that began during the pass: that reservation
	 * settles only once open()'s transition returns, and that transition is waiting on
	 * this very teardown pass. Joining it would close the cycle reset -> reservation ->
	 * open -> teardownInFlight -> this tail -> reset, hanging both callers. The old
	 * session's finalization is owed regardless of what open() has meanwhile claimed;
	 * the join in reset() exists so a late finalization sees the NEW session's fields,
	 * which does not apply to the pass that is itself blocking that new session.
	 */
	private async finalizeSessionFromTeardownTail(): Promise<void> {
		if (this.sessionFinalizationClaimed) {
			return
		}
		if (this.finalizationInFlight) {
			// Join the attempt already running instead of starting a second teardown.
			await this.finalizationInFlight
			return
		}
		const inFlight = this.performFinalReset()
		this.finalizationInFlight = inFlight
		try {
			await inFlight
			this.sessionFinalizationClaimed = true
		} finally {
			this.finalizationInFlight = undefined
		}
	}

	/** The teardown itself: what one finalization of a session consists of. */
	private async performFinalReset(): Promise<void> {
		// Withdraw a preview observation that no save path restored. Every caller
		// reaches finalization - tool catch blocks call reset(), and revertChanges
		// arrives through finalizeSession - so this single hook covers the exits
		// that never touch saveChanges' restore. The entry is dropped only while it
		// still holds the exact entry object it wrote: any later observe() - a
		// successful publish, a model read (even a partial one at the same token
		// and flag) - replaces the entry with a fresh object, so earned
		// observations survive.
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
		this.lastWrittenToken = undefined
		this.placeholderIdentity = undefined
		this.preOpenObservation = undefined
		this.openToken = undefined
	}

	/**
	 * Directly save content to a file without showing diff view
	 * Used when preventFocusDisruption experiment is enabled
	 *
	 * @param relPath - Relative path to the file
	 * @param content - Content to write to the file
	 * @param openFile - Whether to show the file in editor (false = open in memory only for diagnostics)
	 * @param writeKind - Guarded-write kind that selects the S4a guard for this publish.
	 *   The caller names it: only the consumer knows whether it created a file or
	 *   replaced one it had read. "create" is for a target the publish brings into
	 *   being; "update" is a full-file replacement of an existing target and "edit" a
	 *   targeted change to one, both of which the guard authorizes from the
	 *   observation this method records for this.originalContent below.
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
		// Whether this caller may re-observe the target's basis before the guard runs. The axis
		// is the caller's authority over the basis, not writeKind: writeKind says how the content
		// is shaped, not whether the writer saw the bytes it builds on. A caller that composes its
		// content from bytes it just read (EditTool, SearchReplaceTool, EditFileTool,
		// ApplyPatchTool) may record what that read proves about the current version. A caller
		// whose bytes come from somewhere else may not: re-observing for WriteToFileTool (whose
		// content is the model's) or ApplyDiffTool (which must keep the observation its own read
		// earned) would upgrade a stale or partial model observation, or authorize a target the
		// model never read, before the guard ever sees it.
		reobserveBasis: boolean = false,
		completeOverride?: boolean,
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
		// Re-observe the target only for a caller that built the published content from the
		// bytes it just read. writeKind is not the axis: it describes the shape of the content,
		// not whether the writer saw the basis it is building on, and gating on it made the
		// stale-read and partial-read guarantees depend on which kind string a caller happened
		// to pass. With the flag off the registry keeps whatever the model's own read recorded,
		// so guardedWrite() judges a stale, partial, or absent observation exactly as the
		// diff-view path would.
		if (reobserveBasis && this.originalContent !== undefined) {
			await this.observeDirectSaveBasis(task, absolutePath)
		}
		const landedToken = await guardedWrite(task, relPath, content, writeKind, completeOverride)
		if (landedToken !== undefined) {
			// The guard read this token back under its own lock: the bytes at the
			// target are this publish's and carry this token.
			this.lastWrittenToken = landedToken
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

	/**
	 * Record what a direct (no-preview) publish is authorized against.
	 *
	 * A direct save publishes bytes the consumer assembled from a file it read itself, so
	 * nothing in this class has yet told the guard what that read covered. Bracket it: stat
	 * the target, read it, stat it again. When the two stats agree and the target still holds
	 * exactly the bytes the content was built from, the publish replaces content the consumer
	 * saw whole, and the observation may claim completeness. When they disagree - the file
	 * moved under the read, or it is no longer the basis - the publish rests on a slice of
	 * something else: the observation is written with the current token but incomplete, so a
	 * full-file publish is refused and the model has to re-read. A target that cannot be
	 * bracketed at all is left unobserved, which the guard also refuses.
	 */
	private async observeDirectSaveBasis(task: Task, absolutePath: string): Promise<void> {
		const before = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		const currentBytes = await fs.readFile(absolutePath, "utf8").catch(() => undefined)
		const after = await fs.stat(absolutePath, { bigint: true }).catch(() => undefined)
		if (after === undefined || currentBytes === undefined) {
			// Nothing to authorize against: the target vanished or could not be read, so the
			// guard is left to refuse rather than adopt a claim about bytes nobody observed.
			return
		}
		// The consumers hand over LF-normalized text - EditTool and SearchReplaceTool both run
		// replace(/\r\n/g, "\n") before assigning originalContent - while the target on disk may still be
		// CRLF. Compared raw, that difference downgrades a sound basis to "partial" purely because of
		// line endings and refuses an update nobody should have to retry, so both sides are normalized
		// before they are compared.
		const basis = this.originalContent
		const normalizeLineEndings = (value: string): string => value.replace(/\r\n/g, "\n")
		const basisIsTheCurrentContent =
			before !== undefined &&
			basis !== undefined &&
			versionTokenOfStat(before) === versionTokenOfStat(after) &&
			normalizeLineEndings(currentBytes) === normalizeLineEndings(basis)
		task.observationRegistry.observe(absolutePath, versionTokenOfStat(after), basisIsTheCurrentContent)
	}
}
