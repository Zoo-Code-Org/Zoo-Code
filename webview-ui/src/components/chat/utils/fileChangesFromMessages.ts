import type { ClineMessage, ClineSayTool } from "@roo-code/types"
import { safeJsonParse } from "@roo/core"

/** File-edit tool names from ClineSayTool["tool"] (packages/types). */
const FILE_EDIT_TOOLS = new Set<string>([
	"editedExistingFile",
	"appliedDiff",
	"newFileCreated",
	"insertContent",
	"searchAndReplace",
	"search_and_replace",
	"search_replace",
	"edit",
	"edit_file",
	"apply_patch",
	"apply_diff",
])

export interface FileChangeEntry {
	path: string
	diff: string
	action: "created" | "edited"
	diffStats?: { added: number; removed: number }
	/** Original file content before first edit (for merged diff display) */
	originalContent?: string
	/** Identity of the message this entry comes from; used to request `originalContent` when the extension omitted it */
	ts: number
	messageId?: string
	/** True when the edit has an original (inline, or omitted by the extension and requestable by `ts`) */
	hasOriginalContent: boolean
}

/**
 * Derives a list of file changes from clineMessages.
 *
 * Includes:
 * - type "say" + say "tool" (applied tool results, if any are ever pushed that way)
 * - type "ask" + ask "tool" (tool approval messages; after approval the message stays as ask, so this is where file edits appear in the UI)
 *
 * By default only the latest agent turn is scanned: a turn starts at the task's first
 * message or at any user feedback, and ends before the next one. Pass `allTurns: true`
 * to aggregate the whole task.
 */
export function fileChangesFromMessages(messages: ClineMessage[] | undefined): FileChangeEntry[] {
	if (!messages?.length) return []

	// The last user turn boundary: everything after it belongs to the agent's current run.
	{
		let turnStart = 0
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i]
			const isUserTurn =
				(msg.type === "say" &&
					(msg.say === "task" || msg.say === "user_feedback" || msg.say === "user_feedback_diff")) ||
				(msg.type === "ask" && msg.ask === "followup" && msg.isAnswered)
			if (isUserTurn) {
				turnStart = i
			}
		}
		messages = messages.slice(turnStart)
	}

	const entries: FileChangeEntry[] = []

	for (const msg of messages) {
		// Tool payload can be in say "tool" (rare) or ask "tool" (how file edits are stored after approval)
		const isSayTool = msg.type === "say" && msg.say === "tool"
		const isAskTool = msg.type === "ask" && msg.ask === "tool"
		if ((!isSayTool && !isAskTool) || !msg.text || msg.partial) continue
		// Only include ask "tool" file edits that the user (or auto-approval) has approved
		if (isAskTool && !msg.isAnswered) continue

		const tool = safeJsonParse<ClineSayTool>(msg.text)
		if (!tool || !FILE_EDIT_TOOLS.has(tool.tool as string)) continue

		// Batch diffs
		if (tool.batchDiffs && Array.isArray(tool.batchDiffs)) {
			for (const file of tool.batchDiffs) {
				if (!file.path) continue
				const content = file.content ?? file.diffs?.map((d) => d.content).join("\n") ?? ""
				if (content) {
					entries.push({
						path: file.path,
						diff: content,
						action: tool.tool === "newFileCreated" ? "created" : "edited",
						diffStats: file.diffStats,
						ts: msg.ts,
						messageId: msg.messageId,
						hasOriginalContent: false,
					})
				}
			}
			continue
		}

		// Single file
		if (!tool.path) continue
		const diff = tool.diff ?? tool.content ?? ""
		if (diff) {
			entries.push({
				path: tool.path,
				diff,
				action: tool.tool === "newFileCreated" ? "created" : "edited",
				diffStats: tool.diffStats,
				originalContent: tool.originalContent,
				ts: msg.ts,
				messageId: msg.messageId,
				hasOriginalContent: tool.originalContent !== undefined || (tool.originalContentLength ?? 0) > 0,
			})
		}
	}

	return entries
}
