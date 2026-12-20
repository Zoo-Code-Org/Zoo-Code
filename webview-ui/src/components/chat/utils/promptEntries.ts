import type { ClineMessage } from "@roo-code/types"

import { isStepGroupItem, isTodoChecklistItem, type ChatDisplayItem } from "@src/utils/stepGrouping"

/** Synthetic feed row inserted by ChatView for the file-changes panel. */
export interface FileChangesFeedItemLike {
	kind: "file_changes"
	ts: number
}

export type PromptFeedItem = ChatDisplayItem | FileChangesFeedItemLike

export interface PromptEntry {
	/** Message timestamp — also the React key in the chat feed. */
	ts: number
	/** Index into the virtualized feed (`feedItems`), used for scrollToIndex. */
	feedIndex: number
	/** First line of the user's prompt. */
	title: string
	/** First line of the assistant reply that followed this prompt, if any. */
	subtitle: string
}

const isFileChangesItem = (item: PromptFeedItem): item is FileChangesFeedItemLike =>
	"kind" in item && item.kind === "file_changes"

const isUserPromptMessage = (msg: ClineMessage): boolean =>
	msg.type === "say" && (msg.say === "task" || msg.say === "user_feedback" || msg.say === "user_feedback_diff")

function firstLine(text: string | undefined): string {
	if (!text) {
		return ""
	}
	const trimmed = text.trim()
	if (!trimmed) {
		return ""
	}
	// completion_result payloads are JSON ({ result, ... }); show the result text.
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as { result?: unknown }
			if (typeof parsed.result === "string" && parsed.result.trim()) {
				return parsed.result.trim().split("\n")[0].trim()
			}
		} catch {
			// Not JSON after all — fall through to the raw first line.
		}
	}
	return trimmed.split("\n")[0].trim()
}

function replySubtitle(msg: ClineMessage): string {
	if (msg.type === "say" && (msg.say === "text" || msg.say === "completion_result")) {
		return firstLine(msg.text)
	}
	if (msg.type === "ask" && msg.ask === "completion_result") {
		return firstLine(msg.text)
	}
	return ""
}

/**
 * Flatten the feed into messages tagged with their feed index, then pick out
 * every user prompt (initial task + follow-ups) with a one-line preview of
 * the reply that followed it.
 */
export function buildPromptEntries(feedItems: readonly PromptFeedItem[]): PromptEntry[] {
	const flat: { msg: ClineMessage; feedIndex: number }[] = []
	for (let feedIndex = 0; feedIndex < feedItems.length; feedIndex++) {
		const item = feedItems[feedIndex]
		if (isFileChangesItem(item) || isTodoChecklistItem(item)) {
			continue
		}
		if (isStepGroupItem(item)) {
			for (const msg of item.messages) {
				flat.push({ msg, feedIndex })
			}
		} else {
			flat.push({ msg: item, feedIndex })
		}
	}

	const entries: PromptEntry[] = []
	for (let i = 0; i < flat.length; i++) {
		const { msg, feedIndex } = flat[i]
		if (!isUserPromptMessage(msg)) {
			continue
		}
		let subtitle = ""
		for (let j = i + 1; j < flat.length && !isUserPromptMessage(flat[j].msg); j++) {
			subtitle = replySubtitle(flat[j].msg)
			if (subtitle) {
				break
			}
		}
		entries.push({
			ts: msg.ts,
			feedIndex,
			title: firstLine(msg.text) || "…",
			subtitle,
		})
	}
	return entries
}

/** Index of the prompt whose row is nearest above (or at) the first visible feed row. */
export function findCurrentPromptIndex(entries: readonly PromptEntry[], firstVisibleFeedIndex: number): number {
	let current = -1
	for (let i = 0; i < entries.length; i++) {
		if (entries[i].feedIndex <= firstVisibleFeedIndex) {
			current = i
		} else {
			break
		}
	}
	return current
}
