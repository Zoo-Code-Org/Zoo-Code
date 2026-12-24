export const MAX_MCP_RESULT_CHARS = 100_000

export interface BoundedMcpResult {
	text: string
	truncated: boolean
	originalChars: number
	retainedChars: number
}

/**
 * Bounds MCP result text before it enters model-facing history.
 *
 * An MCP server can return a result far larger than the model context
 * window. The full text then reaches the API history, and the next
 * request or condensation fails with a provider size error (issue 648).
 * This bound keeps one result within a fixed character ceiling.
 *
 * A result at or below the ceiling passes through unchanged. A larger
 * result keeps its head and its tail. A marker states the retained and
 * the original size. The marker sits between head and tail, so both
 * ends stay readable. Cuts never split a surrogate pair.
 *
 * The ceiling must exceed the marker length. The default does by far.
 *
 * Callers push the bounded text to the model. They keep the full text
 * for the webview, so the UI payload is unchanged.
 */
export function boundMcpResultText(text: string, maxChars: number = MAX_MCP_RESULT_CHARS): BoundedMcpResult {
	const originalChars = text.length
	if (originalChars <= maxChars) {
		return { text, truncated: false, originalChars, retainedChars: originalChars }
	}

	const buildMarker = (retained: number) =>
		`\n\n[... MCP tool result truncated: showing ${retained.toLocaleString("en-US")} of ${originalChars.toLocaleString("en-US")} characters ...]`

	// The retained number inside the marker has at most as many digits as
	// the original size. Building the marker with the original size gives
	// the longest possible marker, so the final text stays within maxChars.
	const keep = Math.max(0, maxChars - buildMarker(originalChars).length)

	let head = text.slice(0, Math.ceil(keep / 2))
	let tail = text.slice(text.length - Math.floor(keep / 2))
	// Never split a surrogate pair at either cut.
	if (head.length > 0 && (head.charCodeAt(head.length - 1) & 0xfc00) === 0xd800) {
		head = head.slice(0, -1)
	}
	if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) {
		tail = tail.slice(1)
	}

	const retainedChars = head.length + tail.length
	const bounded = `${head}${buildMarker(retainedChars)}${tail}`
	return { text: bounded, truncated: true, originalChars, retainedChars }
}
