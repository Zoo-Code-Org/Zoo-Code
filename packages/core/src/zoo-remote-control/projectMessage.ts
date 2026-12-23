import type { ClineMessage } from "@roo-code/types"

/** Cap remote tool payloads so dashboard mirror stays usable without huge transfers. */
export const REMOTE_MESSAGE_TEXT_MAX_CHARS = 48_000
export const REMOTE_MESSAGE_IMAGE_MAX_COUNT = 2
/** Images are data URLs: a cut one cannot render, so larger images are left out instead. */
export const REMOTE_MESSAGE_IMAGE_MAX_CHARS = 300_000
export const REMOTE_SNAPSHOT_MAX_MESSAGES = 80
/** Serialized budget for one snapshot's message array, well under common serverless body limits. */
export const REMOTE_SNAPSHOT_MAX_CHARS = 2_500_000
/** Cap nested arrays (e.g. batchDiffs) so snapshots stay bounded. */
export const REMOTE_MESSAGE_ARRAY_MAX_ITEMS = 20
/** Aggregate serialized-character budget for a single tool JSON payload. */
export const REMOTE_MESSAGE_JSON_MAX_CHARS = 96_000

function truncateString(value: string, max: number): string {
	if (max <= 0) {
		return ""
	}
	if (value.length <= max) {
		return value
	}
	// Keep the returned length within `max` (marker fits inside the budget).
	const marker = `\n…[truncated ${value.length - max} chars]`
	const head = Math.max(0, max - marker.length)
	return `${value.slice(0, head)}${marker}`
}

/** Bound nested JSON while preserving keys/array slots; `stringCap` limits each string. */
function boundJsonValue(value: unknown, stringCap: number): unknown {
	if (typeof value === "string") {
		return truncateString(value, stringCap)
	}

	if (Array.isArray(value)) {
		return value.slice(0, REMOTE_MESSAGE_ARRAY_MAX_ITEMS).map((entry) => boundJsonValue(entry, stringCap))
	}

	if (value && typeof value === "object") {
		// fromEntries also keeps a key named __proto__, which an assignment would drop.
		return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, boundJsonValue(child, stringCap)]))
	}

	return value
}

/** Keep the leading keys or items that fit, so the payload is valid JSON inside the budget. */
function jsonWithinBudget(value: unknown, budget: number): string {
	const serialized = JSON.stringify(value)
	if (serialized.length <= budget) {
		return serialized
	}
	if (Array.isArray(value)) {
		return JSON.stringify(leadingItemsWithinBudget(value, budget))
	}
	if (value && typeof value === "object") {
		return JSON.stringify(leadingEntriesWithinBudget(value as Record<string, unknown>, budget))
	}
	return '{"truncated":true}'
}

function leadingItemsWithinBudget(items: unknown[], budget: number) {
	const kept: unknown[] = []
	let size = 2
	for (const item of items) {
		const itemSize = (kept.length > 0 ? 1 : 0) + JSON.stringify(item).length
		if (size + itemSize > budget) {
			// A first object too large on its own keeps its leading keys rather than leaving an empty array.
			if (kept.length === 0 && item && typeof item === "object" && !Array.isArray(item)) {
				kept.push(leadingEntriesWithinBudget(item as Record<string, unknown>, budget - 2))
			}
			break
		}
		kept.push(item)
		size += itemSize
	}
	return kept
}

/** Keep the leading keys that fit, measured in one pass so a very wide object is not copied once per key. */
function leadingEntriesWithinBudget(record: Record<string, unknown>, budget: number) {
	const kept: [string, unknown][] = []
	let size = 2
	for (const [key, item] of Object.entries(record)) {
		const entrySize = (size > 2 ? 1 : 0) + JSON.stringify(key).length + 1 + JSON.stringify(item).length
		if (size + entrySize > budget) break
		kept.push([key, item])
		size += entrySize
	}
	return Object.fromEntries(kept)
}

function shapeToolText(text: string): string {
	try {
		const parsed: unknown = JSON.parse(text)
		if (parsed === null || typeof parsed !== "object") {
			// A cut JSON string or number would no longer parse.
			return text.length <= REMOTE_MESSAGE_JSON_MAX_CHARS ? text : '{"truncated":true}'
		}

		let stringCap = REMOTE_MESSAGE_TEXT_MAX_CHARS
		let bounded = boundJsonValue(parsed, stringCap)
		let serialized = JSON.stringify(bounded)

		// If the payload is still too large, shrink every string together so structure
		// (keys, array slots, small metadata) stays intact under the aggregate budget.
		while (serialized.length > REMOTE_MESSAGE_JSON_MAX_CHARS && stringCap > 512) {
			stringCap = Math.floor(stringCap * 0.5)
			bounded = boundJsonValue(parsed, stringCap)
			serialized = JSON.stringify(bounded)
		}

		if (serialized.length > REMOTE_MESSAGE_JSON_MAX_CHARS) {
			return jsonWithinBudget(bounded, REMOTE_MESSAGE_JSON_MAX_CHARS)
		}

		return serialized
	} catch (error) {
		if (error instanceof SyntaxError) {
			return truncateString(text, REMOTE_MESSAGE_TEXT_MAX_CHARS)
		}
		// Too deeply nested to shape: cutting the text would leave unbalanced JSON.
		return text.length <= REMOTE_MESSAGE_JSON_MAX_CHARS ? text : '{"truncated":true}'
	}
}

/** Shape a ClineMessage for remote publish (size-safe, still useful for asks/diffs). */
export function projectClineMessageForRemote(message: ClineMessage): ClineMessage {
	const next: ClineMessage = { ...message }

	if (typeof next.text === "string") {
		const isToolish =
			next.ask === "tool" || next.say === "tool" || next.ask === "command" || next.ask === "use_mcp_server"

		next.text = isToolish ? shapeToolText(next.text) : truncateString(next.text, REMOTE_MESSAGE_TEXT_MAX_CHARS)
	}

	if (typeof next.reasoning === "string") {
		next.reasoning = truncateString(next.reasoning, REMOTE_MESSAGE_TEXT_MAX_CHARS)
	}

	if (next.contextCondense) {
		next.contextCondense = {
			...next.contextCondense,
			summary: truncateString(next.contextCondense.summary, REMOTE_MESSAGE_TEXT_MAX_CHARS),
		}
	}

	if (Array.isArray(next.images) && next.images.length > 0) {
		next.images = next.images
			.filter((image) => image.length <= REMOTE_MESSAGE_IMAGE_MAX_CHARS)
			.slice(0, REMOTE_MESSAGE_IMAGE_MAX_COUNT)
	}

	return next
}

export function projectClineMessagesForSnapshot(messages: ClineMessage[]): ClineMessage[] {
	const projected = messages.slice(-REMOTE_SNAPSHOT_MAX_MESSAGES).map(projectClineMessageForRemote)
	// Keep the newest messages that fit the request budget. A message too large to fit on its own
	// is left out rather than ending the scan, so it cannot empty the snapshot.
	let size = 2
	const kept: ClineMessage[] = []
	for (let index = projected.length - 1; index >= 0; index -= 1) {
		const message = projected[index]!
		const messageSize = JSON.stringify(message).length
		if (2 + messageSize > REMOTE_SNAPSHOT_MAX_CHARS) continue
		const next = (kept.length > 0 ? 1 : 0) + messageSize
		if (size + next > REMOTE_SNAPSHOT_MAX_CHARS) break
		size += next
		kept.push(message)
	}
	return kept.reverse()
}
