import { Anthropic } from "@anthropic-ai/sdk"

/**
 * A message in the shaped request history. Assistant and user messages carry a
 * role; standalone reasoning items do not and pass through untouched.
 */
type RolelessReasoningItem = {
	type: "reasoning"
	encrypted_content: string
	id?: string
	summary?: unknown[]
}

export type WireHistoryMessage = Anthropic.Messages.MessageParam | RolelessReasoningItem

/**
 * Copy sent for a tool call that never completed. Same copy that
 * validateAndFixToolResultIds uses on the live save path.
 */
const INTERRUPTED_TOOL_RESULT = "Tool execution was interrupted before completion."

function isToolUseBlock(block: unknown): block is Anthropic.ToolUseBlockParam {
	if (typeof block !== "object" || block === null) {
		return false
	}
	const candidate = block as { type?: unknown; id?: unknown }
	return candidate.type === "tool_use" && typeof candidate.id === "string"
}

function isToolResultBlock(block: unknown): block is Anthropic.ToolResultBlockParam {
	if (typeof block !== "object" || block === null) {
		return false
	}
	const candidate = block as { type?: unknown; tool_use_id?: unknown }
	return candidate.type === "tool_result" && typeof candidate.tool_use_id === "string"
}

function contentBlocks(content: unknown): unknown[] {
	return Array.isArray(content) ? content : []
}

function hasRole(message: WireHistoryMessage): message is Anthropic.Messages.MessageParam {
	return "role" in message
}

/**
 * Restores the message-history contract in the SENT copy of the history:
 * every tool_use id of an assistant turn must have a tool_result block in the
 * next user turn, or Anthropic-compatible upstreams reject the whole request
 * with a 400 ("tool_use ids were found without tool_result blocks").
 *
 * A crash or reload between the assistant-turn save and the user-turn save
 * persists the uncovered shape, and replayed histories never pass through the
 * live save-path validation, so the gap must be repaired at request shaping.
 *
 * Request-shaping only: stored histories are never rewritten. In a repaired
 * turn every tool_result block precedes every non-result block: injected
 * results first, then held results, then other blocks, each group in
 * original relative order. See docs/architecture/tla/ToolResultPresence.tla.
 */
export function ensureToolResultCoverage(messages: WireHistoryMessage[]): WireHistoryMessage[] {
	const shaped = [...messages]

	for (let i = 0; i < shaped.length; i++) {
		const message = shaped[i]
		if (!hasRole(message) || message.role !== "assistant") {
			continue
		}
		const toolUseIds = contentBlocks(message.content)
			.filter(isToolUseBlock)
			.map((block) => block.id)
		if (toolUseIds.length === 0) {
			continue
		}
		// Skip role-less reasoning items: the contract binds the next real turn.
		let nextIndex = i + 1
		while (nextIndex < shaped.length && !hasRole(shaped[nextIndex])) {
			nextIndex++
		}
		if (nextIndex >= shaped.length) {
			continue
		}
		const next = shaped[nextIndex]
		if (!hasRole(next) || next.role !== "user") {
			continue
		}
		const held = new Set(
			contentBlocks(next.content)
				.filter(isToolResultBlock)
				.map((block) => block.tool_use_id),
		)
		const missing = [...new Set(toolUseIds.filter((id) => !held.has(id)))]
		if (missing.length === 0) {
			continue
		}
		// Marked as errors so a replayed interruption is not misread as a
		// completed call. Same marker as the resume path's synthetic results.
		const injected: Anthropic.ToolResultBlockParam[] = missing.map((id) => ({
			type: "tool_result",
			tool_use_id: id,
			content: INTERRUPTED_TOOL_RESULT,
			is_error: true,
		}))
		if (Array.isArray(next.content)) {
			// Results must lead: injected, then held results, then other blocks.
			const blocks = next.content
			const heldResults = blocks.filter(isToolResultBlock)
			const otherBlocks = blocks.filter((block) => !isToolResultBlock(block))
			shaped[nextIndex] = { ...next, content: [...injected, ...heldResults, ...otherBlocks] }
		} else if (typeof next.content === "string") {
			// A string turn cannot carry results; lift it to blocks and keep the text.
			shaped[nextIndex] = { ...next, content: [...injected, { type: "text", text: next.content }] }
		} else {
			shaped[nextIndex] = { ...next, content: injected }
		}
	}

	return shaped
}
