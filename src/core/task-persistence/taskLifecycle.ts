import type { HistoryItem } from "@roo-code/types"

/** Valid status values for a task's HistoryItem. */
export type HistoryItemStatus = NonNullable<HistoryItem["status"]>

export const VALID_TASK_STATUS_TRANSITIONS: Readonly<Record<HistoryItemStatus, readonly HistoryItemStatus[]>> = {
	active: ["delegated", "completed", "interrupted"],
	delegated: ["active"],
	interrupted: ["completed"],
	completed: [],
}

export class LifecycleTransitionError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "LifecycleTransitionError"
	}
}

export function assertValidTransition(from: HistoryItemStatus | undefined, to: HistoryItemStatus): void {
	const fromStatus: HistoryItemStatus = from ?? "active"
	if (!VALID_TASK_STATUS_TRANSITIONS[fromStatus].includes(to)) {
		throw new LifecycleTransitionError(`Invalid task status transition: ${fromStatus} → ${to}`)
	}
}

/**
 * Settles the pending create_subtask action whose delegation the authoritative
 * parent record rejected (#1714). Only the exact matching action ID is cleared;
 * status, lineage, accounting, and unrelated fields are preserved. A replaced
 * or different-kind pending action is never cleared.
 */
export function settleRejectedCreateSubtaskAction(parent: HistoryItem, pendingActionId: string): HistoryItem {
	const pending = parent.pendingAction
	if (parent.status === "completed") {
		return parent
	}
	if (pending?.kind !== "create_subtask" || pending.actionId !== pendingActionId) {
		return parent
	}
	return { ...parent, pendingAction: undefined }
}

export function delegateTaskToChild(
	parent: HistoryItem,
	childId: string,
	awaitedChildStatus?: HistoryItemStatus,
): HistoryItem {
	let base = parent
	if (parent.status === "delegated") {
		if (awaitedChildStatus !== "interrupted") {
			throw new LifecycleTransitionError(
				`Cannot re-delegate task ${parent.id}: existing child ${parent.awaitingChildId} is ${awaitedChildStatus}, not interrupted`,
			)
		}
		base = {
			...parent,
			status: "active",
			awaitingChildId: undefined,
			delegatedToId: undefined,
		}
	}

	assertValidTransition(base.status, "delegated")
	return {
		...base,
		status: "delegated",
		delegatedToId: childId,
		awaitingChildId: childId,
		childIds: Array.from(new Set([...(base.childIds ?? []), childId])),
	}
}

export function interruptDelegatedChild(parent: HistoryItem, child: HistoryItem): HistoryItem {
	if (parent.status !== "delegated" || parent.awaitingChildId !== child.id) {
		throw new LifecycleTransitionError(`Task ${parent.id} is not delegated to child ${child.id}`)
	}
	assertValidTransition(child.status, "interrupted")
	return { ...child, status: "interrupted" }
}

export function completeDelegatedChild(
	parent: HistoryItem,
	child: HistoryItem,
	completionResultSummary: string,
): { parent: HistoryItem; child: HistoryItem } {
	if (!parentAwaitsChild(parent, child.id)) {
		throw new LifecycleTransitionError(`Task ${parent.id} is not delegated to child ${child.id}`)
	}
	assertValidTransition(child.status, "completed")
	if (parent.status !== "active") assertValidTransition(parent.status, "active")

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
	}
}

export function abandonDelegatedChild(
	parent: HistoryItem,
	child: HistoryItem,
): { parent: HistoryItem; child: HistoryItem } {
	if (parent.status !== "delegated" || parent.awaitingChildId !== child.id) {
		throw new LifecycleTransitionError(`Task ${parent.id} is not delegated to child ${child.id}`)
	}
	if (child.status !== "interrupted") {
		throw new LifecycleTransitionError(`Cannot abandon child ${child.id} with status ${child.status}`)
	}
	assertValidTransition(parent.status, "active")

	return {
		child: { ...child, parentTaskId: undefined, rootTaskId: undefined },
		parent: {
			...parent,
			status: "active",
			awaitingChildId: undefined,
			delegatedToId: undefined,
		},
	}
}

/**
 * Ownership of a restored task's provider-profile pin: the user's global profile
 * choice governs a root task, while a delegated child keeps the task-local pin
 * delegation assigned it (delegation never changes the global profile).
 */
export type RestoreProfileOrigin = "user" | "delegated-child"

export function restoredProfileOriginOf(record: Pick<HistoryItem, "parentTaskId">): RestoreProfileOrigin {
	return record.parentTaskId ? "delegated-child" : "user"
}

/**
 * The one sanctioned way to rewrite a persisted task's profile pin: a copy that
 * patches only apiConfigName. A refresh routed through this reducer cannot revert
 * newer token counts or timestamps, and cannot serialize the live rootTask/
 * parentTask references the cancel-rehydrate path attaches to history items.
 * An absent or empty name keeps the record unchanged, so applying a decision
 * without a refresh is a no-op on the persisted record.
 */
export function repinTaskProfilePin(record: HistoryItem, apiConfigName: string | undefined): HistoryItem {
	return apiConfigName ? { ...record, apiConfigName } : record
}

/**
 * True when a parent record still delegates to and awaits this child. Only
 * completeDelegatedChild may record a still-awaited child "completed", and it
 * frees the parent in the same atomic step (#2677). Any other "completed"
 * write over such a child poisons the return gate: every later
 * attempt_completion reads "completed", skips the handoff as a stale replay,
 * and the result never reaches the orchestrator.
 */
export function parentStillAwaitsChild(
	child: HistoryItem,
	getParent: (parentTaskId: string) => HistoryItem | undefined,
): boolean {
	if (!child.parentTaskId) {
		return false
	}
	return parentAwaitsChild(getParent(child.parentTaskId), child.id)
}

/** Checks whether the parent still owns the return from this child. */
export function parentAwaitsChild(parent: HistoryItem | undefined, childTaskId: string): boolean {
	if (!parent) {
		return false
	}
	return (parent.status === "delegated" || parent.status === "active") && parent.awaitingChildId === childTaskId
}
