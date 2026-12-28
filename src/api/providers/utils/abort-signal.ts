/**
 * Whether a timeout value is usable as an SDK `timeout` option: a finite
 * number greater than zero.
 *
 * The value `0` means "no explicit timeout" (the SDKs turn `timeout: 0` into an
 * immediate abort), and negative, `NaN`, `Infinity` and fractional values make
 * the SDK's own validation throw — so none of them may be forwarded.
 */
export function hasUsableTimeout(timeoutMs?: number): timeoutMs is number {
	return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
}

/** Maximum delay a Node timer (and therefore an SDK timeout option) accepts. */
export const MAX_TIMEOUT_MS = 2_147_483_647

/**
 * Convert a validated timeout to the value forwarded to an SDK or Node timer:
 * round fractions up (uint32 validation rejects them) and cap at the maximum
 * delay (Node clamps larger values to 1 ms otherwise).
 */
export function toSdkTimeoutMs(timeoutMs: number): number {
	return Math.min(Math.max(1, Math.ceil(timeoutMs)), MAX_TIMEOUT_MS)
}

/**
 * Merge an optional external abort signal with an optional timeout.
 *
 * Timeout values <= 0 and non-finite values are treated as disabled; finite
 * delays are rounded up and capped at 2^31-1 ms (Node clamps larger delays
 * to 1 ms and rejects non-integer ones). The timeout is created via the
 * native AbortSignal.timeout() API, which self-manages its timer — callers do
 * not need to (and cannot) clear it manually.
 */
export function mergeAbortSignalAndTimeout(externalSignal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
	// Node's AbortSignal.timeout() throws ERR_OUT_OF_RANGE for non-integer
	// delays (Infinity) and clamps delays above 2^31-1 ms to 1 ms, which would
	// abort almost immediately; treat non-finite values as "no timeout",
	// round fractional delays up to whole milliseconds (uint32 validation
	// throws for 1500.5), and cap the rest.
	const hasTimeout = hasUsableTimeout(timeoutMs)

	if (!hasTimeout) {
		return externalSignal
	}

	const timeoutSignal = AbortSignal.timeout(toSdkTimeoutMs(timeoutMs))

	if (!externalSignal) {
		return timeoutSignal
	}

	return mergeAbortSignals(externalSignal, timeoutSignal)
}

/**
 * Merge two abort signals using the standard AbortSignal.any() API.
 *
 * Returns the primary signal directly when no secondary signal is provided to
 * avoid creating unnecessary controllers/listeners for the common single-signal
 * path.
 */
export function mergeAbortSignals(primarySignal: AbortSignal, secondarySignal?: AbortSignal): AbortSignal {
	if (!secondarySignal) {
		return primarySignal
	}

	return AbortSignal.any([primarySignal, secondarySignal])
}

/**
 * Optional hooks for {@link bridgeExternalAbortSignal}: the cancellation side effects a
 * provider needs that a plain signal relay cannot express.
 */
export type AbortBridgeHooks = {
	/**
	 * Run this when the external signal aborts - a client-level `abort()` on a transport
	 * that owns its own connection, a host cancellation token, or a flag recording that the
	 * caller rather than a timeout ended the request.
	 *
	 * It also runs when the external signal was already aborted at call time, so a
	 * pre-aborted caller reaches the same side effect as a live abort. The per-request
	 * controller aborts before the hook runs, so a hook that throws cannot leave a
	 * request signal that never settles.
	 */
	onAbort?: (reason?: unknown) => void
	/**
	 * Bridge onto this controller instead of creating one. Providers that keep a
	 * class-level controller as the stop-button handle pass it here so the bridge and
	 * that path share one controller.
	 */
	controller?: AbortController
}

/**
 * Bridge an optional caller-owned (external) abort signal to a per-request
 * signal, with an explicit detach handle.
 *
 * The returned `signal` aborts together with the external signal (immediately
 * if it is already aborted). Callers must invoke `dispose()` once the request
 * ends - on completion, failure, and early generator exit alike: the listener
 * is registered on the caller's long-lived signal, and an anonymous listener
 * left attached would outlive the request and retain the per-request
 * controller for every completed request.
 *
 * With no external signal, `signal` is `undefined` and `dispose` is a noop, so the
 * client-level timeout remains the only cancellation mechanism; the returned
 * `controller` is still a usable request-local signal for a provider that needs
 * one without relaying anything.
 *
 * An `onAbort` hook that throws is reported through `console.warn` and changes
 * nothing else: the request controller is aborted before the hook runs, the hook
 * still runs at most once per cancellation, and `dispose` is handed back on every
 * path, so a caller can always detach the listener. A throwing hook is a provider
 * bug, not a cancellation mechanism - the bridge never lets it decide whether the
 * abort lands or whether the caller can clean up.
 *
 * When the external abort aborts the controller first, the bridge passes the
 * external signal's reason to `controller.abort()`, so the request signal and the
 * hook see the same value. If the caller aborted the supplied controller first,
 * the request signal keeps the caller's reason and the hook receives the external
 * reason instead. The hook still runs once per external abort: it follows the
 * external abort, not the first abort of the controller.
 */
