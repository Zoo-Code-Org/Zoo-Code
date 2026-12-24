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
		const previous = merged.at(-1)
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
			merged[merged.length - 1] = {
				...previous,
				isAnswered: true,
				text: JSON.stringify({ ...request, content: result.content }),
			}
			continue
		}
		merged.push(message)
	}
	return merged
}
