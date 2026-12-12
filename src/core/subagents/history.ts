import { finishedSubagentSchema, type ClineMessage, type FinishedSubagent } from "@roo-code/types"
import { sanitizeToolUseId } from "../../utils/tool-id"
import type { ApiMessage } from "../task-persistence/apiMessages"

const resultTools = new Set(["spawn_agent", "get_agent_status", "wait_agent", "stop_agent"])

function readResults(text: string): unknown[] {
	try {
		// Approval feedback, if present, precedes the single-line JSON result.
		const result: unknown = JSON.parse(text.trimEnd().split("\n").at(-1) ?? "")
		if (Array.isArray(result)) return result
		if (result && typeof result === "object" && "agents" in result && Array.isArray(result.agents))
			return result.agents
		return [result]
	} catch {
		// A tool error or a truncated response is not a completed run.
		return []
	}
}

export function readFinishedSubagents(taskId: string, messages: ClineMessage[], history: ApiMessage[]) {
	const finished = new Map<string, FinishedSubagent>()
	// Earlier versions only kept results that the parent retrieved through a tool call.
	const calls = new Set<string>()
	for (const message of history) {
		if (!Array.isArray(message?.content)) continue
		for (const block of message.content) {
			if (!block) continue
			if (message.role === "assistant" && block.type === "tool_use" && typeof block.id === "string") {
				const id = sanitizeToolUseId(block.id)
				if (resultTools.has(block.name)) calls.add(id)
				else calls.delete(id)
			}
			if (
				message.role !== "user" ||
				block.type !== "tool_result" ||
				!calls.delete(block.tool_use_id) ||
				block.is_error
			)
				continue
			if (typeof block.content !== "string" && !Array.isArray(block.content)) continue
			const text =
				typeof block.content === "string"
					? block.content
					: block.content
							.filter((item) => item?.type === "text")
							.map((item) => item.text)
							.join("")
			if (!text) continue
			for (const item of readResults(text)) {
				const parsed = finishedSubagentSchema.safeParse(item)
				if (!parsed.success || parsed.data.parent !== taskId) continue
				const run = parsed.data
				// A status request without IDs returns only the first 256 characters.
				if ((finished.get(run.id)?.output.length ?? -1) < run.output.length) finished.set(run.id, run)
			}
		}
	}
	for (const message of messages) {
		if (!message?.subagentResult) continue
		const result = finishedSubagentSchema.safeParse(message.subagentResult)
		if (result.success && result.data.parent === taskId) finished.set(result.data.id, result.data)
	}
	return finished
}
