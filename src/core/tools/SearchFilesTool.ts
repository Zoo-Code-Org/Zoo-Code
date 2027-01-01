import path from "path"

import { type ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { getReadablePath } from "../../utils/path"
import { regexSearchFiles } from "../../services/ripgrep"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"
import { approvedReadRoot, isOutsideLocalWorkspace } from "./readRootPolicy"

interface SearchFilesParams {
	path: string
	regex: string
	file_pattern?: string | null
}

export class SearchFilesTool extends BaseTool<"search_files"> {
	readonly name = "search_files" as const

	async execute(params: SearchFilesParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { askApproval, handleError, pushToolResult } = callbacks

		const relDirPath = params.path
		const regex = params.regex
		const filePattern = params.file_pattern || undefined

		if (!relDirPath) {
			task.consecutiveMistakeCount++
			task.recordToolError("search_files")
			task.didToolFailInCurrentTurn = true
			pushToolResult(await task.sayAndCreateMissingParamError("search_files", "path"))
			return
		}

		if (!regex) {
			task.consecutiveMistakeCount++
			task.recordToolError("search_files")
			task.didToolFailInCurrentTurn = true
			pushToolResult(await task.sayAndCreateMissingParamError("search_files", "regex"))
			return
		}

		task.consecutiveMistakeCount = 0

		try {
			const requestedPath = path.resolve(task.cwd, relDirPath)
			const isOutsideWorkspace = isOutsideLocalWorkspace(requestedPath)
			const sharedMessageProps: ClineSayTool = {
				tool: "searchFiles",
				path: isOutsideWorkspace ? requestedPath.toPosix() : getReadablePath(task.cwd, relDirPath),
				regex,
				filePattern,
				isOutsideWorkspace,
			}
			const didApprove = await askApproval("tool", JSON.stringify({ ...sharedMessageProps, content: "" }))
			if (!didApprove) {
				return
			}

			await approvedReadRoot(task, requestedPath, !isOutsideWorkspace)
			const ignoreController = task.rooIgnoreController
			if (!ignoreController) {
				throw new Error("The .rooignore policy is not available.")
			}
			await ignoreController.waitForInitialLoad()
			// Preserve the requested name for result paths and .rooignore rules.
			const results = await regexSearchFiles(task.cwd, requestedPath, regex, filePattern, ignoreController)

			await task.say("tool", JSON.stringify({ ...sharedMessageProps, content: results } satisfies ClineSayTool))
			pushToolResult(results)
		} catch (error) {
			await handleError("searching files", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"search_files">): Promise<void> {
		const relDirPath = block.params.path
		const regex = block.params.regex
		const filePattern = block.params.file_pattern

		// This streaming preview does not authorize or run a search.
		const absolutePath = relDirPath ? path.resolve(task.cwd, relDirPath) : task.cwd
		const isOutsideWorkspace = isOutsideLocalWorkspace(absolutePath)

		const sharedMessageProps: ClineSayTool = {
			tool: "searchFiles",
			path: getReadablePath(task.cwd, relDirPath ?? ""),
			regex: regex ?? "",
			filePattern: filePattern ?? "",
			isOutsideWorkspace,
		}

		const partialMessage = JSON.stringify({ ...sharedMessageProps, content: "" } satisfies ClineSayTool)
		await task.ask("tool", partialMessage, block.partial).catch(() => {})
	}
}

export const searchFilesTool = new SearchFilesTool()
