import type { ClineMessage, ClineSayTool } from "@roo-code/types"

const resultTools = new Set<ClineSayTool["tool"]>(["listFilesTopLevel", "listFilesRecursive", "searchFiles"])

function parseTool(message: ClineMessage): ClineSayTool | undefined {
	try {
		return JSON.parse(message.text ?? "") as ClineSayTool
	} catch {
		return undefined
	}
}

/** Show a completed read in its approval row when the host sends its result next. */
export function mergeReadToolResults(messages: ClineMessage[]): ClineMessage[] {
	const merged: ClineMessage[] = []
	for (const message of messages) {
		const result = message.type === "say" && message.say === "tool" ? parseTool(message) : undefined
		let requestIndex = merged.length - 1
		while (
			requestIndex >= 0 &&
			merged[requestIndex].type === "say" &&
			merged[requestIndex].say === "user_feedback"
		) {
			requestIndex--
		}
		const previous = merged[requestIndex]
		const request = previous?.type === "ask" && previous.ask === "tool" ? parseTool(previous) : undefined
		if (
			result &&
			previous &&
			request &&
			resultTools.has(result.tool) &&
			result.tool === request.tool &&
			result.path === request.path &&
			result.regex === request.regex &&
			result.content !== undefined
		) {
			merged[requestIndex] = {
				...previous,
				type: "say",
				ask: undefined,
				say: "tool",
				isAnswered: true,
				text: JSON.stringify({ ...request, content: result.content }),
			}
			continue
		}
		merged.push(message)
	}
	return merged
}
