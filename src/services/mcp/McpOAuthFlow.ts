export type McpOAuthFlowOutcome = "connected" | "cancelled" | "timed-out" | "removed" | "failed"

type McpOAuthFlowPhase = "waiting" | "authenticating" | "ended"
/** The outcome is undefined when the owner disposes a cleanup before the flow ends. */
type Cleanup = (outcome?: McpOAuthFlowOutcome) => void

/** Owns one OAuth attempt, including its listeners and completion promise. */
export class McpOAuthFlow {
	private currentPhase: McpOAuthFlowPhase = "waiting"
	private waitingTimeout?: ReturnType<typeof setTimeout>
	get phase(): McpOAuthFlowPhase {
		return this.currentPhase
	}
	readonly promise: Promise<McpOAuthFlowOutcome>
	private resolve!: (outcome: McpOAuthFlowOutcome) => void
	private readonly cleanups: Cleanup[] = []

	constructor() {
		this.promise = new Promise((resolve) => {
			this.resolve = resolve
		})
	}

	addCleanup(cleanup: Cleanup): () => void {
		let active = true
		const dispose: Cleanup = (outcome) => {
			if (!active) return
			active = false
			const index = this.cleanups.indexOf(dispose)
			if (index !== -1) this.cleanups.splice(index, 1)
			cleanup(outcome)
		}
		if (this.phase === "ended") dispose()
		else this.cleanups.push(dispose)
		return dispose
	}

	setWaitingTimeout(onTimeout: () => void, milliseconds: number): void {
		this.clearWaitingTimeout()
		if (this.phase !== "waiting") return
		this.waitingTimeout = setTimeout(() => {
			this.waitingTimeout = undefined
			if (this.phase === "waiting") onTimeout()
		}, milliseconds)
	}

	private clearWaitingTimeout(): void {
		clearTimeout(this.waitingTimeout)
		this.waitingTimeout = undefined
	}

	private transitionTo(phase: "authenticating" | "ended"): void {
		this.clearWaitingTimeout()
		this.currentPhase = phase
	}

	claim(): boolean {
		if (this.phase !== "waiting") return false
		this.transitionTo("authenticating")
		return true
	}

	finish(outcome: McpOAuthFlowOutcome): void {
		if (this.phase === "ended") return
		this.transitionTo("ended")
		for (const cleanup of this.cleanups.splice(0).reverse()) {
			try {
				cleanup(outcome)
			} catch (error) {
				console.error("[McpHub] OAuth flow cleanup failed:", error)
			}
		}
		this.resolve(outcome)
	}
}
