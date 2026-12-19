// Pure recovery decisions shared by the provider and the bounded protocol checker.
// VS Code effects, Promise settlement, and timer delivery remain in ClineProvider.
export const WEBVIEW_RECOVERY_LIMITS = { attempts: 3, healthyMs: 60_000, staleMs: 90_000 };
export function preservesRecoveryIncident(inProgress, pendingSidebar) {
    return inProgress || pendingSidebar;
}
export function resolutionFailureAction(input) {
    if (!input.recoveringHost)
        return "propagate";
    return input.disposed || !input.isCurrent ? "ignore" : "retry";
}
export function canCommitRecovery(input) {
    return !input.disposed && input.isCurrent && input.epochMatches && input.heartbeatMatches && input.visible;
}
export function nextRecoveryAttempt(attempts, inFlight) {
    return inFlight || attempts >= WEBVIEW_RECOVERY_LIMITS.attempts ? undefined : attempts + 1;
}
export function releaseRecoveryOwner(owner, completedEpoch) {
    return owner === completedEpoch ? undefined : owner;
}
export function pendingSidebarAfterCommandFailure(input) {
    return input.started && !input.focusSucceeded ? false : input.pending;
}
export function recordRecoveryFailure(state, stopRecovery) {
    return {
        attempts: stopRecovery ? WEBVIEW_RECOVERY_LIMITS.attempts : state.attempts,
        reported: true,
        notify: !state.reported,
        stopLogged: state.stopLogged || stopRecovery,
        log: stopRecovery ? !state.stopLogged : !state.reported && !state.stopLogged,
    };
}
export function recoveryHealth(state, now) {
    const healthySince = state.lastHeartbeatAt === undefined || now - state.lastHeartbeatAt > WEBVIEW_RECOVERY_LIMITS.staleMs
        ? now
        : state.healthySince;
    return {
        healthySince,
        attempts: healthySince !== undefined && now - healthySince >= WEBVIEW_RECOVERY_LIMITS.healthyMs ? 0 : state.attempts,
    };
}
export function recoveryWarningAction(choice, disposed, sameHeartbeat, sameGeneration = true) {
    if (choice === "Show Logs")
        return "logs";
    if (disposed || !sameHeartbeat || !sameGeneration)
        return "none";
    if (choice === "Retry Interface Recovery")
        return "retry";
    return choice === "Reload Window" ? "reload" : "none";
}
export function isRecoveryGenerationCurrent(captured, current) {
    return captured === current;
}
export function beginExplicitRecovery(generation) {
    return { generation: generation + 1, attempts: 1, reported: false, stopLogged: false };
}
//# sourceMappingURL=webviewRecoveryPolicy.js.map