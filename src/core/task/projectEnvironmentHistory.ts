import { getEnvironmentSnapshotKind } from "../environment/environmentSnapshots"
import type { ApiMessage } from "../task-persistence"

/** Remove superseded snapshots from a model request without editing saved history. */
export function projectEnvironmentHistory(messages: ApiMessage[]): ApiMessage[] {
	const seen = new Set<NonNullable<ReturnType<typeof getEnvironmentSnapshotKind>>>()
	const projected: ApiMessage[] = []
	let changed = false

	for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
		const message = messages[messageIndex]
		if (message.role !== "user" || !Array.isArray(message.content)) {
			projected.push(message)
			continue
		}

		// Walk from the newest block so the last snapshot of each kind wins.
		const content = message.content
		let filtered: typeof content | undefined
		for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex--) {
			const block = content[blockIndex]
			const kind = block?.type === "text" ? getEnvironmentSnapshotKind(block.text) : undefined
			if (kind && seen.has(kind)) {
				filtered ??= content.slice(blockIndex + 1).reverse()
				continue
			}
			if (kind) seen.add(kind)
			filtered?.push(block)
		}

		if (!filtered) {
			projected.push(message)
		} else {
			changed = true
			if (filtered.length) projected.push({ ...message, content: filtered.reverse() })
		}
	}

	return changed ? projected.reverse() : messages
}
