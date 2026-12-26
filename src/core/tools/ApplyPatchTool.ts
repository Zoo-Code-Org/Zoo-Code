import fs from "fs/promises"
import { lstatSync, realpathSync, unlinkSync } from "fs"
import path from "path"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"

import { getReadablePath } from "../../utils/path"
import { getErrorCode } from "../../utils/errorCode"
import {
	isPathInsideExactWorkspace,
	isPathOutsideWorkspace,
	isResolvedDirectoryOutsideWorkspace,
} from "../../utils/pathUtils"
import { AskIgnoredError } from "../task/AskIgnoredError"
import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath } from "../../utils/fs"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { sanitizeUnifiedDiff, computeDiffStats } from "../diff/stats"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolResponse, ToolUse } from "../../shared/tools"
import { parsePatch, ParseError, processAllHunks } from "./apply-patch"
import type { ApplyPatchFileChange } from "./apply-patch"

interface ApplyPatchParams {
	patch: string
}

export class ApplyPatchTool extends BaseTool<"apply_patch"> {
	readonly name = "apply_patch" as const

	private static readonly FILE_HEADER_MARKERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: "] as const

	private extractFirstPathFromPatch(patch: string | undefined): string | undefined {
		if (!patch) {
			return undefined
		}

		const lines = patch.split("\n")
		const hasTrailingNewline = patch.endsWith("\n")
		const completeLines = hasTrailingNewline ? lines : lines.slice(0, -1)

		for (const rawLine of completeLines) {
			const line = rawLine.trim()

			for (const marker of ApplyPatchTool.FILE_HEADER_MARKERS) {
				if (!line.startsWith(marker)) {
					continue
				}

				const candidatePath = line.substring(marker.length).trim()
				if (candidatePath.length > 0) {
					return candidatePath
				}
			}
		}

		return undefined
	}

