import { createAbortError, throwIfAborted } from "./abort-signal"

const waiting = new Set<() => void>()
let active = false

/** Zoo Pass requests share one slot in the extension host, even when the session changes. */
export async function acquireZooPassRequestSlot(signal?: AbortSignal): Promise<() => void> {
	throwIfAborted(signal)
	if (active) {
		await new Promise<void>((resolve, reject) => {
			const cancel = () => {
				waiting.delete(grant)
				reject(createAbortError("Zoo Pass"))
			}
			const grant = () => {
				waiting.delete(grant)
				signal?.removeEventListener("abort", cancel)
				resolve()
			}
			waiting.add(grant)
			signal?.addEventListener("abort", cancel, { once: true })
		})
	} else {
		active = true
	}

	let released = false
	return () => {
		if (released) return
		released = true
		const next = waiting.values().next().value
		if (next) {
			next()
		} else {
			active = false
		}
	}
}
