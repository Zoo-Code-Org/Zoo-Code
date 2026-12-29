import { detachOnAbort } from "../../api/providers/utils/abort-signal"
import { createTimeoutError } from "../../api/providers/utils/request-timeout"

/** A signature drain must complete or fail before the turn can enter history. */
export async function waitForThoughtSignatureDrain(
	drain: Promise<void>,
	{ timeoutMs, signal, onTimeout }: { timeoutMs: number; signal?: AbortSignal; onTimeout: (error: Error) => void },
): Promise<void> {
	const deadline = new AbortController()
	const timer = setTimeout(() => {
		// The phase-aware builder in request-timeout.ts is the timeout error's only home now;
		// "completion request" reproduces the message the phase-less build produced.
		const error = createTimeoutError("Thought signature drain", "completion request")
		deadline.abort(error)
		onTimeout(error)
	}, timeoutMs)
	try {
		await detachOnAbort(drain, signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal)
	} finally {
		clearTimeout(timer)
	}
}
