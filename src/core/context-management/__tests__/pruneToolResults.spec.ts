import { describe, expect, it } from "vitest"

import type { ApiMessage } from "../../task-persistence/apiMessages"
import {
	PRUNE_KEEP_RECENT_TOOL_RESULTS,
	PRUNE_MAX_OLD_TOOL_RESULT_CHARS,
	pruneOldToolResults,
} from "../pruneToolResults"

function toolResultMessage(id: string, content: unknown, ts: number): ApiMessage {
	return {
		role: "user",
		content: [{ type: "tool_result", tool_use_id: id, content }] as never,
		ts,
	} as ApiMessage
}

describe("pruneOldToolResults", () => {
	it("bounds only older oversized tool results and keeps recent results intact", () => {
		const big = "x".repeat(PRUNE_MAX_OLD_TOOL_RESULT_CHARS + 5000)
		const messages: ApiMessage[] = []
		for (let i = 0; i < PRUNE_KEEP_RECENT_TOOL_RESULTS + 1; i++) {
			messages.push(toolResultMessage(`call_${i}`, `${i}:${big}`, i))
		}
		messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }], ts: 99 } as ApiMessage)

		const pruned = pruneOldToolResults(messages)
		const oldBlock = (pruned[0].content as Array<{ content: string }>)[0]
		expect(oldBlock.content.length).toBeLessThanOrEqual(PRUNE_MAX_OLD_TOOL_RESULT_CHARS)
		expect(oldBlock.content).toContain("characters pruned from older tool output")
		expect(oldBlock.content).toContain("0:")
		for (let i = 1; i < PRUNE_KEEP_RECENT_TOOL_RESULTS + 1; i++) {
			const block = (pruned[i].content as Array<{ content: string }>)[0]
			expect(block.content).toBe(`${i}:${big}`)
		}
		// stored history must remain untouched
		expect((messages[0].content as Array<{ content: string }>)[0].content).toBe(`0:${big}`)
	})

	it("does not duplicate markers when called again on already pruned history", () => {
		const big = "y".repeat(PRUNE_MAX_OLD_TOOL_RESULT_CHARS + 1000)
		const messages = [1, 2, 3, 4].map((i) => toolResultMessage(`call_${i}`, big, i))
		messages.push(toolResultMessage("call_5", "small", 5))

		const once = pruneOldToolResults(messages)
		const twice = pruneOldToolResults(once)
		const text = (twice[0].content as Array<{ content: string }>)[0].content
		expect(text.match(/characters pruned from older tool output/g)?.length).toBe(1)
	})

	it("supports text-only array tool-result content", () => {
		const big = "z".repeat(PRUNE_MAX_OLD_TOOL_RESULT_CHARS + 2000)
		const messages = [1, 2, 3, 4].map((i) =>
			toolResultMessage(
				`call_${i}`,
				[
					{ type: "text", text: big },
					{ type: "text", text: "tail" },
				],
				i,
			),
		)
		messages.push(toolResultMessage("call_5", "recent", 5))

		const pruned = pruneOldToolResults(messages)
		const content = (pruned[0].content as Array<{ content: string }>)[0].content
		expect(content.length).toBeLessThanOrEqual(PRUNE_MAX_OLD_TOOL_RESULT_CHARS)
	})
})
