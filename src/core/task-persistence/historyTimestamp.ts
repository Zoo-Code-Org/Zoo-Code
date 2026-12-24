const MAX_HISTORY_TIMESTAMP = 8_640_000_000_000_000

/** Include a persisted timestamp only if it can be used as a millisecond clock value. */
export function latestHistoryTimestamp(latest: number, candidate: unknown): number {
	if (
		typeof candidate !== "number" ||
		!Number.isSafeInteger(candidate) ||
		candidate < 0 ||
		candidate > MAX_HISTORY_TIMESTAMP
	) {
		return latest
	}

	return Math.max(latest, candidate)
}

export function nextHistoryTimestamp(latest: number): number {
	const next = Math.max(Date.now(), latest + 1)
	if (next > MAX_HISTORY_TIMESTAMP) {
		throw new RangeError("Cannot allocate a history timestamp after the maximum supported date")
	}
	return next
}
