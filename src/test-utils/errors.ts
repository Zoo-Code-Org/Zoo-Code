/**
 * Text for a rejection that is not an `Error`. A null-prototype object (for
 * example `Object.create(null)`) throws from `String()`, so the conversion is
 * guarded: the captured Error must describe the rejection, never replace it
 * with the conversion failure.
 */
function rejectionText(error: unknown): string {
	try {
		return String(error)
	} catch {
		try {
			return `${Object.prototype.toString.call(error)} (unstringifiable rejection)`
		} catch {
			// Object.prototype.toString reads Symbol.toStringTag, and a throwing getter
			// propagates: fall back to fixed text so the conversion never becomes the
			// failure captureError exists to capture.
			return "unstringifiable rejection"
		}
	}
}

/**
 * Captures the rejection of an operation as an `Error`.
 *
 * Provider abort normalization always throws an `Error`, but an awaited
 * operation is typed `unknown`, so the guard keeps strict typing without
 * casts. A non-Error rejection is re-wrapped so the original failure message
 * stays visible, and a resolving operation — the contract violation the
 * surrounding test exists to catch — becomes a failing assertion.
 */
export async function captureError(operation: Promise<unknown>): Promise<Error> {
	try {
		await operation
	} catch (error) {
		return error instanceof Error ? error : new Error(rejectionText(error))
	}
	throw new Error("Expected the operation to reject")
}
