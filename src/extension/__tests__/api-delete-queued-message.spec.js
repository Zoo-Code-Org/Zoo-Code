import { describe, it, expect, vi, beforeEach } from "vitest";
import { API } from "../api";
import { makeClineProviderFactory } from "../../test-utils/provider";
vi.mock("vscode");
vi.mock("../../core/webview/ClineProvider");
describe("API - DeleteQueuedMessage Command", () => {
    let api;
    let mockOutputChannel;
    let mockProvider;
    let mockRemoveMessage;
    let mockLog;
    beforeEach(() => {
        mockOutputChannel = {
            appendLine: vi.fn(),
        };
        mockRemoveMessage = vi.fn().mockReturnValue(true);
        mockProvider = {
            context: {},
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
            on: vi.fn(),
            getCurrentTaskStack: vi.fn().mockReturnValue([]),
            getCurrentTask: vi.fn().mockReturnValue({
                messageQueueService: {
                    removeMessage: mockRemoveMessage,
                },
            }),
            viewLaunched: true,
        };
        mockLog = vi.fn();
        api = new API(mockOutputChannel, mockProvider, makeClineProviderFactory(), undefined, true);
        Object.assign(api, { log: mockLog });
    });
    it("should remove a queued message by id", () => {
        const messageId = "msg-abc-123";
        api.deleteQueuedMessage(messageId);
        expect(mockRemoveMessage).toHaveBeenCalledWith(messageId);
        expect(mockRemoveMessage).toHaveBeenCalledTimes(1);
    });
    it("should handle missing current task gracefully and log a message", () => {
        ;
        mockProvider.getCurrentTask.mockReturnValue(undefined);
        // Should not throw
        expect(() => api.deleteQueuedMessage("msg-abc-123")).not.toThrow();
        expect(mockLog).toHaveBeenCalledWith("[API#deleteQueuedMessage] no current task; ignoring delete for messageId msg-abc-123");
        expect(mockRemoveMessage).not.toHaveBeenCalled();
    });
    it("should handle non-existent message id gracefully", () => {
        mockRemoveMessage.mockReturnValue(false);
        // Should not throw even when removeMessage returns false
        expect(() => api.deleteQueuedMessage("non-existent-id")).not.toThrow();
        expect(mockRemoveMessage).toHaveBeenCalledWith("non-existent-id");
    });
});
//# sourceMappingURL=api-delete-queued-message.spec.js.map