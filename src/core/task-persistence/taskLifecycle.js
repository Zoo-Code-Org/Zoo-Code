export const VALID_TASK_STATUS_TRANSITIONS = {
    active: ["delegated", "completed", "interrupted"],
    delegated: ["active"],
    interrupted: ["completed"],
    completed: [],
};
export class LifecycleTransitionError extends Error {
    constructor(message) {
        super(message);
        this.name = "LifecycleTransitionError";
    }
}
export function assertValidTransition(from, to) {
    const fromStatus = from ?? "active";
    if (!VALID_TASK_STATUS_TRANSITIONS[fromStatus].includes(to)) {
        throw new LifecycleTransitionError(`Invalid task status transition: ${fromStatus} → ${to}`);
    }
}
/**
 * Settles the pending create_subtask action whose delegation the authoritative
 * parent record rejected (#1714). Only the exact matching action ID is cleared;
 * status, lineage, accounting, and unrelated fields are preserved. A replaced
 * or different-kind pending action is never cleared.
 */
export function settleRejectedCreateSubtaskAction(parent, pendingActionId) {
    const pending = parent.pendingAction;
    if (parent.status === "completed") {
        return parent;
    }
    if (pending?.kind !== "create_subtask" || pending.actionId !== pendingActionId) {
        return parent;
    }
    return { ...parent, pendingAction: undefined };
}
export function delegateTaskToChild(parent, childId, awaitedChildStatus) {
    let base = parent;
    if (parent.status === "delegated") {
        if (awaitedChildStatus !== "interrupted") {
            throw new LifecycleTransitionError(`Cannot re-delegate task ${parent.id}: existing child ${parent.awaitingChildId} is ${awaitedChildStatus}, not interrupted`);
        }
        base = {
            ...parent,
            status: "active",
            awaitingChildId: undefined,
            delegatedToId: undefined,
        };
    }
    assertValidTransition(base.status, "delegated");
    return {
        ...base,
        status: "delegated",
        delegatedToId: childId,
        awaitingChildId: childId,
        childIds: Array.from(new Set([...(base.childIds ?? []), childId])),
    };
}
export function interruptDelegatedChild(parent, child) {
    if (parent.status !== "delegated" || parent.awaitingChildId !== child.id) {
        throw new LifecycleTransitionError(`Task ${parent.id} is not delegated to child ${child.id}`);
    }
    assertValidTransition(child.status, "interrupted");
    return { ...child, status: "interrupted" };
}
export function completeDelegatedChild(parent, child, completionResultSummary) {
    if (!parentAwaitsChild(parent, child.id)) {
        throw new LifecycleTransitionError(`Task ${parent.id} is not delegated to child ${child.id}`);
    }
    assertValidTransition(child.status, "completed");
    if (parent.status !== "active")
        assertValidTransition(parent.status, "active");
    return {
        child: {
            ...child,
            status: "completed",
            completionResultSummary,
        },
        parent: {
            ...parent,
            status: "active",
            completedByChildId: child.id,
            completionResultSummary,
            awaitingChildId: undefined,
            delegatedToId: undefined,
            childIds: Array.from(new Set([...(parent.childIds ?? []), child.id])),
        },
    };
}
export function abandonDelegatedChild(parent, child) {
    if (parent.status !== "delegated" || parent.awaitingChildId !== child.id) {
        throw new LifecycleTransitionError(`Task ${parent.id} is not delegated to child ${child.id}`);
    }
    if (child.status !== "interrupted") {
        throw new LifecycleTransitionError(`Cannot abandon child ${child.id} with status ${child.status}`);
    }
    assertValidTransition(parent.status, "active");
    return {
        child: { ...child, parentTaskId: undefined, rootTaskId: undefined },
        parent: {
            ...parent,
            status: "active",
            awaitingChildId: undefined,
            delegatedToId: undefined,
        },
    };
}
/**
 * True when a parent record still delegates to and awaits this child. Only
 * completeDelegatedChild may record a still-awaited child "completed", and it
 * frees the parent in the same atomic step (#2677). Any other "completed"
 * write over such a child poisons the return gate: every later
 * attempt_completion reads "completed", skips the handoff as a stale replay,
 * and the result never reaches the orchestrator.
 */
export function parentStillAwaitsChild(child, getParent) {
    if (!child.parentTaskId) {
        return false;
    }
    return parentAwaitsChild(getParent(child.parentTaskId), child.id);
}
/** Checks whether the parent still owns the return from this child. */
export function parentAwaitsChild(parent, childTaskId) {
    if (!parent) {
        return false;
    }
    return (parent.status === "delegated" || parent.status === "active") && parent.awaitingChildId === childTaskId;
}
//# sourceMappingURL=taskLifecycle.js.map