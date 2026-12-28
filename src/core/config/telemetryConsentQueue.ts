// Keep consent reads, writes, and host updates in order across webviews.
let pending: Promise<void> = Promise.resolve()

export function queueTelemetryConsentUpdate(update: () => Promise<void> | void): Promise<void> {
	const result = pending.then(update)
	pending = result.catch(() => undefined)
	return result
}
