import type { Anthropic } from "@anthropic-ai/sdk"

import type { ApiMessage } from "../task-persistence/apiMessages"

export const PRUNE_KEEP_RECENT_TOOL_RESULTS = 4
export const PRUNE_MAX_OLD_TOOL_RESULT_CHARS = 6000

function trimToolOutput(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text
	}
	const marker = (removed: number) =>
		`\n\n[... ${removed.toLocaleString("en-US")} characters pruned from older tool output; re-read the file or rerun the command if needed ...]\n\n`
	const keep = Math.max(0, maxChars - marker(text.length).length)
	let head = text.slice(0, Math.ceil(keep / 2))
	let tail = text.slice(text.length - Math.floor(keep / 2))
	if (head.length > 0 && (head.charCodeAt(head.length - 1) & 0xfc00) === 0xd800) {
		head = head.slice(0, -1)
	}
	if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) {
		tail = tail.slice(1)
	}
	return `${head}${marker(text.length - head.length - tail.length)}${tail}`
}

type ToolResultBlock = Anthropic.Messages.ToolResultBlockParam
type ContentBlock = Anthropic.Messages.ContentBlockParam

/**
 * Creates an API-only history view with the oldest tool results bounded in size.
 * The newest tool results stay byte-for-byte intact so the agent can keep working
 * with what it just read; stored task history is never mutated.
 */
export function pruneOldToolResults(
	messages: ApiMessage[],
	options: { keepRecent?: number; maxChars?: number } = {},
): ApiMessage[] {
	const keepRecent = Math.max(0, options.keepRecent ?? PRUNE_KEEP_RECENT_TOOL_RESULTS)
	const maxChars = Math.max(256, options.maxChars ?? PRUNE_MAX_OLD_TOOL_RESULT_CHARS)
	const toPrune = new Set<ToolResultBlock>()
	let seen = 0

	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (message.role !== "user" || !Array.isArray(message.content)) {
			continue
		}
		for (const block of message.content) {
			if (block.type !== "tool_result") {
				continue
			}
			seen++
			if (seen > keepRecent) {
				toPrune.add(block)
			}
		}
	}

	if (toPrune.size === 0) {
		return messages
	}

	let changed = false
	const pruned = messages.map((message): ApiMessage => {
		if (message.role !== "user" || !Array.isArray(message.content)) {
			return message
		}
		let messageChanged = false
		const content = message.content.map((block): ContentBlock => {
			if (block.type !== "tool_result" || !toPrune.has(block)) {
				return block
			}
			const raw = block.content
			if (typeof raw === "string") {
				if (raw.length <= maxChars) {
					return block
				}
				messageChanged = true
				return { ...block, content: trimToolOutput(raw, maxChars) }
			}
			if (Array.isArray(raw) && raw.every((part) => part.type === "text")) {
				const text = raw.map((part) => (part as Anthropic.Messages.TextBlockParam).text ?? "").join("\n")
				if (text.length <= maxChars) {
					return block
				}
				messageChanged = true
				return { ...block, content: trimToolOutput(text, maxChars) }
			}
			return block
		})
		if (!messageChanged) {
			return message
		}
		changed = true
		return { ...message, content }
	})

	return changed ? pruned : messages
}
