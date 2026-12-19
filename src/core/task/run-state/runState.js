const initialTurn = Object.freeze({
    waitingForFirstChunk: false,
    toolRejected: false,
    toolUsed: false,
    toolFailed: false,
    streamReadComplete: false,
});
export const initialRunState = Object.freeze({
    phase: "uninitialized",
    generation: 0,
    stream: Object.freeze({ tag: "none" }),
    ask: Object.freeze({ tag: "none" }),
    turn: initialTurn,
    latches: Object.freeze({ abort: false, abandoned: false, disposed: false }),
});
export function nextRunState(state, event) {
    switch (event.tag) {
        case "initialized":
            if (state.phase !== "uninitialized") {
                return { rejected: state };
            }
            return { ok: { ...state, phase: "running" } };
        case "turnStarted":
            return { ok: { ...state, turn: { ...initialTurn, waitingForFirstChunk: state.turn.waitingForFirstChunk } } };
        case "firstChunkAwaitStarted":
            return { ok: { ...state, turn: { ...state.turn, waitingForFirstChunk: true } } };
        case "firstChunkAwaitEnded":
            return { ok: { ...state, turn: { ...state.turn, waitingForFirstChunk: false } } };
        case "toolRejected":
            return { ok: { ...state, turn: { ...state.turn, toolRejected: true } } };
        case "toolUsed":
            return { ok: { ...state, turn: { ...state.turn, toolUsed: true } } };
        case "toolFailed":
            return { ok: { ...state, turn: { ...state.turn, toolFailed: true } } };
        case "streamReadCompleted":
            return { ok: { ...state, turn: { ...state.turn, streamReadComplete: true } } };
        case "streamStarted": {
            if (state.phase !== "running" || state.stream.tag !== "none") {
                return { rejected: state };
            }
            const generation = state.generation + 1;
            return {
                ok: {
                    ...state,
                    generation,
                    stream: { tag: "live", generation, cleanupFinished: false },
                    lastCompletionAskTs: undefined,
                },
            };
        }
        case "streamCleanupFinished":
            if (state.stream.tag !== "live") {
                return { rejected: state };
            }
            return { ok: { ...state, stream: { ...state.stream, cleanupFinished: true } } };
        case "streamEnded":
            if (state.stream.tag !== "live") {
                return { rejected: state };
            }
            return { ok: { ...state, stream: { tag: "none" } } };
        case "askStarted":
            if (state.phase !== "running" || state.latches.abort) {
                return { rejected: state };
            }
            return {
                ok: {
                    ...state,
                    ask: event.ask,
                    lastCompletionAskTs: event.ask.tag === "completion" ? event.ask.askTs : undefined,
                },
            };
        case "askSettled":
            if (state.ask.tag === "none" || state.ask.askTs !== event.askTs) {
                return { ok: state };
            }
            return { ok: { ...state, ask: { tag: "none" } } };
        case "completionAccepted":
            if (state.phase !== "running" || state.latches.abort || state.lastCompletionAskTs !== event.askTs) {
                return { rejected: state };
            }
            return { ok: { ...state, phase: "completed", ask: { tag: "none" } } };
        case "reasonSet":
            if (state.latches.reason !== undefined) {
                return { ok: state };
            }
            return { ok: { ...state, latches: { ...state.latches, reason: event.reason } } };
        case "abortRequested":
            return {
                ok: {
                    ...state,
                    latches: {
                        ...state.latches,
                        abort: true,
                        abandoned: state.latches.abandoned || event.abandoned,
                    },
                },
            };
        case "abandonRequested":
            if (!state.latches.abort) {
                return { rejected: state };
            }
            return { ok: { ...state, latches: { ...state.latches, abandoned: true } } };
        case "disposeRequested":
            return { ok: { ...state, latches: { ...state.latches, abort: true, disposed: true } } };
    }
}
export const abort = (state) => state.latches.abort;
export const abandoned = (state) => state.latches.abandoned;
export const abortReason = (state) => state.latches.reason;
export const didFinishAbortingStream = (state) => state.stream.tag === "live" && state.stream.cleanupFinished;
export const isStreaming = (state) => state.stream.tag === "live";
export const isInitialized = (state) => state.phase !== "uninitialized";
//# sourceMappingURL=runState.js.map