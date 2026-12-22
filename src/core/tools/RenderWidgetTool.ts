import type { ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

const MAX_HTML_CHARS = 64 * 1024
const MIN_HEIGHT = 120
const MAX_HEIGHT = 640
const DEFAULT_HEIGHT = 300

interface RenderWidgetParams {
	title: string
	html: string
	height?: number | null
}

function clampHeight(raw?: number | null): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		return DEFAULT_HEIGHT
	}
	return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.floor(raw)))
}

export class RenderWidgetTool extends BaseTool<"render_widget"> {
	readonly name = "render_widget" as const

	async execute(params: RenderWidgetParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { title, html, height } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		try {
			const cleanTitle = title?.trim()
			const cleanHtml = html?.trim()

			if (!cleanTitle) {
				task.consecutiveMistakeCount++
				task.recordToolError("render_widget")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("render_widget", "title"))
				return
			}
			if (!cleanHtml) {
				task.consecutiveMistakeCount++
				task.recordToolError("render_widget")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("render_widget", "html"))
				return
			}
			if (cleanHtml.length > MAX_HTML_CHARS) {
				task.recordToolError("render_widget")
				task.didToolFailInCurrentTurn = true
				pushToolResult(
					formatResponse.toolError(`Widget HTML exceeds maximum allowed size (${MAX_HTML_CHARS} chars).`),
				)
				return
			}

			task.consecutiveMistakeCount = 0

			const payload: ClineSayTool = {
				tool: "renderWidget",
				planTitle: cleanTitle,
				content: cleanHtml,
				widgetHeight: clampHeight(height),
			}

			const approved = await askApproval("tool", JSON.stringify(payload))
			if (!approved) {
				return
			}

			pushToolResult(`Rendered interactive widget "${cleanTitle}" cleanly in chat.`)
		} catch (error) {
			task.recordToolError("render_widget")
			task.didToolFailInCurrentTurn = true
			await handleError("rendering interactive widget", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"render_widget">): Promise<void> {
		const payload: ClineSayTool = {
			tool: "renderWidget",
			planTitle: block.nativeArgs?.title ?? block.params.title ?? "",
			content: block.nativeArgs?.html ?? block.params.html ?? "",
			widgetHeight: clampHeight(block.nativeArgs?.height ?? undefined),
		}
		await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => {})
	}
}

export const renderWidgetTool = new RenderWidgetTool()
