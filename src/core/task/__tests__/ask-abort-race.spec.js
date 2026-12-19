import { checkAutoApproval } from "../../auto-approval";
import { MessageQueueService } from "../../message-queue/MessageQueueService";
import { Task } from "../Task";
import { setAbortLatch } from "../../../test-utils/run-state";
vi.mock("../../auto-approval", async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, checkAutoApproval: vi.fn(actual.checkAutoApproval) };
});
function buildTask(getState) {
    const task = Object.create(Task.prototype);
    setAbortLatch(task, false);
    task["clineMessages"] = [];
    task["lastMessageTs"] = undefined;
    task["addToClineMessages"] = vi.fn(async () => { });
    task["saveClineMessages"] = vi.fn(async () => true);
    task["updateClineMessage"] = vi.fn(async () => { });
    // Double assertion: `providerRef` is a `WeakRef<ClineProvider>`; `Task.ask` only calls `deref()` and `getState()`.
    task["providerRef"] = { deref: () => ({ getState }) };
    Object.defineProperty(task, "messageQueueService", { value: new MessageQueueService() });
    return task;
}
function deferred() {
    let release;
    const promise = new Promise((resolve) => {
        release = resolve;
    });
    return { promise, release };
}
describe("Task.ask abort during the auto-approval await", () => {
    it.each([
        ["complete", false],
        ["undefined", undefined],
        ["partial", true],
    ])("does not add an ask row when aborted mid-await (partial=%s)", async (_label, partial) => {
        const gate = deferred();
        const task = buildTask(async () => {
            await gate.promise;
            return { autoApprovalEnabled: true, alwaysAllowReadOnly: true };
        });
        const askPromise = task.ask("tool", JSON.stringify({ tool: "readFile" }), partial);
        setAbortLatch(task, true);
        gate.release();
        await expect(askPromise).rejects.toMatchObject({
            name: "Error",
            message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
        });
        expect(task["addToClineMessages"]).not.toHaveBeenCalled();
        expect(task["lastMessageTs"]).toBeUndefined();
    });
    it("does not add an ask row when aborted while checkAutoApproval is pending", async () => {
        const gate = deferred();
        vi.mocked(checkAutoApproval).mockImplementationOnce(async () => {
            await gate.promise;
            return { decision: "ask" };
        });
        const task = buildTask(async () => ({}));
        const askPromise = task.ask("tool", JSON.stringify({ tool: "readFile" }), false);
        await vi.waitFor(() => expect(checkAutoApproval).toHaveBeenCalled());
        setAbortLatch(task, true);
        gate.release();
        await expect(askPromise).rejects.toMatchObject({
            name: "Error",
            message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
        });
        expect(task["addToClineMessages"]).not.toHaveBeenCalled();
        expect(task["lastMessageTs"]).toBeUndefined();
    });
    it.each([
        ["partial update", true],
        ["partial completion", false],
    ])("leaves an existing partial row untouched on %s when aborted mid-await", async (_label, partial) => {
        const gate = deferred();
        const task = buildTask(async () => {
            await gate.promise;
            return {};
        });
        const original = { ts: 1, type: "ask", ask: "followup", text: "old", partial: true };
        task["clineMessages"] = [{ ...original }];
        const askPromise = task.ask("followup", "new", partial);
        setAbortLatch(task, true);
        gate.release();
        await expect(askPromise).rejects.toMatchObject({
            name: "Error",
            message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
        });
        expect(task["clineMessages"]).toEqual([original]);
        expect(task["saveClineMessages"]).not.toHaveBeenCalled();
        expect(task["updateClineMessage"]).not.toHaveBeenCalled();
        expect(task["lastMessageTs"]).toBeUndefined();
    });
    it("releases the claimed queued message when aborted mid-await", async () => {
        const gate = deferred();
        const task = buildTask(async () => {
            await gate.promise;
            return {};
        });
        task.messageQueueService.addMessage("queued feedback");
        const askPromise = task.ask("followup", "Q?", false);
        setAbortLatch(task, true);
        gate.release();
        await expect(askPromise).rejects.toMatchObject({
            name: "Error",
            message: `[RooCode#ask] task ${task.taskId}.${task.instanceId} aborted`,
        });
        expect(task["addToClineMessages"]).not.toHaveBeenCalled();
        expect(task.messageQueueService.claimNextMessage()?.text).toBe("queued feedback");
    });
});
//# sourceMappingURL=ask-abort-race.spec.js.map