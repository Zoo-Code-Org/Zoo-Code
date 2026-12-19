import type { ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { BackgroundCommandManager } from "../../services/command/BackgroundCommandManager"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface StopBackgroundCommandParams {
	process_id: string
}

export class StopBackgroundCommandTool extends BaseTool<"stop_background_command"> {
	readonly name = "stop_background_command" as const

	async execute(params: StopBackgroundCommandParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { process_id } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		try {
			const cleanId = process_id?.trim()
			if (!cleanId) {
				task.consecutiveMistakeCount++
				task.recordToolError("stop_background_command")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("stop_background_command", "process_id"))
				return
			}

			const payload: ClineSayTool = {
				tool: "stopBackgroundCommand",
				processId: cleanId,
			}

			const approved = await askApproval("tool", JSON.stringify(payload))
			if (!approved) {
				return
			}

			const stopped = BackgroundCommandManager.getInstance().stop(task.taskId, cleanId)
			pushToolResult(
				formatResponse.toolResult(`Background process '${stopped.id}' stopped (status=${stopped.status}).`),
			)
		} catch (error) {
			task.recordToolError("stop_background_command")
			task.didToolFailInCurrentTurn = true
			await handleError("stopping background command", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"stop_background_command">): Promise<void> {
		const payload: ClineSayTool = {
			tool: "stopBackgroundCommand",
			processId: block.nativeArgs?.process_id ?? block.params.process_id ?? "",
		}
		await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => {})
	}
}

export const stopBackgroundCommandTool = new StopBackgroundCommandTool()
