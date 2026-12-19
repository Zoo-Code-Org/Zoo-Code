import fs from "fs/promises"
import path from "path"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath } from "../../utils/fs"
import { stripLineNumbers, everyLineHasLineNumbers } from "../../integrations/misc/extract-text"
import { getReadablePath } from "../../utils/path"
import { realPathOfExistingAncestor } from "../../utils/pathUtils"
import { unescapeHtmlEntities } from "../../utils/text-normalization"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { convertNewFileToUnifiedDiff, computeDiffStats, sanitizeUnifiedDiff } from "../diff/stats"
import type { ToolUse } from "../../shared/tools"

import { assertApprovalFileTargetUnchanged, resolveApprovalFileTarget } from "./helpers/approvalFileTarget"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface WriteToFileParams {
	path: string
	content: string
}

export class WriteToFileTool extends BaseTool<"write_to_file"> {
	readonly name = "write_to_file" as const

	async execute(params: WriteToFileParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, handleError, askApproval } = callbacks
		const relPath = params.path
		let newContent = params.content

		if (!relPath) {
			task.consecutiveMistakeCount++
			task.recordToolError("write_to_file")
			pushToolResult(await task.sayAndCreateMissingParamError("write_to_file", "path"))
			await task.diffViewProvider.reset()
			return
		}

		if (newContent === undefined) {
			task.consecutiveMistakeCount++
			task.recordToolError("write_to_file")
			pushToolResult(await task.sayAndCreateMissingParamError("write_to_file", "content"))
			await task.diffViewProvider.reset()
			return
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

		try {
			const target = await resolveApprovalFileTarget(task.cwd, relPath)
			const { absolutePath, isOutsideWorkspace } = target
			if (!task.rooIgnoreController?.validateAccess(absolutePath)) {
				await task.say("rooignore_error", relPath)
				pushToolResult(formatResponse.rooIgnoreError(relPath))
				await task.diffViewProvider.reset()
				return
			}

			const physicalCwd = (await realPathOfExistingAncestor(task.cwd)) ?? task.cwd
			const targetPath = path.relative(physicalCwd, absolutePath)
			const isWriteProtected =
				task.rooProtectedController?.isWriteProtected(relPath) ||
				task.rooProtectedController?.isWriteProtected(targetPath) ||
				false
			const fileExists = await fileExistsAtPath(absolutePath)
			task.diffViewProvider.editType = fileExists ? "modify" : "create"
			task.consecutiveMistakeCount = 0

			const provider = task.providerRef.deref()
			const state = await provider?.getState()
			const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
			const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
			const isPreventFocusDisruptionEnabled = experiments.isEnabled(
				state?.experiments ?? {},
				EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
			)
			if (!isPreventFocusDisruptionEnabled && everyLineHasLineNumbers(newContent)) {
				newContent = stripLineNumbers(newContent)
			}

			// Build the approval preview without opening a live editor or creating files.
			await assertApprovalFileTargetUnchanged(absolutePath)
			const originalContent = fileExists ? await fs.readFile(absolutePath, "utf-8") : ""
			await assertApprovalFileTargetUnchanged(absolutePath)
			const unified = sanitizeUnifiedDiff(
				fileExists
					? formatResponse.createPrettyPatch(targetPath, originalContent, newContent)
					: convertNewFileToUnifiedDiff(newContent, targetPath),
			)
			const completeMessage = JSON.stringify({
				tool: fileExists ? "editedExistingFile" : "newFileCreated",
				path: getReadablePath(task.cwd, absolutePath),
				content: unified,
				isOutsideWorkspace,
				isProtected: isWriteProtected,
				diffStats: computeDiffStats(unified) || undefined,
			} satisfies ClineSayTool)
			const didApprove = await askApproval("tool", completeMessage, undefined, isWriteProtected, {
				fileTargets: [target],
			})
			if (!didApprove) {
				await task.diffViewProvider.reset()
				this.resetPartialState()
				return
			}

			await assertApprovalFileTargetUnchanged(absolutePath)
			// Keep workspace-relative editor paths for ordinary files. A link is never passed to the editor.
			const relativeEditorPath = path.relative(task.cwd, absolutePath)
			const editorPath =
				path.resolve(task.cwd, relativeEditorPath) === absolutePath ? relativeEditorPath : absolutePath
			const validateTarget = () => assertApprovalFileTargetUnchanged(absolutePath)
			if (isPreventFocusDisruptionEnabled) {
				await task.diffViewProvider.saveDirectly(
					editorPath,
					newContent,
					false,
					diagnosticsEnabled,
					writeDelayMs,
					validateTarget,
				)
			} else {
				await task.diffViewProvider.open(editorPath, validateTarget)
				await task.diffViewProvider.update(newContent, true)
				task.diffViewProvider.scrollToFirstDiff()
				await assertApprovalFileTargetUnchanged(absolutePath)
				await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
			}
			if (relPath) {
				await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
			}

			task.didEditFile = true

			const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, !fileExists)

			pushToolResult(message)

			await task.diffViewProvider.reset()
			this.resetPartialState()

			task.processQueuedMessages()

			return
		} catch (error) {
			await handleError("writing file", error as Error)
			await task.diffViewProvider.reset()
			this.resetPartialState()
			return
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"write_to_file">): Promise<void> {
		const relPath: string | undefined = block.params.path
		const newContent: string | undefined = block.params.content

		// Wait for path to stabilize before showing UI (prevents truncated paths)
		if (!this.hasPathStabilized(relPath) || newContent === undefined) {
			return
		}

		const provider = task.providerRef.deref()
		const state = await provider?.getState()
		const isPreventFocusDisruptionEnabled = experiments.isEnabled(
			state?.experiments ?? {},
			EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
		)

		if (isPreventFocusDisruptionEnabled) {
			return
		}

		const { absolutePath, isOutsideWorkspace } = await resolveApprovalFileTarget(task.cwd, relPath!)
		const fileExists = await fileExistsAtPath(absolutePath)
		const partialMessage = JSON.stringify({
			tool: fileExists ? "editedExistingFile" : "newFileCreated",
			path: getReadablePath(task.cwd, absolutePath),
			content: newContent,
			isOutsideWorkspace,
		} satisfies ClineSayTool)
		await task.ask("tool", partialMessage, block.partial).catch(() => {})
	}
}

export const writeToFileTool = new WriteToFileTool()
