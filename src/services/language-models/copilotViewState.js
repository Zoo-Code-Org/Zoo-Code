const viewStates = new WeakMap();
/** Per-view bookkeeping that lets sign-in, passive refresh and broadcast discard each other's stale replies. */
export function getGitHubCopilotViewState(view) {
    let state = viewStates.get(view);
    if (!state) {
        state = { signInId: 0, changes: 0, refreshId: 0 };
        viewStates.set(view, state);
    }
    return state;
}
//# sourceMappingURL=copilotViewState.js.map