import { Anthropic } from "@anthropic-ai/sdk"

/**
 * Stable partition of a user message's content that moves every tool_result
 * block to the front, preserving the relative order inside each group.
 *
 * The Anthropic API rejects a user turn whose tool_result blocks are split by
 * other content ("tool_use ids were found without tool_result blocks
 * immediately after"). Content replayed from an older persisted task history
 * (issue 1259) or concatenated from consecutive user messages
 * (mergeConsecutiveApiMessages) can carry that interleaving. This repair runs
 * at request-shaping time only and never mutates the stored history.
 */
export function hoistToolResultsToFront(
	content: Anthropic.Messages.ContentBlockParam[],
): Anthropic.Messages.ContentBlockParam[] {
	const results = content.filter((block) => block.type === "tool_result")

	// Already ordered (no results, or nothing but results): keep the array.
	if (results.length === 0 || results.length === content.length) {
		return content
	}

	const others = content.filter((block) => block.type !== "tool_result")
	return [...results, ...others]
}
