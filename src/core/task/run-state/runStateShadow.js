import { abandoned, abort, abortReason, didFinishAbortingStream, isInitialized, isStreaming, nextRunState, } from "./runState";
export const MAX_RUN_REJECTIONS = 100;
export const readRunStateFields = (state) => ({
    abort: abort(state),
    abandoned: abandoned(state),
    abortReason: abortReason(state),
    isInitialized: isInitialized(state),
    isStreaming: isStreaming(state),
    didFinishAbortingStream: didFinishAbortingStream(state),
});
// The kernel reports didFinishAbortingStream only for a live stream, so a leftover field (race R-1) projects false.
export function projectRunState(fields) {
    return { ...fields, didFinishAbortingStream: fields.isStreaming && fields.didFinishAbortingStream };
}
export function applyRunEvent(state, event, rejections) {
    const result = nextRunState(state, event);
    if ("ok" in result) {
        return { state: result.ok, rejected: false };
    }
    rejections.push({ event, state });
    if (rejections.length > MAX_RUN_REJECTIONS) {
        rejections.shift();
    }
    return { state, rejected: true };
}
//# sourceMappingURL=runStateShadow.js.map