import { initialRunState } from "../core/task/run-state/runState";
export function setAbortLatch(task, aborted) {
    const state = task.runState ?? initialRunState;
    task.runState = { ...state, latches: { ...state.latches, abort: aborted } };
}
//# sourceMappingURL=run-state.js.map