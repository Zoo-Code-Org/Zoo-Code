import type { ClineSayTool } from "@roo-code/types"

import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { continueSubagentSession, getSubagentSessionState } from "../subagents/SubagentManager"
import type { ToolUse } from "../../shared/tools"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface MessageSubagentParams {
	subagent_id: string
	message: string
	max_turns?: number | null
}

export class MessageSubagentTool extends BaseTool<"message_subagent"> {
	readonly name = "message_subagent" as const

	async execute(params: MessageSubagentParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { subagent_id, message, max_turns } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		try {
			if (!subagent_id?.trim()) {
				task.consecutiveMistakeCount++
				task.recordToolError("message_subagent")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("message_subagent", "subagent_id"))
				return
			}
			if (!message?.trim()) {
				task.consecutiveMistakeCount++
				task.recordToolError("message_subagent")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("message_subagent", "message"))
				return
			}

			const subagentId = subagent_id.trim()
			const existing = getSubagentSessionState(task.taskId, subagentId)

			const payload: ClineSayTool = {
				tool: "messageSubagent",
				subagentId,
				content: message.trim(),
				...(existing ? { subagents: [{ ...existing }] } : {}),
			}

			const approved = await askApproval("tool", JSON.stringify(payload))
			if (!approved) {
				return
			}

			const finalState = await continueSubagentSession({
				parentTask: task,
				subagentId,
				message: message.trim(),
				maxTurns: max_turns,
			})

			const lines = [
				`### Subagent: ${finalState.role} [id=${finalState.id}] (${finalState.status}, turns: ${finalState.turns}/${finalState.maxTurns})`,
			]
			if (finalState.changedFiles && finalState.changedFiles.length > 0) {
				lines.push(`Changed files:\n${finalState.changedFiles.map((f) => `- ${f}`).join("\n")}`)
			}
			if (finalState.summary) {
				lines.push(finalState.summary)
			}
			if (finalState.error) {
				lines.push(`Error: ${finalState.error}`)
			}

			pushToolResult(formatResponse.toolResult(lines.join("\n")))
		} catch (error) {
			task.recordToolError("message_subagent")
			task.didToolFailInCurrentTurn = true
			await handleError("messaging subagent", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"message_subagent">): Promise<void> {
		const payload: ClineSayTool = {
			tool: "messageSubagent",
			subagentId: block.nativeArgs?.subagent_id ?? block.params.subagent_id ?? "",
			content: block.nativeArgs?.message ?? block.params.message ?? "",
		}
		await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => {})
	}
}

export const messageSubagentTool = new MessageSubagentTool()
