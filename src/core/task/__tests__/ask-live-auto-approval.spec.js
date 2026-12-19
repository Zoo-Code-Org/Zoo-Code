import { Task } from "../Task";
import { setAbortLatch } from "../../../test-utils/run-state";
import { MessageQueueService } from "../../message-queue/MessageQueueService";
const access = (task) => task;
describe("Task.reevaluatePendingAutoApproval", () => {
    function createTask(stateRef) {
        const task = Object.create(Task.prototype, {
            taskId: { value: "task-live-auto", enumerable: true },
            instanceId: { value: "instance-live-auto", enumerable: true },
            cwd: { value: "/tmp/workspace", enumerable: true, configurable: true },
        });
        setAbortLatch(task, false);
        const t = access(task);
        t.clineMessages = [];
        t.askResponse = undefined;
        t.askResponseText = undefined;
        t.askResponseImages = undefined;
        t.lastMessageTs = undefined;
        t.messageQueueService = new MessageQueueService();
        t.addToClineMessages = vi.fn(async (msg) => {
            t.clineMessages.push(msg);
        });
        t.saveClineMessages = vi.fn(async () => { });
        t.updateClineMessage = vi.fn(async () => { });
        t.cancelAutoApprovalTimeout = vi.fn(() => {
            if (t.autoApprovalTimeoutRef) {
                clearTimeout(t.autoApprovalTimeoutRef);
                t.autoApprovalTimeoutRef = undefined;
            }
        });
        t.checkpointSave = vi.fn(async () => { });
        t.emit = vi.fn();
        t.providerRef = {
            deref: () => ({
                getState: async () => stateRef.current,
            }),
        };
        return task;
    }
    it("immediately approves a blocked tool ask when alwaysAllowWrite is enabled mid-session", async () => {
        const stateRef = {
            current: {
                autoApprovalEnabled: true,
                alwaysAllowWrite: false,
            },
        };
        const task = createTask(stateRef);
        const t = access(task);
        const payload = JSON.stringify({ tool: "editedExistingFile", path: "src/app.ts" });
        const askPromise = task.ask("tool", payload, false);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(t.pendingAskForAutoApproval).toBeDefined();
        stateRef.current = { autoApprovalEnabled: true, alwaysAllowWrite: true };
        await task.reevaluatePendingAutoApproval();
        const result = await askPromise;
        expect(result.response).toBe("yesButtonClicked");
        expect(t.clineMessages[0].isAnswered).toBe(true);
        expect(t.clineMessages[0].autoApprovalDecision).toBe("approve");
    });
    it("cancels an active followup auto-approval timer when autoApprovalEnabled is turned off", async () => {
        const stateRef = {
            current: {
                autoApprovalEnabled: true,
                alwaysAllowFollowupQuestions: true,
                followupAutoApproveTimeoutMs: 5000,
            },
        };
        const task = createTask(stateRef);
        const t = access(task);
        const payload = JSON.stringify({
            question: "Continue?",
            suggest: [{ answer: "Yes" }],
        });
        const askPromise = task.ask("followup", payload, false);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(t.autoApprovalTimeoutRef).toBeDefined();
        stateRef.current = {
            autoApprovalEnabled: false,
            alwaysAllowFollowupQuestions: true,
            followupAutoApproveTimeoutMs: 5000,
        };
        await task.reevaluatePendingAutoApproval();
        expect(t.cancelAutoApprovalTimeout).toHaveBeenCalled();
        expect(t.autoApprovalTimeoutRef).toBeUndefined();
        task.approveAsk();
        const result = await askPromise;
        expect(result.response).toBe("yesButtonClicked");
    });
});
//# sourceMappingURL=ask-live-auto-approval.spec.js.map