import * as path from "path"

import { type ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { listFiles } from "../../services/glob/list-files"
import { getReadablePath } from "../../utils/path"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"
import { approvedReadRoot, isOutsideLocalWorkspace } from "./readRootPolicy"

interface ListFilesParams {
	path: string
	recursive?: boolean
}

export class ListFilesTool extends BaseTool<"list_files"> {
	readonly name = "list_files" as const

	async execute(params: ListFilesParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { path: relDirPath, recursive } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		try {
			if (!relDirPath) {
				task.consecutiveMistakeCount++
				task.recordToolError("list_files")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("list_files", "path"))
				return
			}

			task.consecutiveMistakeCount = 0

			const requestedPath = path.resolve(task.cwd, relDirPath)
			const isOutsideWorkspace = isOutsideLocalWorkspace(requestedPath)
			const message: ClineSayTool = {
				tool: !recursive ? "listFilesTopLevel" : "listFilesRecursive",
				path: isOutsideWorkspace ? requestedPath.toPosix() : getReadablePath(task.cwd, relDirPath),
				isOutsideWorkspace,
			}

			if (!(await askApproval("tool", JSON.stringify(message)))) {
				return
			}

			await approvedReadRoot(task, requestedPath, !isOutsideWorkspace)
			const ignoreController = task.rooIgnoreController
			if (!ignoreController) {
				throw new Error("The .rooignore policy is not available.")
			}
			await ignoreController.waitForInitialLoad()
			const [files, didHitLimit] = await listFiles(requestedPath, recursive || false, 200, false, requestedPath, {
				ignoreRipgrepConfig: true,
			})
			const { showRooIgnoredFiles = false } = (await task.providerRef.deref()?.getState()) ?? {}

			const result = formatResponse.formatFilesList(
				requestedPath,
				files,
				didHitLimit,
				ignoreController,
				showRooIgnoredFiles,
				task.rooProtectedController,
			)

			await task.say("tool", JSON.stringify({ ...message, content: result } satisfies ClineSayTool))
			pushToolResult(result)
		} catch (error) {
			await handleError("listing files", error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"list_files">): Promise<void> {
		const relDirPath: string | undefined = block.params.path
		const recursiveRaw: string | undefined = block.params.recursive
		const recursive = recursiveRaw?.toLowerCase() === "true"

		const absolutePath = relDirPath ? path.resolve(task.cwd, relDirPath) : task.cwd
		const isOutsideWorkspace = isPathOutsideWorkspace(absolutePath)

		const sharedMessageProps: ClineSayTool = {
			tool: !recursive ? "listFilesTopLevel" : "listFilesRecursive",
			path: getReadablePath(task.cwd, relDirPath ?? ""),
			isOutsideWorkspace,
		}

		const partialMessage = JSON.stringify(sharedMessageProps)
		await task.ask("tool", partialMessage, block.partial).catch(() => {})
	}
}

export const listFilesTool = new ListFilesTool()
