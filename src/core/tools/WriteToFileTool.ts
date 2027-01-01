import path from "path"
import fs from "fs/promises"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath } from "../../utils/fs"
import { stripLineNumbers, everyLineHasLineNumbers } from "../../integrations/misc/extract-text"
import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { unescapeHtmlEntities } from "../../utils/text-normalization"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { convertNewFileToUnifiedDiff, computeDiffStats, sanitizeUnifiedDiff } from "../diff/stats"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface WriteToFileParams {
	path: string
	content: string
}

export class WriteToFileTool extends BaseTool<"write_to_file"> {
	readonly name = "write_to_file" as const

	async execute(params: WriteToFileParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { pushToolResult, handleError, askApproval } = callbacks
		this.resetPartialState()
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

		const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)

		if (!accessAllowed) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))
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

		let startedWrite = false
		try {
			task.consecutiveMistakeCount = 0

			const provider = task.providerRef.deref()
			const state = await provider?.getState()
			const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
			const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
			const isPreventFocusDisruptionEnabled = experiments.isEnabled(
				state?.experiments ?? {},
				EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
			)

			const absolutePath = path.resolve(task.cwd, relPath)
			const fileExists = await fileExistsAtPath(absolutePath)
			const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false

			if (!isPreventFocusDisruptionEnabled && everyLineHasLineNumbers(newContent)) {
				newContent = stripLineNumbers(newContent)
			}

			// The editor diff uses a real file. Use the inline diff for approval so
			// that partial calls and denied writes cannot change the filesystem.
			const originalContent = fileExists ? await fs.readFile(absolutePath, "utf-8") : ""
			const unified = sanitizeUnifiedDiff(
				fileExists
					? formatResponse.createPrettyPatch(relPath, originalContent, newContent)
					: convertNewFileToUnifiedDiff(newContent, relPath),
			)
			const completeMessage = JSON.stringify({
				tool: fileExists ? "editedExistingFile" : "newFileCreated",
				path: getReadablePath(task.cwd, relPath),
				content: unified,
				isOutsideWorkspace: isPathOutsideWorkspace(absolutePath),
				isProtected: isWriteProtected,
				diffStats: computeDiffStats(unified) || undefined,
			} satisfies ClineSayTool)

			if (!(await askApproval("tool", completeMessage, undefined, isWriteProtected))) {
				return
			}

			if (isPreventFocusDisruptionEnabled) {
				startedWrite = true
				await task.diffViewProvider.saveDirectly(relPath, newContent, false, diagnosticsEnabled, writeDelayMs)
			} else {
				if (task.diffViewProvider.isEditing) {
					throw new Error("Cannot open the approved file while another edit is active.")
				}

				startedWrite = true
				task.diffViewProvider.editType = fileExists ? "modify" : "create"
				await task.diffViewProvider.open(relPath)
				task.diffViewProvider.assertEditTarget(absolutePath)
				await task.diffViewProvider.update(newContent, true)
				await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs, absolutePath)
			}

			if (relPath) {
				await task.fileContextTracker.trackFileContext(relPath, "roo_edited" as RecordSource)
			}

			task.didEditFile = true

			const message = await task.diffViewProvider.pushToolWriteResult(task, task.cwd, !fileExists)

			pushToolResult(message)

			await task.diffViewProvider.reset()

			task.processQueuedMessages()

			return
		} catch (error) {
			await handleError("writing file", error as Error)
			if (startedWrite) {
				await task.diffViewProvider.reset()
			}
			return
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"write_to_file">): Promise<void> {
		const relPath: string | undefined = block.params.path
		const newContent: string | undefined = block.params.content

		if (!relPath || newContent === undefined || !this.hasPathStabilized(relPath)) {
			return
		}

		if (!task.rooIgnoreController?.validateAccess(relPath)) {
			return
		}

		const state = await task.providerRef.deref()?.getState()
		if (experiments.isEnabled(state?.experiments ?? {}, EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION)) {
			return
		}

		const absolutePath = path.resolve(task.cwd, relPath)
		const fileExists = await fileExistsAtPath(absolutePath)

		const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false
		const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

		const sharedMessageProps: ClineSayTool = {
			tool: fileExists ? "editedExistingFile" : "newFileCreated",
			path: getReadablePath(task.cwd, relPath),
			content: newContent || "",
			isOutsideWorkspace,
			isProtected: isWriteProtected,
		}

		const partialMessage = JSON.stringify(sharedMessageProps)
		await task.ask("tool", partialMessage, block.partial).catch(() => {})
	}
}

export const writeToFileTool = new WriteToFileTool()
