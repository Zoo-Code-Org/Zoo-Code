import { describe, it, expect, vi, beforeEach } from "vitest";
import { API } from "../api";
import { readTaskMessages, TaskMessagesReadError } from "../../core/task-persistence/taskMessages";
import { makeClineProviderFactory } from "../../test-utils/provider";
import { setPersistenceTraceSink } from "../../core/task-persistence/persistenceTrace";
vi.mock("vscode");
vi.mock("../../core/webview/ClineProvider");
vi.mock("../../core/task-persistence/taskMessages", async (importOriginal) => ({
    ...(await importOriginal()),
    readTaskMessages: vi.fn(),
}));
describe("API#hasTaskUiMessageText", () => {
    let api;
    let mockProvider;
    beforeEach(() => {
        vi.mocked(readTaskMessages).mockReset();
        // API logging only needs appendLine in this suite; a full OutputChannel fake would obscure the tested contract.
        const mockOutputChannel = {
            appendLine: vi.fn(),
        };
        // The method under test only reads contextProxy.globalStorageUri; the
        // remaining members exist so the API constructor's listener wiring works.
        mockProvider = {
            context: {},
            contextProxy: { globalStorageUri: { fsPath: "/mock/global/storage" } },
            taskHistoryStore: { get: vi.fn() },
            getTaskWithId: vi.fn().mockResolvedValue({}),
            on: vi.fn(),
        };
        api = new API(mockOutputChannel, mockProvider, makeClineProviderFactory());
    });
    it("returns true when a persisted ui message contains the text", async () => {
        vi.mocked(readTaskMessages).mockResolvedValue([
            { ts: 1, type: "say", say: "text", text: "done RESTART_PERSISTENCE_MARKER" },
        ]);
        await expect(api.hasTaskUiMessageText("task-1", "RESTART_PERSISTENCE_MARKER")).resolves.toBe(true);
        expect(readTaskMessages).toHaveBeenCalledWith({ taskId: "task-1", globalStoragePath: "/mock/global/storage" });
    });
    it("returns false when no persisted ui message contains the text", async () => {
        vi.mocked(readTaskMessages).mockResolvedValue([{ ts: 1, type: "say", say: "text", text: "unrelated" }]);
        await expect(api.hasTaskUiMessageText("task-1", "RESTART_PERSISTENCE_MARKER")).resolves.toBe(false);
    });
    it("finds the text in a later message and skips messages without text", async () => {
        vi.mocked(readTaskMessages).mockResolvedValue([
            { ts: 1, type: "say", say: "api_req_started" },
            { ts: 2, type: "say", say: "text", text: "unrelated" },
            { ts: 3, type: "say", say: "completion_result", text: "done RESTART_PERSISTENCE_MARKER" },
        ]);
        await expect(api.hasTaskUiMessageText("task-1", "RESTART_PERSISTENCE_MARKER")).resolves.toBe(true);
    });
    it("returns false when only messages without text exist", async () => {
        vi.mocked(readTaskMessages).mockResolvedValue([{ ts: 1, type: "say", say: "api_req_started" }]);
        await expect(api.hasTaskUiMessageText("task-1", "RESTART_PERSISTENCE_MARKER")).resolves.toBe(false);
    });
    it.each(["not_found", "invalid", "io_error"])("returns false instead of throwing on a %s read failure", async (kind) => {
        // The completion write may not have landed yet; callers poll until it does.
        const lines = [];
        setPersistenceTraceSink((line) => lines.push(line));
        vi.mocked(readTaskMessages).mockRejectedValue(new TaskMessagesReadError(kind, "private content", { code: "EIO" }));
        try {
            await expect(api.hasTaskUiMessageText("task-1", "RESTART_PERSISTENCE_MARKER")).resolves.toBe(false);
            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain(`"detail":"${kind}:EIO"`);
            expect(lines[0]).not.toContain("private content");
        }
        finally {
            setPersistenceTraceSink(undefined);
        }
    });
    it("returns false without reading disk for a task id that is not in history", async () => {
        vi.mocked(mockProvider.getTaskWithId).mockRejectedValue(new Error("Task not found"));
        await expect(api.hasTaskUiMessageText("../../escape", "RESTART_PERSISTENCE_MARKER")).resolves.toBe(false);
        expect(readTaskMessages).not.toHaveBeenCalled();
    });
});
//# sourceMappingURL=api-has-task-ui-message-text.spec.js.map