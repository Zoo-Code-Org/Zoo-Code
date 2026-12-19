export var DispatchState;
(function (DispatchState) {
    DispatchState["IDLE"] = "idle";
    DispatchState["SERIAL"] = "serial";
    DispatchState["PARALLEL"] = "parallel";
})(DispatchState || (DispatchState = {}));
const VALID_TRANSITIONS = {
    [DispatchState.IDLE]: [DispatchState.SERIAL, DispatchState.PARALLEL],
    [DispatchState.SERIAL]: [DispatchState.IDLE],
    [DispatchState.PARALLEL]: [DispatchState.IDLE],
};
export function transitionDispatch(from, to) {
    if (!VALID_TRANSITIONS[from].includes(to)) {
        throw new Error(`[DispatchState] invalid transition ${from} -> ${to}`);
    }
    return to;
}
//# sourceMappingURL=dispatchState.js.map