export function bridgeExternalAbortSignal(
	externalSignal?: AbortSignal,
	hooks?: AbortBridgeHooks,
): {
	signal?: AbortSignal
	controller: AbortController
	dispose: () => void
} {
	const controller = hooks?.controller ?? new AbortController()
	// The hook is invoked from one place per abort path so a provider side effect
	// cannot be run twice for the same cancellation.
	const notify = (reason?: unknown): void => {
		if (!hooks?.onAbort) {
			return
		}
		try {
			const result: unknown = hooks.onAbort(reason)
			if (result && typeof (result as PromiseLike<unknown>).then === "function") {
				void Promise.resolve(result).catch((error: unknown) => {
					// Same contract as a synchronous throw: report the failure without
					// leaving an unhandled rejection on the abort path.
					console.warn("[abort-signal] bridge: onAbort hook rejected", error)
				})
			}
		} catch (error) {
			// The controller is already aborted by the time notify runs here: the hook
			// error is reported, not dropped, and dispose still reaches the caller.
			console.warn("[abort-signal] bridge: onAbort hook threw", error)
		}
	}

	if (!externalSignal) {
		// No caller signal: the request-local controller is still handed back, so a
		// provider that needs a signal for its own races or timer keeps one without
		// relaying anything.
		return { signal: undefined, controller, dispose: () => {} }
	}

	if (externalSignal.aborted) {
		controller.abort(externalSignal.reason)
		notify(externalSignal.reason)
		return { signal: controller.signal, controller, dispose: () => {} }
	}

	// Retain the callback so the listener can be detached once this request
	// ends: an anonymous listener on a long-lived external signal would
	// outlive the request and retain the per-request controller.
	const onExternalAbort = (): void => {
		const reason = externalSignal.reason
		controller.abort(reason)
		notify(reason)
	}
	externalSignal.addEventListener("abort", onExternalAbort, { once: true })
	return {
		signal: controller.signal,
		controller,
		dispose: () => externalSignal.removeEventListener("abort", onExternalAbort),
	}
}

/**
 * Throw an AbortError if the given signal is already aborted.
 *
 * Use as a fast-fail guard at the top of request-building code paths so
 * callers receive a consistent `name === "AbortError"` when the operation
 * was cancelled before it started, without building or issuing the request.
 */
export function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) {
		return
	}

	const abortError = new Error("This operation was aborted")
	abortError.name = "AbortError"
	throw abortError
}

/**
 * Request options the OpenAI-based providers pass to the SDK call. The SDK's
 * `RequestOptions` declares `signal` as `AbortSignal | null | undefined`, which
 * does not satisfy the builder's base constraint, so the builder is typed with
 * only the options these providers set. The built config is still assignable to
 * the SDK's `RequestOptions`.
 */
export type OpenAiRequestOptions = {
	signal?: AbortSignal
}

/**
 * Whether a failure indicates an aborted request: the caller's signal fired,
 * an `Error` carries a native abort error name (`AbortError`,
 * `APIUserAbortError`), or an `Error` carries the OpenAI SDK abort error
 * message (exactly "Request was aborted.").
 *
 * The name and message checks require an `Error` instance on purpose: a
 * plain object that merely looks like an abort must propagate unchanged so
 * callers can inspect the real failure shape. The message check is an exact
 * match on purpose: a substring match would misclassify unrelated errors
 * that merely mention aborting.
 */
export function isRequestAborted(error: unknown, signal?: AbortSignal): boolean {
	const hasAbortName = error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError")
	const hasSdkAbortMessage = error instanceof Error && error.message === "Request was aborted."
	return Boolean(signal?.aborted) || hasAbortName || hasSdkAbortMessage
}

/**
 * Fresh error satisfying the Task.ts abort contract: `name ===
 * "AbortError"` and a message ending in "aborted" (no trailing period). The
 * OpenAI SDK's own abort error does not satisfy this contract (name "Error",
 * message "Request was aborted."), so raw SDK abort errors must be
 * normalized instead of rethrown.
 */
export function createAbortError(providerName: string): Error {
	const abortError = new Error(`The ${providerName} request was aborted`)
	abortError.name = "AbortError"
	return abortError
}

/**
 * Await `pending` but settle early with `abortError` when `signal` aborts.
 *
 * The underlying promise keeps running (its settlement is ignored) —
 * cancellation is cooperative at this boundary. The abort listener is detached
 * explicitly by whichever side settles first — `pending` (success or failure) or
 * the abort itself — so repeated waits on one long-lived signal do not
 * accumulate listeners.
 *
 * An already-aborted signal rejects without attaching a listener: it would
 * never fire, so the wait would hang.
 */
