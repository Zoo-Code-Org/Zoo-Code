import path from "path"
import fs from "fs/promises"
import * as vscode from "vscode"

import { type ClineSayTool, DEFAULT_WRITE_DELAY_MS } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { RecordSource } from "../context-tracking/FileContextTrackerTypes"
import { fileExistsAtPath } from "../../utils/fs"
import { stripLineNumbers, everyLineHasLineNumbers } from "../../integrations/misc/extract-text"
import { arePathsEqual, getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { unescapeHtmlEntities } from "../../utils/text-normalization"
import { EXPERIMENT_IDS, experiments } from "../../shared/experiments"
import { convertNewFileToUnifiedDiff, computeDiffStats, sanitizeUnifiedDiff } from "../diff/stats"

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

		const accessAllowed = task.rooIgnoreController?.validateAccess(relPath)

		if (!accessAllowed) {
			await task.say("rooignore_error", relPath)
			pushToolResult(formatResponse.rooIgnoreError(relPath))
			return
		}

		const isWriteProtected = task.rooProtectedController?.isWriteProtected(relPath) || false

		const absolutePath = path.resolve(task.cwd, relPath)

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
			task.consecutiveMistakeCount = 0

			const provider = task.providerRef.deref()
			const state = await provider?.getState()
			const diagnosticsEnabled = state?.diagnosticsEnabled ?? true
			const writeDelayMs = state?.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS
			const isPreventFocusDisruptionEnabled = experiments.isEnabled(
				state?.experiments ?? {},
				EXPERIMENT_IDS.PREVENT_FOCUS_DISRUPTION,
			)

			const fileExists = await fileExistsAtPath(absolutePath)
			const openDocument = vscode.workspace.textDocuments.find(
				(doc) => doc.uri.scheme === "file" && arePathsEqual(doc.uri.fsPath, absolutePath),
			)
			const diskContent = fileExists ? await fs.readFile(absolutePath, "utf-8") : ""
			const originalContent =
				fileExists && !isPreventFocusDisruptionEnabled && openDocument?.isDirty
					? openDocument.getText()
					: diskContent
			if (!isPreventFocusDisruptionEnabled && everyLineHasLineNumbers(newContent)) {
				newContent = stripLineNumbers(newContent)
			}
			if (
				fileExists &&
				originalContent.includes("\r\n") &&
				!originalContent.replace(/\r\n/g, "").includes("\n") &&
				!newContent.includes("\r\n")
			) {
				newContent = newContent.replace(/\r?\n/g, "\r\n")
			}

			// The chat diff is safe to show before approval. Opening the editor diff
			// can create the destination or save a dirty file-backed document.
			const unified = sanitizeUnifiedDiff(
				fileExists
					? formatResponse.createPrettyPatch(relPath, originalContent, newContent)
					: convertNewFileToUnifiedDiff(newContent, relPath),
			)
			const completeMessage = JSON.stringify({
				tool: fileExists ? "editedExistingFile" : "newFileCreated",
				path: getReadablePath(task.cwd, relPath),
				isOutsideWorkspace: isPathOutsideWorkspace(absolutePath),
				isProtected: isWriteProtected,
				content: unified,
				diffStats: computeDiffStats(unified) || undefined,
			} satisfies ClineSayTool)

			if (!(await askApproval("tool", completeMessage, undefined, isWriteProtected))) {
				return
			}

			if ((await fileExistsAtPath(absolutePath)) !== fileExists) {
				throw new Error("File existence changed while awaiting approval")
			}
			if (fileExists && (await fs.readFile(absolutePath, "utf-8")) !== diskContent) {
				throw new Error("File content changed while awaiting approval")
			}
			const currentDocument = vscode.workspace.textDocuments.find(
				(doc) => doc.uri.scheme === "file" && arePathsEqual(doc.uri.fsPath, absolutePath),
			)
			if (
				(isPreventFocusDisruptionEnabled && currentDocument?.isDirty) ||
				(!isPreventFocusDisruptionEnabled &&
					(currentDocument?.isDirty ? currentDocument.getText() : diskContent) !== originalContent)
			) {
				throw new Error("Document changed while awaiting approval")
			}

			task.diffViewProvider.editType = fileExists ? "modify" : "create"
			if (isPreventFocusDisruptionEnabled) {
				task.diffViewProvider.originalContent = originalContent
				await task.diffViewProvider.saveDirectly(relPath, newContent, false, diagnosticsEnabled, writeDelayMs)
			} else {
				await task.diffViewProvider.open(relPath)
				await task.diffViewProvider.update(newContent, true)
				task.diffViewProvider.scrollToFirstDiff()
				await task.diffViewProvider.saveChanges(diagnosticsEnabled, writeDelayMs)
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
			await task.diffViewProvider.reset()
			return
		}
	}
}

export const writeToFileTool = new WriteToFileTool()
