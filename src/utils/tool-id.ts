import * as crypto from "crypto"

/**
 * OpenAI Responses API maximum length for call_id field.
 * This limit applies to both function_call and function_call_output items.
 */
export const OPENAI_CALL_ID_MAX_LENGTH = 64

/**
 * Sanitize a tool_use ID to match API validation pattern: ^[a-zA-Z0-9_-]+$
 *
 * The map must be injective (LIFE-GAP-038): a raw id and its tool_result
 * pair through this one function, so two distinct raw ids must never
 * share one canonical id. Replacing each bad byte with "_" is lossy:
 * "call:a", "call/a", and "call_a" all become "call_a". History then
 * keeps one call while execution keeps both, and a settlement for one
 * raw call can clear another call's staged pending action.
 *
 * Each bad byte is escaped instead. "_" first becomes "__", so the
 * marker can never be forged by the input. One bad byte then becomes
 * "_x" plus four hex digits of its UTF-16 code unit. Replacing per code
 * unit keeps surrogate pairs apart, so the map stays injective over
 * every string. Valid ids pass through unchanged, so stored histories
 * with valid ids keep their ids. One bad code unit becomes "_x" plus
 * four hex digits, so the escape width is fixed and cannot overlap
 * the next encoded unit.
 */
export function sanitizeToolUseId(id: string): string {
	let result = ""
	for (let i = 0; i < id.length; i++) {
		const ch = id[i]
		if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "-") {
			result += ch
		} else if (ch === "_") {
			result += "__"
		} else {
			result += `_x${id.charCodeAt(i).toString(16).padStart(4, "0")}`
		}
	}
	return result
}

/**
 * Truncate a call_id to fit within OpenAI's 64-character limit.
 * Uses a hash suffix to maintain uniqueness when truncation is needed.
 *
 * @param id - The original call_id
 * @param maxLength - Maximum length (defaults to OpenAI's 64-char limit)
 * @returns The truncated ID, or original if already within limits
 */
export function truncateOpenAiCallId(id: string, maxLength: number = OPENAI_CALL_ID_MAX_LENGTH): string {
	if (id.length <= maxLength) {
		return id
	}

	// Use 8-char hash suffix for uniqueness (from MD5, sufficient for collision resistance in this context)
	const hashSuffixLength = 8
	const separator = "_"
	// Reserve space for separator + hash
	const prefixMaxLength = maxLength - separator.length - hashSuffixLength

	// Create hash of the full original ID for uniqueness
	const hash = crypto.createHash("md5").update(id).digest("hex").slice(0, hashSuffixLength)

	// Take the prefix and append hash
	const prefix = id.slice(0, prefixMaxLength)
	return `${prefix}${separator}${hash}`
}

/**
 * Sanitize and truncate a tool call ID for OpenAI's Responses API.
 * This combines character sanitization with length truncation.
 *
 * @param id - The original call_id
 * @param maxLength - Maximum length (defaults to OpenAI's 64-char limit)
 * @returns The sanitized and truncated ID
 */
export function sanitizeOpenAiCallId(id: string, maxLength: number = OPENAI_CALL_ID_MAX_LENGTH): string {
	// First sanitize characters, then truncate
	const sanitized = sanitizeToolUseId(id)
	return truncateOpenAiCallId(sanitized, maxLength)
}