function raceAbort<T>(pending: Promise<T>, signal: AbortSignal, abortError: () => unknown): Promise<T> {
	if (signal.aborted) {
		// This branch never consumes `pending`; attach a handler anyway so a
		// rejecting `pending` cannot surface as an unhandled rejection.
		void pending.catch(() => {})
		return Promise.reject(abortError())
	}

	return new Promise<T>((resolve, reject) => {
		// Remove the listener exactly once, from whichever side settles first: a
		// second removeEventListener would be a no-op at best and a confusing
		// call count for the leak guards at worst.
		let detached = false
		const detach = () => {
			if (detached) {
				return
			}
			detached = true
			signal.removeEventListener("abort", onAbort)
		}
		const onAbort = () => {
			detach()
			reject(abortError())
		}
		signal.addEventListener("abort", onAbort, { once: true })
		void pending.then(
			(value) => {
				detach()
				resolve(value)
			},
			(error: unknown) => {
				detach()
				reject(error)
			},
		)
	})
}

/**
 * Await `pending` but reject with the provider's abort error when `signal`
 * aborts first. For async phases that have no native signal support (model
 * discovery) yet must still settle promptly on cancellation.
 *
 * Use {@link detachOnAbort} instead when the awaited work is shared with other
 * callers and the caller's own abort reason must propagate unchanged.
 */
export function rejectOnAbort<T>(pending: Promise<T>, signal: AbortSignal, providerName: string): Promise<T> {
	return raceAbort(pending, signal, () => createAbortError(providerName))
}

/**
 * Await `pending` but detach this waiter when `signal` aborts, rejecting with
 * `signal.reason`. The shared work keeps running for other callers.
 *
 * Unlike {@link rejectOnAbort}, the caller's own reason is preserved instead of
 * being normalized to `createAbortError(providerName)`.
 */
export function detachOnAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
	return raceAbort(pending, signal, () => signal.reason)
}

/**
 * Resolve a provider's model metadata inside a cancellation scope.
 *
 * A pre-aborted signal rejects immediately with the standardized AbortError
 * before any lookup starts; a signal that fires while the lookup is pending
 * settles via {@link rejectOnAbort} instead of waiting for the catalog to
 * resolve. Abort failures from the lookup itself are normalized to the
 * provider AbortError; any other resolution failure propagates unchanged.
 *
 * Accepts a provider-specific resolution step so the entry guard, race, and
 * normalization can share one implementation. Direct contract tests cover
 * this helper; providers do not currently call it.
 *
 * @internal Shared cancellation helper retained with direct contract tests for provider adoption.
 */
export async function resolveModelWithAbort<T>(
	fetchModel: () => Promise<T>,
	abortSignal: AbortSignal | undefined,
	providerName: string,
): Promise<T> {
	if (abortSignal?.aborted) {
		throw createAbortError(providerName)
	}

	try {
		if (abortSignal) {
			return await rejectOnAbort(fetchModel(), abortSignal, providerName)
		}
		return await fetchModel()
	} catch (error) {
		if (isRequestAborted(error, abortSignal)) {
			throw createAbortError(providerName)
		}
		throw error
	}
}

/**
 * Await pending work, but reject with a request abort error the moment the
 * signal aborts. The underlying promise keeps running to completion — only
 * the wait is cut — so shared work (a deduped token refresh, for example) is
 * never cancelled by one request's signal.
 *
 * An undefined signal skips the race entirely; an already-aborted signal rejects
 * immediately (see rejectOnAbort, which owns both paths).
 */
export function settleOnAbort<T>(
	pending: Promise<T>,
	signal: AbortSignal | undefined,
	providerName: string,
): Promise<T> {
	// The race itself lives in rejectOnAbort: this wrapper only adds the
	// undefined-signal passthrough the provider call sites need, so the already-
	// aborted fast path, the listener detach, and the abort normalization are not
	// maintained twice.
	return signal ? rejectOnAbort(pending, signal, providerName) : pending
}

/**
 * A per-request timeout is not a caller cancellation: report it as the distinct TimeoutError so
 * callers can tell a stalled request from a user stop. A caller stop keeps using
 * {@link createAbortError}; this error is only for a deadline the request itself hit.
 */
export function createTimeoutError(providerName: string): Error {
	const timeoutError = new Error(`The ${providerName} completion request timed out`)
	timeoutError.name = "TimeoutError"
	return timeoutError
}

/**
 * Whether an abort-shaped failure came from the merged signal's own timeout rather than from the
 * caller's stop signal.
 */
export function isTimeoutAbort(requestSignal: AbortSignal | undefined): boolean {
	// Classify by the merged signal's retained abort reason: if its own timeout fired first, the
	// reason stays the TimeoutError even when the caller aborts later, so the failure must still be
	// reported as a deadline. A caller-first abort retains the caller's reason instead.
	return Boolean(
		requestSignal?.aborted && (requestSignal.reason as { name?: string } | undefined)?.name === "TimeoutError",
	)
}
