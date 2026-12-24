/** Include a persisted timestamp only if it can be used as a millisecond clock value. */
export function latestHistoryTimestamp(latest: number, candidate: unknown): number {
	if (
		typeof candidate !== "number" ||
		!Number.isSafeInteger(candidate) ||
		candidate < 0 ||
		candidate > 8_640_000_000_000_000
	) {
		return latest
	}

	return Math.max(latest, candidate)
}
