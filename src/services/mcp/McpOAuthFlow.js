/** Owns one OAuth attempt, including its listeners and completion promise. */
export class McpOAuthFlow {
    currentPhase = "waiting";
    waitingTimeout;
    get phase() {
        return this.currentPhase;
    }
    promise;
    resolve;
    cleanups = [];
    constructor() {
        this.promise = new Promise((resolve) => {
            this.resolve = resolve;
        });
    }
    addCleanup(cleanup) {
        let active = true;
        const dispose = (outcome) => {
            if (!active)
                return;
            active = false;
            const index = this.cleanups.indexOf(dispose);
            if (index !== -1)
                this.cleanups.splice(index, 1);
            cleanup(outcome);
        };
        if (this.phase === "ended")
            dispose();
        else
            this.cleanups.push(dispose);
        return dispose;
    }
    setWaitingTimeout(onTimeout, milliseconds) {
        this.clearWaitingTimeout();
        if (this.phase !== "waiting")
            return;
        this.waitingTimeout = setTimeout(() => {
            this.waitingTimeout = undefined;
            if (this.phase === "waiting")
                onTimeout();
        }, milliseconds);
    }
    clearWaitingTimeout() {
        clearTimeout(this.waitingTimeout);
        this.waitingTimeout = undefined;
    }
    transitionTo(phase) {
        this.clearWaitingTimeout();
        this.currentPhase = phase;
    }
    claim() {
        if (this.phase !== "waiting")
            return false;
        this.transitionTo("authenticating");
        return true;
    }
    finish(outcome) {
        if (this.phase === "ended")
            return;
        this.transitionTo("ended");
        for (const cleanup of this.cleanups.splice(0).reverse()) {
            try {
                cleanup(outcome);
            }
            catch (error) {
                console.error("[McpHub] OAuth flow cleanup failed:", error);
            }
        }
        this.resolve(outcome);
    }
}
//# sourceMappingURL=McpOAuthFlow.js.map