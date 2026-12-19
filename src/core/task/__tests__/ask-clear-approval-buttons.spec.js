import { Task } from "../Task";
import { setAbortLatch } from "../../../test-utils/run-state";
function buildTask(provider) {
    const task = Object.create(Task.prototype);
    setAbortLatch(task, false);
    task.clineMessages = [];
    task.askResponse = undefined;
    task.askResponseText = undefined;
    task.askResponseImages = undefined;
    task.lastMessageTs = undefined;
    task.addToClineMessages = vi.fn(async () => { });
    task.saveClineMessages = vi.fn(async () => { });
    task.updateClineMessage = vi.fn(async () => { });
    task.cancelAutoApprovalTimeout = vi.fn(() => { });
    task.checkpointSave = vi.fn(async () => { });
    task.emit = vi.fn();
    task.providerRef = { deref: () => provider };
    return task;
}
async function attachQueue(task) {
    const { MessageQueueService } = await import("../../message-queue/MessageQueueService");
    task.messageQueueService = new MessageQueueService();
}
describe("Task.ask auto-approval stamping", () => {
    it("stamps isAnswered:true on the message when a command ask is auto-approved", async () => {
        const postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        const provider = {
            postMessageToWebview,
            getState: async () => ({
                autoApprovalEnabled: true,
                alwaysAllowExecute: true,
                allowedCommands: ["echo"],
                deniedCommands: [],
            }),
        };
        const task = buildTask(provider);
        await attachQueue(task);
        const result = await task.ask("command", "echo hi", false);
        expect(result.response).toBe("yesButtonClicked");
        // The message must carry isAnswered:true so the webview never shows buttons.
        const addCall = task.addToClineMessages.mock.calls[0][0];
        expect(addCall.isAnswered).toBe(true);
        // clearApprovalButtons is no longer sent as a separate message.
        expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" });
    });
    it("stamps isAnswered:true on the message when a command ask is auto-denied", async () => {
        const postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        const provider = {
            postMessageToWebview,
            getState: async () => ({
                autoApprovalEnabled: true,
                alwaysAllowExecute: true,
                allowedCommands: [],
                deniedCommands: ["echo"],
            }),
        };
        const task = buildTask(provider);
        await attachQueue(task);
        const result = await task.ask("command", "echo hi", false);
        expect(result.response).toBe("noButtonClicked");
        const addCall = task.addToClineMessages.mock.calls[0][0];
        expect(addCall.isAnswered).toBe(true);
        expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" });
    });
    it("does not stamp isAnswered when the ask requires a manual decision", async () => {
        const postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        const provider = {
            postMessageToWebview,
            getState: async () => ({
                autoApprovalEnabled: false,
                alwaysAllowExecute: false,
                allowedCommands: [],
                deniedCommands: [],
            }),
        };
        const task = buildTask(provider);
        await attachQueue(task);
        const askPromise = task.ask("command", "echo hi", false);
        // Simulate the user clicking Run after the buttons are shown.
        setTimeout(() => {
            task.approveAsk();
        }, 0);
        await askPromise;
        const addCall = task.addToClineMessages.mock.calls[0][0];
        expect(addCall.isAnswered).toBeFalsy();
        expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" });
    });
    it("does not stamp isAnswered for the followup timeout branch", async () => {
        const postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        const provider = {
            postMessageToWebview,
            getState: async () => ({
                autoApprovalEnabled: true,
                alwaysAllowFollowupQuestions: true,
                followupAutoApproveTimeoutMs: 60_000,
            }),
        };
        const task = buildTask(provider);
        await attachQueue(task);
        const suggestions = JSON.stringify({ suggest: [{ answer: "yes" }] });
        const askPromise = task.ask("followup", suggestions, false);
        // Resolve the ask before the long timeout fires so the test completes.
        setTimeout(() => {
            task.approveAsk();
        }, 0);
        await askPromise;
        const addCall = task.addToClineMessages.mock.calls[0][0];
        expect(addCall.isAnswered).toBeFalsy();
        expect(postMessageToWebview).not.toHaveBeenCalledWith({ type: "clearApprovalButtons" });
    });
});
//# sourceMappingURL=ask-clear-approval-buttons.spec.js.map