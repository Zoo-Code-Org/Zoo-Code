import type { ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { BackgroundCommandManager } from "../../services/command/BackgroundCommandManager"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface ReadBackgroundOutputParams {
	process_id: string
	offset?: number | null
}

export class ReadBackgroundOutputTool extends BaseTool<"read_background_output"> {
	readonly name = "read_background_output" as const

	async execute(params: ReadBackgroundOutputParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { process_id, offset } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		try {
			const cleanId = process_id?.trim()
			if (!cleanId) {
				task.consecutiveMistakeCount++
				task.recordToolError("read_background_output")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("read_background_output", "process_id"))
				return
			}

			const payload: ClineSayTool = {
				tool: "readBackgroundOutput",
				processId: cleanId,
			}

			const approved = await askApproval("tool", JSON.stringify(payload))
			if (!approved) {
				return
			}

			const snap = BackgroundCommandManager.getInstance().readOutput(task.taskId, cleanId, offset)
			const header = [
				`process_id: ${snap.id}`,
				`status: ${snap.status}${snap.exitCode !== null ? ` (exitCode=${snap.exitCode})` : ""}`,
				`nextOffset: ${snap.nextOffset}`,
			].join("\n")

			pushToolResult(`${header}\n\n${snap.output || "(no output yet)"}`)
		} catch (error) {
			task.recordToolError("read_background_output")
			task.didToolFailInCurrentTurn = true
			await handleError("reading background command output", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"read_background_output">): Promise<void> {
		const payload: ClineSayTool = {
			tool: "readBackgroundOutput",
			processId: block.nativeArgs?.process_id ?? block.params.process_id ?? "",
		}
		await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => {})
	}
}

export const readBackgroundOutputTool = new ReadBackgroundOutputTool()
