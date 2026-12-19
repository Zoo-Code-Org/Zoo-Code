import deepEqual from "fast-deep-equal";
import { attachedMcpToolNamesSchema, historyItemSchema } from "@roo-code/types";
import { VALID_TASK_STATUS_TRANSITIONS } from "./taskLifecycle";
export class DeltaRejectedError extends Error {
    taskId;
    diskStatus;
    attemptedStatus;
    constructor(taskId, diskStatus, attemptedStatus) {
        super(`Delta rejected for task ${taskId}: disk status ${diskStatus} rejects transition to ${attemptedStatus}`);
        this.taskId = taskId;
        this.diskStatus = diskStatus;
        this.attemptedStatus = attemptedStatus;
        this.name = "DeltaRejectedError";
    }
}
export function computeHistoryDelta(cached, incoming) {
    const delta = Object.fromEntries(Object.entries(incoming).filter(([key, value]) => !deepEqual(value, cached[key])));
    // Keep the attachment generation with its snapshot even when the cache matches.
    if ("attachedMcpToolNames" in incoming || incoming.mcpToolSelectionEpoch !== undefined) {
        delta.mcpToolSelectionEpoch = incoming.mcpToolSelectionEpoch ?? 0;
        delta.attachedMcpToolNames = incoming.attachedMcpToolNames;
        delta.mcpToolSelectionMessageIndex = incoming.mcpToolSelectionMessageIndex;
        delta.mcpToolSelectionCursorEpoch = incoming.mcpToolSelectionCursorEpoch;
    }
    return delta;
}
export function mergeHistoryDelta(existing, incoming, delta) {
    if (!existing || typeof existing !== "object" || !("id" in existing)) {
        return incoming;
    }
    const disk = existing;
    const normalizedDelta = { ...delta };
    if ("status" in delta) {
        const diskStatus = disk.status ?? "active";
        const attemptedStatus = delta.status ?? "active";
        if (attemptedStatus !== diskStatus) {
            const validTargets = VALID_TASK_STATUS_TRANSITIONS[diskStatus];
            if (!validTargets.includes(attemptedStatus)) {
                throw new DeltaRejectedError(disk.id, diskStatus, attemptedStatus);
            }
        }
        normalizedDelta.status = attemptedStatus;
    }
    const merged = { ...disk, ...normalizedDelta };
    // Replace on a new generation, union within it, and ignore older snapshots.
    const diskEpoch = disk.mcpToolSelectionEpoch ?? 0;
    const snapshotEpoch = normalizedDelta.mcpToolSelectionEpoch ?? 0;
    const diskNames = attachedMcpToolNamesSchema.parse(disk.attachedMcpToolNames);
    if (snapshotEpoch < diskEpoch) {
        merged.mcpToolSelectionMessageIndex = disk.mcpToolSelectionMessageIndex;
        merged.mcpToolSelectionCursorEpoch = disk.mcpToolSelectionCursorEpoch;
        merged.mcpToolSelectionEpoch = disk.mcpToolSelectionEpoch;
        merged.attachedMcpToolNames = diskNames;
    }
    else if (snapshotEpoch === diskEpoch) {
        mergeCursor(disk, normalizedDelta, merged);
        const snapshotNames = normalizedDelta.attachedMcpToolNames;
        merged.attachedMcpToolNames = diskNames;
        if (snapshotNames !== undefined) {
            merged.attachedMcpToolNames = diskNames ? [...new Set([...diskNames, ...snapshotNames])] : snapshotNames;
        }
    }
    else {
        merged.mcpToolSelectionMessageIndex = normalizedDelta.mcpToolSelectionMessageIndex;
        merged.attachedMcpToolNames = normalizedDelta.attachedMcpToolNames;
    }
    if (normalizedDelta.childIds && disk.childIds) {
        merged.childIds = [...new Set([...disk.childIds, ...normalizedDelta.childIds])];
    }
    return merged;
}
/** Spec: McpRankCursor Save. A newer cursor generation replaces the index. The same one keeps the maximum. */
function mergeCursor(disk, snapshot, merged) {
    const shape = historyItemSchema.shape;
    const diskCursor = shape.mcpToolSelectionMessageIndex.parse(disk.mcpToolSelectionMessageIndex);
    const diskGeneration = shape.mcpToolSelectionCursorEpoch.parse(disk.mcpToolSelectionCursorEpoch) ?? 0;
    const snapshotCursor = snapshot.mcpToolSelectionMessageIndex;
    const snapshotGeneration = snapshot.mcpToolSelectionCursorEpoch ?? 0;
    if (snapshotGeneration < diskGeneration) {
        merged.mcpToolSelectionMessageIndex = diskCursor;
        merged.mcpToolSelectionCursorEpoch = diskGeneration;
    }
    else if (snapshotGeneration > diskGeneration || diskCursor === undefined) {
        merged.mcpToolSelectionMessageIndex = snapshotCursor;
    }
    else {
        merged.mcpToolSelectionMessageIndex = Math.max(diskCursor, snapshotCursor ?? -1);
    }
}
//# sourceMappingURL=taskStoreConcurrency.js.map