	async execute(params: ApplyPatchParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { patch } = params
		const { askApproval, handleError, pushToolResult } = callbacks
		const committed: string[] = []

		try {
			// Validate required parameters
			if (!patch) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				pushToolResult(await task.sayAndCreateMissingParamError("apply_patch", "patch"))
				return
			}

			// Parse the patch
			let parsedPatch
			try {
				parsedPatch = parsePatch(patch)
			} catch (error) {
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage =
					error instanceof ParseError
						? `Invalid patch format: ${error.message}`
						: `Failed to parse patch: ${error instanceof Error ? error.message : String(error)}`
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			if (parsedPatch.hunks.length === 0) {
				pushToolResult("No file operations found in patch.")
				return
			}

			let ignoredSource: string | undefined
			const readFile = async (filePath: string): Promise<string> => {
				if (!task.rooIgnoreController?.validateAccess(filePath)) {
					ignoredSource = filePath
					throw new Error("Patch source is ignored")
				}
				const absolutePath = path.resolve(task.cwd, filePath)
				return await fs.readFile(absolutePath, "utf8")
			}

			let changes: ApplyPatchFileChange[]
			try {
				changes = await processAllHunks(parsedPatch.hunks, readFile)
			} catch (error) {
				if (ignoredSource !== undefined) {
					await task.say("rooignore_error", ignoredSource)
					pushToolResult(formatResponse.rooIgnoreError(ignoredSource))
					return
				}
				task.consecutiveMistakeCount++
				task.recordToolError("apply_patch")
				const errorMessage = `Failed to process patch: ${error instanceof Error ? error.message : String(error)}`
				pushToolResult(formatResponse.toolError(errorMessage))
				return
			}

			// Known destination refusals must stop the patch before any file is changed.
			for (const change of changes) {
				if (
					change.movePath &&
					!(await this.validateMoveDestination(change.path, change.movePath, task, callbacks))
				)
					return
			}

			// The native tool protocol retains only one result per call. Stage text
			// until we know whether the patch completed or stopped partway through.
			const results: ToolResponse[] = []
			const stage = (value: ToolResponse) => results.push(value)
			const collect: ToolCallbacks = {
				...callbacks,
				pushToolResult: stage,
				askApproval: (type, message, status, protectedFile, context) =>
					askApproval(type, message, status, protectedFile, context, stage),
			}
			const stop = () => {
				const last = results.at(-1) ?? "Patch stopped."
				const prior = this.describeAppliedChanges(committed)
				if (!prior) pushToolResult(last)
				else if (typeof last === "string") pushToolResult(last + prior)
				else pushToolResult([...last, { type: "text", text: prior.trim() }])
			}
			// Process each file change
			for (const change of changes) {
				const relPath = change.path
				const absolutePath = path.resolve(task.cwd, relPath)

				// Check access permissions
				const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)
				if (!accessAllowed) {
					await this.reportIgnoredPath(relPath, task, callbacks, committed)
					return
				}

				// Check if file is write-protected
				const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false

				if (change.type === "add") {
					// Create new file
					if (
						!(await this.handleAddFile(
							change,
							absolutePath,
							relPath,
							task,
							collect,
							isWriteProtected,
							committed,
						))
					)
						return stop()
				} else if (change.type === "delete") {
					// Delete file
					if (
						!(await this.handleDeleteFile(
							absolutePath,
							relPath,
							task,
							collect,
							isWriteProtected,
							committed,
						))
					)
						return stop()
				} else if (change.type === "update") {
					// Update file
					const applied = await this.handleUpdateFile(
						change,
						absolutePath,
						relPath,
						task,
						collect,
						isWriteProtected,
						committed,
					)
					if (applied === undefined) return stop()
					if (applied === false)
						return pushToolResult(results.at(-1) ?? this.describeAppliedChanges(committed))
				}
			}

			if (results.length) {
				if (results.every((item) => typeof item === "string")) pushToolResult(results.join("\n"))
				else
					pushToolResult(
						results.flatMap((item) =>
							typeof item === "string" ? [{ type: "text" as const, text: item }] : item,
						),
					)
			}
			task.consecutiveMistakeCount = 0
		} catch (error) {
			const prior = this.describeAppliedChanges(committed)
			if (error instanceof AskIgnoredError) {
				if (prior) pushToolResult(prior.trim())
				return
			}
			const failure = error instanceof Error ? error : new Error(String(error))
			await handleError("apply patch", prior ? new Error(failure.message + prior, { cause: failure }) : failure)
			await task.diffViewProvider.reset()
		}
	}

	private async handleAddFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
		committed: string[],
	): Promise<true | void> {
		const { askApproval, pushToolResult } = callbacks

		// Check if file already exists
		const fileExists = await fileExistsAtPath(absolutePath)
		if (fileExists) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File already exists: ${relPath}. Use Update File instead.`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return
		}

		const newContent = change.newContent || ""
		const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

		// Initialize diff view for new file
		task.diffViewProvider.editType = "create"
		task.diffViewProvider.originalContent = undefined

		const diff = formatResponse.createPrettyPatch(relPath, "", newContent)

		// Check experiment settings
		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
		const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
		const isPreventFocusDisruptionEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
		)

		const sanitizedDiff = sanitizeUnifiedDiff(diff || "")
		const diffStats = computeDiffStats(sanitizedDiff) || undefined

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: getReadablePath(task.cwd, relPath),
			diff: sanitizedDiff,
			isOutsideWorkspace,
		}

		const completeMessage = JSON.stringify({
			...sharedMessageProps,
			content: sanitizedDiff,
			isProtected: isWriteProtected,
			diffStats,
		} satisfies ClineSayTool)

		// Show diff view if focus disruption prevention is disabled
		if (!isPreventFocusDisruptionEnabled) {
			await task.diffViewProvider.open(relPath)
			await task.diffViewProvider.update(newContent, true)
			task.diffViewProvider.scrollToFirstDiff()
		}

		const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected)

		if (!didApprove) {
			if (!isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.revertChanges()
			}

			await task.diffViewProvider.reset()
			return
		}

		// Save the changes
		if (isPreventFocusDisruptionEnabled) {
			await task.diffViewProvider.saveDirectly(relPath, newContent, true, diagnosticsEnabled, writeDelayMs)
		} else {
			await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
		}

		committed.push(relPath)
		task.didEditFile = true
		// Track file edit operation
		await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)

		const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, true)
		pushToolResult(message)
		await task.diffViewProvider.reset()
		task.processQueuedMessages()
		return true
	}

	private async handleDeleteFile(
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
		committed: string[],
	): Promise<true | void> {
		const { askApproval, pushToolResult } = callbacks

		// unlink follows directory links but removes the final entry itself.
		const requestedParent = path.dirname(absolutePath)
		const parent = realpathSync.native(requestedParent)
		const parentStat = lstatSync(parent, { bigint: true })
		const target = path.join(parent, path.basename(absolutePath))
		lstatSync(target)
		if (!parentStat.isDirectory()) {
			throw new Error("The deletion parent is not a directory.")
		}

		if (!task.rooIgnoreController?.validateAccess(target)) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))
			return
		}

		const resolvedCwd = realpathSync.native(task.cwd)
		const resolvedRelativeTarget = path.relative(resolvedCwd, target)
		const isProtected =
			isWriteProtected || Boolean(task.rooProtectedController?.isWriteProtected(resolvedRelativeTarget))
		const isOutsideWorkspace = isResolvedDirectoryOutsideWorkspace(parent)
		const displayPath = isOutsideWorkspace ? target : getReadablePath(resolvedCwd, target)
		const completeMessage = JSON.stringify({
			tool: "appliedDiff",
			path: displayPath,
			diff: `File will be deleted: ${displayPath}`,
			content: `Delete file: ${displayPath}`,
			isOutsideWorkspace,
			isProtected,
		} satisfies ClineSayTool)

		const didApprove = await askApproval("tool", completeMessage, undefined, isProtected, {
			fileTargets: [
				{
					absolutePath: target,
					...(absolutePath === target ? {} : { requestedAbsolutePath: absolutePath }),
					isOutsideWorkspace,
				},
			],
		})

		if (!didApprove) {
			return
		}

		try {
			// Verify the same parent after approval, with no async gap before unlink.
			const currentParent = lstatSync(parent, { bigint: true })
			if (
				realpathSync.native(requestedParent) !== parent ||
				realpathSync.native(parent) !== parent ||
				!currentParent.isDirectory() ||
				currentParent.dev !== parentStat.dev ||
				currentParent.ino !== parentStat.ino ||
				(!isOutsideWorkspace && isResolvedDirectoryOutsideWorkspace(parent))
			) {
				throw new Error("The deletion parent changed during approval. Request the deletion again.")
			}
			unlinkSync(target)
			committed.push(relPath)
		} catch (error) {
			const errorMessage = `Failed to delete file '${relPath}': ${error instanceof Error ? error.message : String(error)}`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return
		}

		task.didEditFile = true
		pushToolResult(`Successfully deleted ${relPath}`)
		task.processQueuedMessages()
		return true
	}

	private async reportIgnoredPath(
		file: string,
		task: Task,
		callbacks: ToolCallbacks,
		committed: readonly string[],
		detail = "",
	) {
		const prior = detail + this.describeAppliedChanges(committed)
		await task.say("rooignore_error", file)
		if (prior) await task.say("error", prior.trim())
		callbacks.pushToolResult(formatResponse.rooIgnoreError(file) + prior)
	}
	private describeAppliedChanges(committed: readonly string[]) {
		return committed.length ? "\nEarlier changes already applied: " + JSON.stringify(committed) : ""
	}
	private async validateMoveDestination(
		source: string,
		movePath: string,
		task: Task,
		callbacks: ToolCallbacks,
		committed: readonly string[] = [],
	): Promise<boolean> {
		if (!task.rooIgnoreController?.validateAccess(movePath)) {
			await this.reportIgnoredPath(movePath, task, callbacks, committed)
			return false
		}

		const absolutePath = path.resolve(task.cwd, movePath)
		let reason = task.rooProtectedController?.isWriteProtected(movePath)
			? "write-protected path"
			: !isPathInsideExactWorkspace(absolutePath) || isPathOutsideWorkspace(absolutePath)
				? "path outside workspace"
				: undefined
		if (!reason) {
			const sourcePath = path.resolve(task.cwd, source)
			if (absolutePath === sourcePath) reason = "the same file as the source"
			else {
				const destination = await fs.stat(absolutePath, { bigint: true }).catch((error: unknown) => {
					if (getErrorCode(error) !== "ENOENT") throw error
					return undefined
				})
				if (destination) {
					const original = await fs.stat(sourcePath, { bigint: true })
					if (original.dev === destination.dev && original.ino === destination.ino)
						reason = "the same file as the source"
				}
			}
		}
		if (!task.rooIgnoreController?.validateAccess(source)) {
			await this.reportIgnoredPath(source, task, callbacks, committed)
			return false
		}
		if (!reason) return true

		task.consecutiveMistakeCount++
		task.recordToolError("apply_patch")
		const errorMessage = `Cannot move file to ${reason}: ${movePath}${this.describeAppliedChanges(committed)}`
		await task.say("error", errorMessage)
		callbacks.pushToolResult(formatResponse.toolError(errorMessage))
		return false
	}

	private async handleUpdateFile(
		change: ApplyPatchFileChange,
		absolutePath: string,
		relPath: string,
		task: Task,
		callbacks: ToolCallbacks,
		isWriteProtected: boolean,
		committed: string[],
	): Promise<boolean | void> {
		const { askApproval, pushToolResult } = callbacks

		// Check if file exists
		const fileExists = await fileExistsAtPath(absolutePath)
		if (!fileExists) {
			task.consecutiveMistakeCount++
			task.recordToolError("apply_patch")
			const errorMessage = `File not found: ${relPath}. Cannot update a non-existent file.`
			await task.say("error", errorMessage)
			pushToolResult(formatResponse.toolError(errorMessage))
			return
		}

		const originalContent = change.originalContent || ""
		const newContent = change.newContent || ""
		const isOutsideWorkspace =
			isPathOutsideWorkspace(absolutePath, change.movePath ? "remove-entry" : undefined) ||
			(change.movePath !== undefined && !isPathInsideExactWorkspace(absolutePath))

		// Initialize diff view
		task.diffViewProvider.editType = "modify"
		task.diffViewProvider.originalContent = originalContent

		// Generate and validate diff
		const diff = formatResponse.createPrettyPatch(relPath, originalContent, newContent)
		if (!diff) {
			pushToolResult(`No changes needed for '${relPath}'`)
			await task.diffViewProvider.reset()
			return true
		}

		// Check experiment settings
		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
		const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
		const isPreventFocusDisruptionEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
		)

		const sanitizedDiff = sanitizeUnifiedDiff(diff)
		const diffStats = computeDiffStats(sanitizedDiff) || undefined

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: getReadablePath(task.cwd, relPath),
			diff: sanitizedDiff,
			originalContent,
			isOutsideWorkspace,
		}

		const completeMessage = JSON.stringify({
			...sharedMessageProps,
			content: sanitizedDiff,
			isProtected: isWriteProtected,
			diffStats,
		} satisfies ClineSayTool)

		// Move approval shows the chat diff without editing the source document.
		const showEditorPreview = !change.movePath && !isPreventFocusDisruptionEnabled
		if (showEditorPreview) {
			await task.diffViewProvider.open(relPath)
			await task.diffViewProvider.update(newContent, true)
			task.diffViewProvider.scrollToFirstDiff()
		}

		const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected)

		if (!didApprove) {
			if (showEditorPreview) {
				await task.diffViewProvider.revertChanges()
			}

			await task.diffViewProvider.reset()
			return
		}

		// Handle file move if specified
		if (change.movePath) {
			const moveAbsolutePath = path.resolve(task.cwd, change.movePath)

			// Rules or workspace folders may have changed while approval was pending.
			if (!(await this.validateMoveDestination(relPath, change.movePath, task, callbacks, committed))) {
				await task.diffViewProvider.reset()
				return false
			}

			// Save new content to the new path
			if (isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.saveDirectly(
					change.movePath,
					newContent,
					false,
					diagnosticsEnabled,
					writeDelayMs,
				)
			} else {
				// Write to new path and delete old file
				const parentDir = path.dirname(moveAbsolutePath)
				await fs.mkdir(parentDir, { recursive: true })
				await fs.writeFile(moveAbsolutePath, newContent, "utf8")
			}

			// Once the destination exists, even a failed unlink is a partial edit.
			committed.push(change.movePath)
			task.didEditFile = true
			const canRemove = task.rooIgnoreController?.validateAccess(relPath)
			try {
				if (canRemove) {
					await fs.unlink(absolutePath)
					committed[committed.length - 1] = relPath + " -> " + change.movePath
				}
			} catch (error) {
				throw new Error(
					`Wrote '${change.movePath}' but could not delete the source '${relPath}'. The move is incomplete.`,
					{ cause: error },
				)
			} finally {
				// The write survives both an ignored source and an unsuccessful unlink.
				try {
					await task.fileContextTracker.trackFileContext(change.movePath, "roo_edited" as RecordSource)
				} catch (trackingError) {
					console.warn("[ApplyPatchTool] Could not track the written destination:", trackingError)
				}
			}
			if (!canRemove) {
				await this.reportIgnoredPath(
					relPath,
					task,
					callbacks,
					committed,
					`\nWrote '${change.movePath}' but kept the ignored source '${relPath}'. The move is incomplete.`,
				)
				await task.diffViewProvider.reset()
				return false
			}
		} else {
			// Save changes to the same file
			if (isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.saveDirectly(relPath, newContent, false, diagnosticsEnabled, writeDelayMs)
			} else {
				await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
			}
			committed.push(relPath)
			task.didEditFile = true

			await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
		}

		const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, false, change.movePath)
		pushToolResult(message)
		await task.diffViewProvider.reset()
		task.processQueuedMessages()
		return true
	}

	override async handlePartial(task: Task, block: ToolUse<"apply_patch">): Promise<void> {
		const patch: string | undefined = block.params.patch
		const candidateRelPath = this.extractFirstPathFromPatch(patch)
		const fallbackDisplayPath = path.basename(task.cwd) || "workspace"
		const resolvedRelPath = candidateRelPath ?? ""
		const absolutePath = path.resolve(task.cwd, resolvedRelPath)
		const displayPath = candidateRelPath ? getReadablePath(task.cwd, candidateRelPath) : fallbackDisplayPath

		let patchPreview: string | undefined
		if (patch) {
			// Show first few lines of the patch
			const lines = patch.split("\n").slice(0, 5)
			patchPreview = lines.join("\n") + (patch.split("\n").length > 5 ? "\n..." : "")
		}

		const sharedMessageProps: ClineSayTool = {
			tool: "appliedDiff",
			path: displayPath || path.basename(task.cwd) || "workspace",
			diff: patchPreview || "Parsing patch...",
			isOutsideWorkspace: isPathOutsideWorkspace(absolutePath),
		}

		await task.ask("tool", JSON.stringify(sharedMessageProps), block.partial).catch(() => {})
	}
}

export const applyPatchTool = new ApplyPatchTool()
