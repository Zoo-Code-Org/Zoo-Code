import { Task } from "../Task";
import * as autoApprovalModule from "../../auto-approval";
import { setAbortLatch } from "../../../test-utils/run-state";
// Contract test for issue 2906: Task.ask must hand checkAutoApproval the
// asking task's own mode. Without it every new_task ask counts as
// cross-mode, so same-mode delegations stop auto-approving on the subtask
// setting alone. This test pins that wiring.
vi.mock("../../auto-approval", async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, checkAutoApproval: vi.fn(actual.checkAutoApproval) };
});
describe("Task.ask forwards the task's own mode to checkAutoApproval", () => {
    async function createTask() {
        const task = Object.create(Task.prototype, {
            taskId: { value: "task-current-mode", enumerable: true },
            instanceId: { value: "instance-current-mode", enumerable: true },
        });
        setAbortLatch(task, false);
        // Private ask-flow fields, set through bracket notation.
        const fields = task;
        fields["clineMessages"] = [];
        fields["askResponse"] = undefined;
        fields["askResponseText"] = undefined;
        fields["askResponseImages"] = undefined;
        fields["lastMessageTs"] = undefined;
        // The task runs in the restricted mode of the issue.
        fields["_taskMode"] = "ask";
        fields["taskModeReady"] = Promise.resolve();
        const { MessageQueueService } = await import("../../message-queue/MessageQueueService");
        fields["messageQueueService"] = new MessageQueueService();
        fields["addToClineMessages"] = vi.fn(async () => { });
        fields["saveClineMessages"] = vi.fn(async () => { });
        fields["updateClineMessage"] = vi.fn(async () => { });
        fields["cancelAutoApprovalTimeout"] = vi.fn(() => { });
        fields["checkpointSave"] = vi.fn(async () => { });
        fields["emit"] = vi.fn();
        fields["providerRef"] = {
            deref: () => ({ getState: async () => ({ autoApprovalEnabled: true, alwaysAllowSubtasks: true }) }),
        };
        return task;
    }
    it("passes currentMode for a tool ask", async () => {
        const task = await createTask();
        const spy = vi.mocked(autoApprovalModule.checkAutoApproval);
        const askPromise = task.ask("tool", JSON.stringify({ tool: "newTask", modeSlug: "code" }), false);
        await vi.waitFor(() => expect(spy).toHaveBeenCalled());
        expect(spy.mock.calls[0][0]).toMatchObject({ ask: "tool", currentMode: "ask" });
        task.approveAsk();
        await askPromise;
    });
});
//# sourceMappingURL=ask-current-mode.spec.js.map