import type Anthropic from "@anthropic-ai/sdk"

/**
 * Shared input-budget math for condensing requests.
 *
 * summarizeConversation (src/core/condense/index.ts) asks the handler for its
 * input overage and trims tool-result text until the request fits. Handlers
 * that do not implement measureInputOverageChars report no overage, so the
 * summarizer request carries raw tool-result payloads — local OpenAI-compatible
 * endpoints reject such a request with HTTP 400 (issue 718).
 */

// Text trimming uses 3 chars/token rather than ~4 for token-dense code and logs.
export const CONDENSE_BUDGET_CHARS_PER_TOKEN = 3

/**
 * Fraction of the context window the entire condense input (system prompt + tool
 * schemas + conversation) may occupy. The remaining headroom absorbs char/token
 * estimation variance and the output the endpoint reserves.
 */
export const CONDENSE_INPUT_BUDGET_FRACTION = 0.8

// Approximate placeholder length; the text-only budget does not measure native image tokens.
const IMAGE_PLACEHOLDER_CHARS = 64

export function readToolResultText(block: Anthropic.Messages.ContentBlockParam): string | undefined {
	if (!block || (block as { type?: string }).type !== "tool_result") {
		return undefined
	}
	const content = (block as Anthropic.Messages.ToolResultBlockParam).content
	if (typeof content === "string") {
		return content
	}
	if (Array.isArray(content)) {
		return content
			.filter((part): part is Anthropic.Messages.TextBlockParam => (part as { type?: string })?.type === "text")
			.map((part) => part.text ?? "")
			.join("")
	}
	return undefined
}

function estimateContentChars(content: Anthropic.Messages.MessageParam["content"]): number {
	if (typeof content === "string") {
		return content.length
	}
	if (!Array.isArray(content)) {
		return 0
	}
	let total = 0
	for (const block of content) {
		const type = (block as { type?: string })?.type
		if (type === "text") {
			total += (block as Anthropic.Messages.TextBlockParam).text?.length ?? 0
		} else if (type === "tool_result") {
			total += readToolResultText(block)?.length ?? 0
		} else if (type === "tool_use") {
			total += JSON.stringify((block as Anthropic.Messages.ToolUseBlockParam).input ?? {}).length
		} else if (type === "image") {
			total += IMAGE_PLACEHOLDER_CHARS
		}
	}
	return total
}

/**
 * Estimated character cost of a whole conversation, using the same accounting
 * as truncation.
 */
export function estimateMessagesChars(messages: Anthropic.Messages.MessageParam[]): number {
	return messages.reduce((sum, message) => sum + estimateContentChars(message.content), 0)
}

/**
 * Character budget for a condense request: a fraction of the usable window
 * (context minus reserved output) minus the system prompt and tool schemas.
 */
export function computeCondenseInputBudgetChars(
	contextWindowTokens: number,
	systemPromptChars: number,
	toolSchemaChars: number,
): number {
	return (
		contextWindowTokens * CONDENSE_INPUT_BUDGET_FRACTION * CONDENSE_BUDGET_CHARS_PER_TOKEN -
		systemPromptChars -
		toolSchemaChars
	)
}
