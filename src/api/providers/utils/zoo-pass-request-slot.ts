import { createAbortError, throwIfAborted } from "./abort-signal"

type Waiter = () => void
const slots = new Map<string, Set<Waiter>>()

/** Each authenticated Zoo Pass session shares one slot across handler instances. */
export async function acquireZooPassRequestSlot(token: string, signal?: AbortSignal): Promise<() => void> {
	throwIfAborted(signal)
	const existing = slots.get(token)
	const waiting = existing ?? new Set<Waiter>()
	if (existing) {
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
		slots.set(token, waiting)
	}

	let released = false
	return () => {
		if (released) return
		released = true
		const next = waiting.values().next().value
		if (next) {
			next()
		} else {
			slots.delete(token)
		}
	}
}
