import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("vscode", () => ({
    window: {
        showWarningMessage: vi.fn(),
        showErrorMessage: vi.fn(),
    },
    workspace: {
        workspaceFolders: [{ uri: { fsPath: "/mock/workspace" } }],
        getConfiguration: vi.fn().mockReturnValue({
            get: vi.fn(),
            update: vi.fn(),
        }),
    },
    Uri: {
        file: vi.fn((p) => ({ fsPath: p })),
    },
    env: {
        uriScheme: "vscode",
    },
}));
const { mockAcceptAll, mockRejectAll } = vi.hoisted(() => ({
    mockAcceptAll: vi.fn(),
    mockRejectAll: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../integrations/editor/PendingChangesManager", () => ({
    PendingChangesManager: {
        getInstance: () => ({
            acceptAll: mockAcceptAll,
            rejectAll: mockRejectAll,
        }),
    },
}));
vi.mock("../../task-persistence", async (importOriginal) => ({
    ...(await importOriginal()),
    saveTaskMessages: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../checkpointRestoreHandler", () => ({
    handleCheckpointRestoreOperation: vi.fn(),
}));
import { webviewMessageHandler } from "../webviewMessageHandler";
import { handleCheckpointRestoreOperation } from "../checkpointRestoreHandler";
import { MessageManager } from "../../message-manager";
describe("webviewMessageHandler - revertToMessage", () => {
    let mockTask;
    let rehydratedTask;
    let mockProvider;
    beforeEach(() => {
        vi.clearAllMocks();
        mockTask = {
            taskId: "task-revert-1",
            abort: false,
            clineMessages: [],
            apiConversationHistory: [],
            abortTask: vi.fn().mockImplementation(async () => {
                mockTask.abort = true;
            }),
            overwriteClineMessages: vi.fn().mockImplementation(async (msgs) => {
                mockTask.clineMessages = msgs;
            }),
            overwriteApiConversationHistory: vi.fn().mockImplementation(async (msgs) => {
                mockTask.apiConversationHistory = msgs;
            }),
            messageManager: undefined,
        };
        mockTask.messageManager = new MessageManager(mockTask);
        rehydratedTask = {
            taskId: "task-revert-1",
            clineMessages: [{ ts: 500, type: "say", say: "text", text: "Initial" }],
        };
        mockProvider = {
            getCurrentTask: vi.fn().mockReturnValue(mockTask),
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: { id: "task-revert-1" } }),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue(rehydratedTask),
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
            postStateToWebview: vi.fn().mockResolvedValue(undefined),
            contextProxy: {
                getValue: vi.fn(),
                setValue: vi.fn(),
                globalStorageUri: { fsPath: "/mock/storage" },
            },
            log: vi.fn(),
        };
    });
    it("aborts task, rejects pending file edits, rewinds agent messages, and rehydrates when no checkpoint exists", async () => {
        mockTask.clineMessages = [
            { ts: 500, type: "say", say: "text", text: "Initial" },
            { ts: 1000, type: "say", say: "user_feedback", text: "Create demo" },
            { ts: 1500, type: "say", say: "text", text: "Working..." },
            { ts: 2000, type: "ask", ask: "completion_result", text: "Done" },
        ];
        mockTask.apiConversationHistory = [
            { ts: 500, role: "user", content: [{ type: "text", text: "Initial" }] },
            { ts: 1000, role: "user", content: [{ type: "text", text: "Create demo" }] },
            { ts: 1500, role: "assistant", content: [{ type: "text", text: "Done" }] },
        ];
        await webviewMessageHandler(mockProvider, { type: "revertToMessage", value: 1000 });
        expect(mockTask.abortTask).toHaveBeenCalledOnce();
        expect(mockRejectAll).toHaveBeenCalledExactlyOnceWith("task-revert-1", 1000);
        expect(mockAcceptAll).not.toHaveBeenCalled();
        expect(mockTask.clineMessages).toEqual([{ ts: 500, type: "say", say: "text", text: "Initial" }]);
        expect(mockTask.apiConversationHistory).toHaveLength(1);
        expect(mockProvider.createTaskWithHistoryItem).toHaveBeenCalledWith({ id: "task-revert-1" });
        expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(expect.objectContaining({
            type: "invoke",
            invoke: "setChatBoxMessage",
            text: "Create demo",
        }));
        expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "focusInput",
        });
    });
    it("restores checkpoint and clears pending tracking only for the active task when checkpoint exists", async () => {
        mockTask.clineMessages = [
            { ts: 500, type: "say", say: "text", text: "Initial" },
            { ts: 1000, type: "say", say: "user_feedback", text: "Edit file" },
            { ts: 1100, type: "say", say: "checkpoint_saved", text: "hash-before-edit" },
            { ts: 1500, type: "say", say: "text", text: "Edited" },
        ];
        vi.mocked(handleCheckpointRestoreOperation).mockImplementationOnce(async () => {
            ;
            mockProvider.getCurrentTask.mockReturnValue(rehydratedTask);
        });
        await webviewMessageHandler(mockProvider, { type: "revertToMessage", value: 1000 });
        expect(handleCheckpointRestoreOperation).toHaveBeenCalledWith(expect.objectContaining({
            messageTs: 1000,
            checkpoint: { hash: "hash-before-edit" },
            operation: "delete",
        }));
        expect(mockAcceptAll).toHaveBeenCalledExactlyOnceWith("task-revert-1");
        expect(mockRejectAll).not.toHaveBeenCalled();
        expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(expect.objectContaining({
            type: "invoke",
            invoke: "setChatBoxMessage",
            text: "Edit file",
        }));
    });
    it("does not restore input or clear pending changes if checkpoint restoration did not remove the target message", async () => {
        mockTask.clineMessages = [
            { ts: 500, type: "say", say: "text", text: "Initial" },
            { ts: 1000, type: "say", say: "user_feedback", text: "Edit file" },
            { ts: 1100, type: "say", say: "checkpoint_saved", text: "hash-before-edit" },
        ];
        vi.mocked(handleCheckpointRestoreOperation).mockRejectedValueOnce(new Error("Missing commit"));
        await webviewMessageHandler(mockProvider, { type: "revertToMessage", value: 1000 });
        expect(mockAcceptAll).not.toHaveBeenCalled();
        expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled();
    });
});
//# sourceMappingURL=webviewMessageHandler.revert.spec.js.map