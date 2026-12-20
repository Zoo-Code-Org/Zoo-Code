import type { ClineMessage } from "@roo-code/types"

import { buildPromptEntries, findCurrentPromptIndex, type PromptFeedItem } from "../components/chat/utils/promptEntries"

function msg(overrides: Partial<ClineMessage>): ClineMessage {
	return {
		type: "say",
		say: "text",
		ts: Date.now(),
		partial: false,
		text: "",
		...overrides,
	} as ClineMessage
}

describe("buildPromptEntries", () => {
	it("returns empty for an empty feed", () => {
		expect(buildPromptEntries([])).toEqual([])
	})

	it("collects task and user_feedback prompts with feed indexes and reply subtitles", () => {
		const feed: PromptFeedItem[] = [
			msg({ say: "task", ts: 1, text: "Fix the login bug\nsecond line" }),
			msg({ say: "text", ts: 2, text: "Looking at the auth code" }),
			msg({ say: "user_feedback", ts: 3, text: "Now also update tests" }),
			msg({ say: "completion_result", ts: 4, text: JSON.stringify({ result: "All tests pass\nDetails here" }) }),
		]

		const entries = buildPromptEntries(feed)

		expect(entries).toHaveLength(2)
		expect(entries[0]).toMatchObject({ ts: 1, feedIndex: 0, title: "Fix the login bug", subtitle: "Looking at the auth code" })
		expect(entries[1]).toMatchObject({ ts: 3, feedIndex: 2, title: "Now also update tests", subtitle: "All tests pass" })
	})

	it("maps prompts inside step groups to the group feed index and skips synthetic items", () => {
		const group = {
			kind: "step_group" as const,
			ts: 10,
			endTs: 12,
			type: "say" as const,
			isActive: false,
			messages: [
				msg({ say: "task", ts: 11, text: "First prompt" }),
				msg({ say: "text", ts: 12, text: "First reply" }),
			],
		} as unknown as Extract<PromptFeedItem, { kind: "step_group" }>

		const feed: PromptFeedItem[] = [
			group,
			{ kind: "file_changes", ts: 20 },
			msg({ say: "user_feedback", ts: 21, text: "Second prompt" }),
		]

		const entries = buildPromptEntries(feed)

		expect(entries).toHaveLength(2)
		expect(entries[0]).toMatchObject({ feedIndex: 0, title: "First prompt", subtitle: "First reply" })
		expect(entries[1]).toMatchObject({ feedIndex: 2, title: "Second prompt" })
	})

	it("falls back to an ellipsis title for an empty prompt", () => {
		const entries = buildPromptEntries([msg({ say: "task", ts: 1, text: "   " })])
		expect(entries[0].title).toBe("…")
	})
})

describe("findCurrentPromptIndex", () => {
	const entries = [
		{ ts: 1, feedIndex: 0, title: "a", subtitle: "" },
		{ ts: 2, feedIndex: 5, title: "b", subtitle: "" },
		{ ts: 3, feedIndex: 9, title: "c", subtitle: "" },
	]

	it("returns -1 before the first prompt", () => {
		expect(findCurrentPromptIndex(entries, -1)).toBe(-1)
	})

	it("returns the nearest prompt at or above the viewport", () => {
		expect(findCurrentPromptIndex(entries, 0)).toBe(0)
		expect(findCurrentPromptIndex(entries, 4)).toBe(0)
		expect(findCurrentPromptIndex(entries, 5)).toBe(1)
		expect(findCurrentPromptIndex(entries, 100)).toBe(2)
	})
})
