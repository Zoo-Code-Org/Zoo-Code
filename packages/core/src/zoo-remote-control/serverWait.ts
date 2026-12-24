import { classifyRemoteControlHttpResult, isRemoteRetryableStatus } from "./bridgeHelpers.js"

const UNAVAILABLE_WAIT_MS = 60_000
const PAYMENT_WAIT_MS = 30_000
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 60_000
/** A retry wait this long or longer shows the session as unreachable. */
const RETRY_SHOWN_UNAVAILABLE_MS = 8_000
const HTTP_PAYMENT_REQUIRED = 402

/**
 * What a request's result means for its work: "retry" keeps it for after the wait, "drop" means the
 * server will refuse it every time, "paused" means requests wait, and "refused" means the account can
 * no longer use the session.
 */
export type ZooRemoteRequestOutcome = "success" | "retry" | "drop" | "paused" | "refused"

/** When the remote-control server may be called again after failures, and whether it counts as reachable. */
export class ZooRemoteServerWait {
	available = true
	private pausedUntil = 0
	private retryAt = 0
	private failures = 0
	/** Counts the failures that started a wait, so an answer to a request sent before the latest one is recognised as old. */
	private failureCount = 0
	/** Why requests are waiting, so entering and leaving the wait is logged once each. */
	private reason: string | undefined

	constructor(
		private readonly now: () => number,
		private readonly log: (message: string) => void,
	) {}

	/** Allow requests now, but report the server reachable only once one succeeds. */
	reset(): void {
		this.available = false
		this.pausedUntil = 0
		this.retryAt = 0
		this.failures = 0
		this.reason = undefined
	}

	canCall(): boolean {
		const now = this.now()
		return now >= this.retryAt && (this.available || now >= this.pausedUntil)
	}

	/** Marks a request's result with the failures known when it was sent, for `record`. */
	async track<T extends object>(send: () => Promise<T>): Promise<T & { sentAfterFailure: number }> {
		const sentAfterFailure = this.failureCount
		return { ...(await send()), sentAfterFailure }
	}

	record(result: { ok: boolean; status?: number; sentAfterFailure?: number }): ZooRemoteRequestOutcome {
		const kind = classifyRemoteControlHttpResult(result)
		if (kind === "success") {
			// Requests overlap: a success sent before the latest failure says nothing about the wait that failure started.
			if ((result.sentAfterFailure ?? this.failureCount) === this.failureCount) this.succeed()
			return "success"
		}
		if (kind === "unavailable") {
			this.pause(String(result.status), UNAVAILABLE_WAIT_MS)
			return "paused"
		}
		if (kind === "auth_blocked") {
			// Out of credit is the same account: wait and keep the session.
			if (result.status !== HTTP_PAYMENT_REQUIRED) return "refused"
			this.pause(String(result.status), PAYMENT_WAIT_MS)
			return "paused"
		}
		if (!isRemoteRetryableStatus(result.status)) return "drop"
		// Network errors, timeouts, rate limits and server errors wait 1s, 2s, 4s, … up to a minute.
		this.failureCount += 1
		this.failures += 1
		const delay = Math.min(RETRY_BASE_MS * 2 ** (this.failures - 1), RETRY_MAX_MS)
		this.retryAt = this.now() + delay
		this.noteWait(result.status ? String(result.status) : "network error", delay)
		if (delay >= RETRY_SHOWN_UNAVAILABLE_MS) this.available = false
		return "retry"
	}

	private pause(reason: string, ms: number): void {
		this.failureCount += 1
		this.available = false
		// Requests overlap: a shorter pause must not end a longer one early.
		this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms)
		this.noteWait(reason, ms)
	}

	private succeed(): void {
		this.retryAt = 0
		this.failures = 0
		this.available = true
		this.pausedUntil = 0
		if (this.reason === undefined) return
		this.reason = undefined
		this.log("[ZooRemoteControl] server reachable again")
	}

	private noteWait(reason: string, ms: number): void {
		if (this.reason === reason) return
		this.reason = reason
		this.log(`[ZooRemoteControl] server unavailable (${reason}), retrying in ${Math.round(ms / 1000)}s`)
	}
}
