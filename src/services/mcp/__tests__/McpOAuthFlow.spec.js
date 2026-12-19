import { McpOAuthFlow } from "../McpOAuthFlow";
// Invariants: McpOAuthFlowContinuation.OneContinuation and McpOAuthFlowEnd.NoOrphanFlow.
describe("McpOAuthFlow ownership", () => {
    it.each(["connected", "cancelled", "timed-out", "removed", "failed"])("one claimant and one completion survive %s", async (outcome) => {
        const flow = new McpOAuthFlow();
        const cleanup = vi.fn();
        flow.addCleanup(cleanup);
        expect(flow.claim()).toBe(true);
        expect(flow.claim()).toBe(false);
        flow.finish(outcome);
        flow.finish("failed");
        expect(flow.phase).toBe("ended");
        expect(await flow.promise).toBe(outcome);
        expect(cleanup).toHaveBeenCalledExactlyOnceWith(outcome);
    });
    // Invariant: McpOAuthFlowTimer.TimerOnlyWhileWaiting also applies to terminal exits.
    it.each(["connected", "cancelled", "timed-out", "removed", "failed"])("terminal transition %s clears the approval timer and stays ended", async (outcome) => {
        vi.useFakeTimers();
        const flow = new McpOAuthFlow();
        const expired = vi.fn();
        try {
            flow.setWaitingTimeout(expired, 300_000);
            flow.finish(outcome);
            expect(vi.getTimerCount()).toBe(0);
            expect(flow.claim()).toBe(false);
            expect(flow.phase).toBe("ended");
            await vi.advanceTimersByTimeAsync(300_000);
            expect(expired).not.toHaveBeenCalled();
            expect(await flow.promise).toBe(outcome);
        }
        finally {
            flow.finish("removed");
            vi.useRealTimers();
        }
    });
    it("approval timer ends when a continuation claims the flow", async () => {
        vi.useFakeTimers();
        const flow = new McpOAuthFlow();
        const expired = vi.fn();
        try {
            flow.setWaitingTimeout(expired, 300_000);
            await vi.advanceTimersByTimeAsync(299_999);
            expect(flow.claim()).toBe(true);
            expect(vi.getTimerCount()).toBe(0);
            await vi.advanceTimersByTimeAsync(300_000);
            expect(expired).not.toHaveBeenCalled();
            expect(flow.phase).toBe("authenticating");
        }
        finally {
            flow.finish("removed");
            vi.useRealTimers();
        }
    });
    it("approval still times out while waiting for the user", async () => {
        vi.useFakeTimers();
        const flow = new McpOAuthFlow();
        try {
            flow.setWaitingTimeout(() => flow.finish("timed-out"), 300_000);
            await vi.advanceTimersByTimeAsync(300_000);
            expect(await flow.promise).toBe("timed-out");
            expect(vi.getTimerCount()).toBe(0);
        }
        finally {
            flow.finish("removed");
            vi.useRealTimers();
        }
    });
    it("disposes a listener returned after synchronous cancellation", async () => {
        const flow = new McpOAuthFlow();
        const dispose = vi.fn();
        // A cancellation registration can invoke its callback before returning its disposable.
        flow.finish("cancelled");
        flow.addCleanup(dispose);
        expect(dispose).toHaveBeenCalledOnce();
        expect(await flow.promise).toBe("cancelled");
    });
    it("releases remaining resources and the waiter when a cleanup throws", async () => {
        const flow = new McpOAuthFlow();
        const cleanup = vi.fn();
        const log = vi.spyOn(console, "error").mockImplementation(() => { });
        try {
            flow.addCleanup(cleanup);
            flow.addCleanup(() => {
                throw new Error("listener cleanup failed");
            });
            flow.finish("removed");
            expect(await flow.promise).toBe("removed");
            expect(cleanup).toHaveBeenCalledOnce();
            expect(log).toHaveBeenCalledWith("[McpHub] OAuth flow cleanup failed:", expect.any(Error));
        }
        finally {
            log.mockRestore();
        }
    });
});
//# sourceMappingURL=McpOAuthFlow.spec.js.map