import { abandonDelegatedChild, completeDelegatedChild, delegateTaskToChild, interruptDelegatedChild, LifecycleTransitionError, parentAwaitsChild, parentStillAwaitsChild, settleRejectedCreateSubtaskAction, } from "../taskLifecycle";
function item(id, overrides = {}) {
    return {
        id,
        number: 1,
        ts: 1,
        task: id,
        tokensIn: 0,
        tokensOut: 0,
        totalCost: 0,
        status: "active",
        ...overrides,
    };
}
describe("task lifecycle transitions", () => {
    it("delegates an active parent and retains child history", () => {
        const parent = delegateTaskToChild(item("parent", { childIds: ["older"] }), "child");
        expect(parent).toMatchObject({
            status: "delegated",
            awaitingChildId: "child",
            delegatedToId: "child",
            childIds: ["older", "child"],
        });
    });
    it("treats a legacy unset status as active when delegating", () => {
        expect(delegateTaskToChild(item("parent", { status: undefined }), "child")).toMatchObject({
            status: "delegated",
            awaitingChildId: "child",
            delegatedToId: "child",
        });
    });
    it("allows re-delegation only after the previous child is interrupted", () => {
        const parent = item("parent", {
            status: "delegated",
            awaitingChildId: "old-child",
            delegatedToId: "old-child",
            childIds: ["old-child"],
        });
        expect(() => delegateTaskToChild(parent, "new-child", "active")).toThrow(/not interrupted/);
        expect(delegateTaskToChild(parent, "new-child", "interrupted")).toMatchObject({
            status: "delegated",
            awaitingChildId: "new-child",
            childIds: ["old-child", "new-child"],
        });
    });
    it("interrupts a child without clearing the parent's ownership", () => {
        const parent = item("parent", { status: "delegated", awaitingChildId: "child", delegatedToId: "child" });
        const child = item("child", { parentTaskId: "parent" });
        expect(interruptDelegatedChild(parent, child)).toMatchObject({ status: "interrupted", parentTaskId: "parent" });
    });
    it("completes only the child the parent still awaits", () => {
        const parent = item("parent", { status: "delegated", awaitingChildId: "new-child", delegatedToId: "new-child" });
        const staleChild = item("old-child", { status: "interrupted", parentTaskId: "parent" });
        expect(() => completeDelegatedChild(parent, staleChild, "stale result")).toThrow(/not delegated to child/);
        const child = item("new-child", { parentTaskId: "parent" });
        const completed = completeDelegatedChild(parent, child, "result");
        expect(completed.child.status).toBe("completed");
        expect(completed.parent).toMatchObject({
            status: "active",
            completedByChildId: "new-child",
            awaitingChildId: undefined,
        });
    });
    it("repairs an active parent that still awaits the returning child", () => {
        const parent = item("parent", { status: "active", awaitingChildId: "child", delegatedToId: "child" });
        const child = item("child", { status: "interrupted", parentTaskId: "parent" });
        expect(completeDelegatedChild(parent, child, "result").parent).toMatchObject({
            status: "active",
            completedByChildId: "child",
            awaitingChildId: undefined,
        });
    });
    it.each(["interrupted", "completed", undefined])("rejects child completion when the matching parent has status %s", (status) => {
        const parent = item("parent", { status, awaitingChildId: "child" });
        const child = item("child", { parentTaskId: "parent" });
        expect(() => completeDelegatedChild(parent, child, "result")).toThrow(LifecycleTransitionError);
    });
    it("abandons only an interrupted child and clears both sides of the live link", () => {
        const parent = item("parent", { status: "delegated", awaitingChildId: "child", delegatedToId: "child" });
        const activeChild = item("child", { parentTaskId: "parent", rootTaskId: "parent" });
        expect(() => abandonDelegatedChild(parent, activeChild)).toThrow(/status active/);
        const abandoned = abandonDelegatedChild(parent, { ...activeChild, status: "interrupted" });
        expect(abandoned.parent).toMatchObject({ status: "active", awaitingChildId: undefined });
        expect(abandoned.child).toMatchObject({ parentTaskId: undefined, rootTaskId: undefined });
    });
});
describe("settleRejectedCreateSubtaskAction", () => {
    const createSubtaskAction = {
        kind: "create_subtask",
        actionId: "create-action",
        approvalText: "{}",
        mode: "code",
        message: "Do something",
        todos: [],
    };
    it("clears only the matching pending create_subtask action", () => {
        const parent = item("parent", {
            status: "interrupted",
            parentTaskId: "root",
            rootTaskId: "root",
            awaitingChildId: undefined,
            tokensIn: 12,
            totalCost: 0.5,
            pendingAction: createSubtaskAction,
        });
        const settled = settleRejectedCreateSubtaskAction(parent, "create-action");
        expect(settled).toEqual({
            ...parent,
            pendingAction: undefined,
        });
        expect(settled).toMatchObject({
            status: "interrupted",
            parentTaskId: "root",
            rootTaskId: "root",
            tokensIn: 12,
            totalCost: 0.5,
        });
    });
    it("never clears a replacement action with a different ID", () => {
        const parent = item("parent", {
            status: "interrupted",
            pendingAction: { ...createSubtaskAction, actionId: "replacement-action" },
        });
        expect(settleRejectedCreateSubtaskAction(parent, "stale-action")).toBe(parent);
    });
    it("never clears a pending action of a different kind", () => {
        const parent = item("parent", {
            pendingAction: {
                kind: "finish_subtask",
                actionId: "create-action",
                approvalText: "{}",
                parentTaskId: "root",
                result: "done",
            },
        });
        expect(settleRejectedCreateSubtaskAction(parent, "create-action")).toBe(parent);
    });
    it("leaves a record without a pending action unchanged", () => {
        const parent = item("parent", { status: "interrupted" });
        expect(settleRejectedCreateSubtaskAction(parent, "create-action")).toBe(parent);
    });
    it("never mutates a completed record", () => {
        const parent = item("parent", { status: "completed", pendingAction: createSubtaskAction });
        expect(settleRejectedCreateSubtaskAction(parent, "create-action")).toBe(parent);
    });
    it("rejects an interrupted parent's delegation with a typed transition error", () => {
        const parent = item("parent", { status: "interrupted", pendingAction: createSubtaskAction });
        expect(() => delegateTaskToChild(parent, "child")).toThrow(LifecycleTransitionError);
        expect(() => delegateTaskToChild(parent, "child")).toThrow("Invalid task status transition: interrupted → delegated");
    });
});
describe("parentStillAwaitsChild", () => {
    it.each(["active", "delegated", "interrupted", "completed", undefined])("uses the parent status %s when the child identity matches", (status) => {
        const parent = item("parent", { status, awaitingChildId: "child" });
        const child = item("child", { parentTaskId: "parent" });
        const expected = status === "active" || status === "delegated";
        expect(parentAwaitsChild(parent, child.id)).toBe(expected);
        expect(parentStillAwaitsChild(child, () => parent)).toBe(expected);
    });
    it("sees a delegated parent awaiting the child", () => {
        const parent = item("parent", { status: "delegated", awaitingChildId: "child" });
        const child = item("child", { parentTaskId: "parent" });
        expect(parentStillAwaitsChild(child, (id) => (id === "parent" ? parent : undefined))).toBe(true);
    });
    it("sees a reopened parent that still awaits the child", () => {
        const parent = item("parent", { status: "active", awaitingChildId: "child" });
        const child = item("child", { parentTaskId: "parent" });
        expect(parentStillAwaitsChild(child, (id) => (id === "parent" ? parent : undefined))).toBe(true);
    });
    it("does not see a parent awaiting a different child", () => {
        const parent = item("parent", { status: "delegated", awaitingChildId: "other-child" });
        const child = item("child", { parentTaskId: "parent" });
        expect(parentAwaitsChild(parent, child.id)).toBe(false);
        expect(parentStillAwaitsChild(child, (id) => (id === "parent" ? parent : undefined))).toBe(false);
    });
    it("does not see a parent whose awaiting id is unset", () => {
        const parent = item("parent", { status: "delegated", awaitingChildId: undefined });
        const child = item("child", { parentTaskId: "parent" });
        expect(parentAwaitsChild(parent, child.id)).toBe(false);
        expect(parentStillAwaitsChild(child, (id) => (id === "parent" ? parent : undefined))).toBe(false);
    });
    it("does not see a parent for a top-level task", () => {
        const child = item("child");
        expect(parentStillAwaitsChild(child, () => undefined)).toBe(false);
    });
    it("does not see a missing parent record", () => {
        const child = item("child", { parentTaskId: "parent" });
        expect(parentAwaitsChild(undefined, child.id)).toBe(false);
        expect(parentStillAwaitsChild(child, () => undefined)).toBe(false);
    });
});
//# sourceMappingURL=taskLifecycle.spec.js.map