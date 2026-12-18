import path from "node:path"

import { Task } from "../task/Task"
import { CodeIndexManagerRegistry } from "../../services/code-index/code-index-manager-registry"
import { getWorkspacePath } from "../../utils/path"
import { fileExistsAtPath } from "../../utils/fs"
import { isPathInRoot } from "../../utils/pathUtils"
import { formatResponse } from "../prompts/responses"
import { VectorStoreSearchResult } from "../../services/code-index/interfaces"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface CodebaseSearchParams {
	query: string
	path?: string
}

export class CodebaseSearchTool extends BaseTool<"codebase_search"> {
	readonly name = "codebase_search" as const

	async execute(params: CodebaseSearchParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { askApproval, handleError, pushToolResult } = callbacks
		const { query, path: directoryPrefix } = params

		const workspacePath = task.cwd && task.cwd.trim() !== "" ? task.cwd : getWorkspacePath()

		if (!workspacePath) {
			await handleError("codebase_search", new Error("Could not determine workspace path."))
			return
		}

		if (!query) {
			task.consecutiveMistakeCount++
			task.didToolFailInCurrentTurn = true
			pushToolResult(await task.sayAndCreateMissingParamError("codebase_search", "query"))
			return
		}

		const sharedMessageProps = {
			tool: "codebaseSearch",
			query: query,
			path: directoryPrefix,
			isOutsideWorkspace: false,
		}

		const didApprove = await askApproval("tool", JSON.stringify(sharedMessageProps))
		if (!didApprove) {
			pushToolResult(formatResponse.toolDenied())
			return
		}

		task.consecutiveMistakeCount = 0

		try {
			const context = task.providerRef.deref()?.context
			if (!context) {
				throw new Error("Extension context is not available.")
			}

			const manager = CodeIndexManagerRegistry.getOrCreate(context, workspacePath)

			if (!manager) {
				throw new Error("CodeIndexManager is not available.")
			}

			// Settings defaults are not evidence that a fresh manager is explicitly disabled.
			// Initialization belongs to the manager's owner, not the search tool.
			if (!manager.isConfigurationLoaded) {
				throw new Error("Code Indexing configuration has not been loaded for this workspace.")
			}

			if (!manager.isFeatureEnabled) {
				throw new Error("Code Indexing is disabled in the settings.")
			}
			if (!manager.isFeatureConfigured) {
				throw new Error("Code Indexing is not configured (Missing OpenAI Key or Qdrant URL).")
			}
			if (!manager.isInitialized) {
				throw new Error("Code Indexing is not initialized for this workspace.")
			}

			const searchResults: VectorStoreSearchResult[] = await manager.searchIndex(query, directoryPrefix)

			if (!searchResults || searchResults.length === 0) {
				pushToolResult(`No relevant code snippets found for the query: "${query}"`)
				return
			}

			const root = path.resolve(workspacePath)
			const exists = new Map<string, Promise<boolean>>()
			const candidates = await Promise.all(
				searchResults.map(async ({ payload, score }) => {
					if (!payload || typeof payload.filePath !== "string" || !payload.filePath) return
					const absolute = path.resolve(root, payload.filePath)
					if (absolute === root || !isPathInRoot(root, absolute)) return
					let available = exists.get(absolute)
					if (!available) {
						available = fileExistsAtPath(absolute)
						exists.set(absolute, available)
					}
					if (!(await available)) return
					return { absolute, payload, score }
				}),
			)
			const results = candidates.flatMap((candidate) => {
				if (!candidate || !task.rooIgnoreController?.validateAccess(candidate.absolute)) return []
				const { absolute, payload, score } = candidate
				return [
					{
						filePath: path.relative(root, absolute).split(path.sep).join("/"),
						score,
						startLine: payload.startLine,
						endLine: payload.endLine,
						codeChunk: payload.codeChunk.trim(),
					},
				]
			})
			const jsonResult = { query, results }

			const payload = { tool: "codebaseSearch", content: jsonResult }
			await task.say("codebase_search_result", JSON.stringify(payload))

			const output = `Query: ${query}
Results:

${jsonResult.results
	.map(
		(result) => `File path: ${result.filePath}
Score: ${result.score}
Lines: ${result.startLine}-${result.endLine}
Code Chunk: ${result.codeChunk}
`,
	)
	.join("\n")}`

			pushToolResult(output)
		} catch (error: any) {
			await handleError("codebase_search", error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"codebase_search">): Promise<void> {
		const query: string | undefined = block.params.query
		const directoryPrefix: string | undefined = block.params.path

		const sharedMessageProps = {
			tool: "codebaseSearch",
			query: query,
			path: directoryPrefix,
			isOutsideWorkspace: false,
		}

		await task.ask("tool", JSON.stringify(sharedMessageProps), block.partial).catch(() => {})
	}
}

export const codebaseSearchTool = new CodebaseSearchTool()
