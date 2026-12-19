import { describe, it, expect, beforeEach, vi } from "vitest";
import { DispatchState } from "../../task/dispatchState";
import { presentAssistantMessage } from "../presentAssistantMessage";
const { mockReadFileHandle, mockSearchFilesHandle, mockWriteToFileHandle, mockRunSubagentsHandle } = vi.hoisted(() => ({
    mockReadFileHandle: vi.fn(),
    mockSearchFilesHandle: vi.fn(),
    mockWriteToFileHandle: vi.fn(),
    mockRunSubagentsHandle: vi.fn(),
}));
vi.mock("../../task/Task");
vi.mock("../../../integrations/editor/DiffViewProvider", () => ({
    DiffViewProvider: class {
        cwd;
        task;
        constructor(cwd, task) {
            this.cwd = cwd;
            this.task = task;
        }
    },
}));
vi.mock("../../tools/validateToolUse", () => ({
    validateToolUse: vi.fn(),
    isValidToolName: vi.fn(() => true),
}));
vi.mock("../../tools/ReadFileTool", () => ({
    readFileTool: {
        handle: mockReadFileHandle,
        getReadFileToolDescription: vi.fn(() => "[read_file]"),
    },
}));
vi.mock("../../tools/SearchFilesTool", () => ({
    searchFilesTool: {
        handle: mockSearchFilesHandle,
    },
}));
vi.mock("../../tools/WriteToFileTool", () => ({
    writeToFileTool: {
        handle: mockWriteToFileHandle,
    },
}));
vi.mock("../../tools/RunSubagentsTool", () => ({
    runSubagentsTool: {
        handle: mockRunSubagentsHandle,
    },
}));
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureToolUsage: vi.fn(),
            captureConsecutiveMistakeError: vi.fn(),
        },
    },
}));
const snapshot = { disabledTools: [], customModes: [] };
describe("presentAssistantMessage parallel read-only batching", () => {
    let mockTask;
    beforeEach(() => {
        mockReadFileHandle.mockReset();
        mockSearchFilesHandle.mockReset();
        mockWriteToFileHandle.mockReset();
        mockRunSubagentsHandle.mockReset();
        mockTask = {
            taskId: "parallel-task",
            instanceId: "inst-1",
            abort: false,
            dispatchState: DispatchState.IDLE,
            pendingWork: null,
            currentStreamingContentIndex: 0,
            currentStreamingDidCheckpoint: false,
            assistantMessageContent: [],
            userMessageContent: [],
            didCompleteReadingStream: true,
            didRejectTool: false,
            didAlreadyUseTool: false,
            userMessageContentReady: false,
            activeToolContexts: new Map(),
            consecutiveMistakeCount: 0,
            clineMessages: [],
            getTaskMode: vi.fn().mockResolvedValue("code"),
            api: { getModel: () => ({ id: "test-model", info: {} }) },
            recordToolUsage: vi.fn(),
            recordToolError: vi.fn(),
            toolRepetitionDetector: {
                check: vi.fn().mockReturnValue({ action: "allow" }),
            },
            checkpointSave: vi.fn().mockResolvedValue(undefined),
            say: vi.fn().mockResolvedValue(undefined),
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
            pushToolResultToUserContent: vi.fn((toolResult) => {
                mockTask.userMessageContent.push(toolResult);
                return true;
            }),
        };
    });
    it("runs contiguous completed read-only tool calls concurrently and preserves tool_result order", async () => {
        let releaseFirst;
        const firstPending = new Promise((resolve) => {
            releaseFirst = resolve;
        });
        const events = [];
        mockReadFileHandle.mockImplementation(async (_task, _block, callbacks) => {
            events.push("read:start");
            await firstPending;
            callbacks.pushToolResult("file-content");
            events.push("read:end");
        });
        mockSearchFilesHandle.mockImplementation(async (_task, _block, callbacks) => {
            events.push("search:start");
            // Runs and finishes even before the first read_file resolves.
            callbacks.pushToolResult("search-matches");
            events.push("search:end");
            releaseFirst();
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_1",
                name: "read_file",
                params: {},
                nativeArgs: { path: "a.ts" },
                partial: false,
            },
            {
                type: "tool_use",
                id: "call_2",
                name: "search_files",
                params: {},
                nativeArgs: { path: "src", regex: "foo" },
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, snapshot);
        expect(events).toEqual(["read:start", "search:start", "search:end", "read:end"]);
        expect(mockTask.userMessageContent).toEqual([
            { type: "tool_result", tool_use_id: "call_1", content: "file-content" },
            { type: "tool_result", tool_use_id: "call_2", content: "search-matches" },
        ]);
        expect(mockTask.currentStreamingContentIndex).toBe(2);
        expect(mockTask.userMessageContentReady).toBe(true);
    });
    it("serializes direct task.ask calls from read_file tools in a parallel batch", async () => {
        let activeAsks = 0;
        let maxActiveAsks = 0;
        const askedPaths = [];
        mockTask.ask.mockImplementation(async (_type, message) => {
            activeAsks++;
            maxActiveAsks = Math.max(maxActiveAsks, activeAsks);
            askedPaths.push(JSON.parse(message).path);
            await new Promise((resolve) => setTimeout(resolve, 5));
            activeAsks--;
            return { response: "yesButtonClicked" };
        });
        mockReadFileHandle.mockImplementation(async (task, block, callbacks) => {
            const path = block.nativeArgs?.path;
            const { response } = await task.ask("tool", JSON.stringify({ path }));
            callbacks.pushToolResult(response === "yesButtonClicked" ? `file:${path}` : "denied");
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_a",
                name: "read_file",
                params: {},
                nativeArgs: { path: "a.ts" },
                partial: false,
            },
            {
                type: "tool_use",
                id: "call_b",
                name: "read_file",
                params: {},
                nativeArgs: { path: "b.ts" },
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, snapshot);
        expect(maxActiveAsks).toBe(1);
        expect(askedPaths).toEqual(["a.ts", "b.ts"]);
        expect(mockTask.userMessageContent).toEqual([
            { type: "tool_result", tool_use_id: "call_a", content: "file:a.ts" },
            { type: "tool_result", tool_use_id: "call_b", content: "file:b.ts" },
        ]);
    });
    it("skips checkpointSave for read_only subagents and deduplicates prewarmed checkpoints across streaming", async () => {
        mockRunSubagentsHandle.mockImplementation(async (_task, _block, callbacks) => {
            callbacks.pushToolResult("subagents done");
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_sa",
                name: "run_subagents",
                params: {},
                nativeArgs: { tasks: [{ role: "Reader", prompt: "Inspect", access: "read_only" }] },
                partial: false,
            },
        ];
        await presentAssistantMessage(mockTask, snapshot);
        expect(mockTask.checkpointSave).not.toHaveBeenCalled();
        let releaseCheckpoint;
        mockTask.checkpointSave.mockImplementationOnce(() => new Promise((resolve) => {
            releaseCheckpoint = resolve;
        }));
        let writeCalledWhileCheckpointPending = false;
        mockWriteToFileHandle.mockImplementation(async (_task, block, callbacks) => {
            if (block.partial) {
                writeCalledWhileCheckpointPending = true;
                return;
            }
            callbacks.pushToolResult("written");
        });
        mockTask.currentStreamingContentIndex = 0;
        mockTask.didCompleteReadingStream = false;
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_write",
                name: "write_to_file",
                params: { path: "out.ts", content: "a" },
                nativeArgs: { path: "out.ts", content: "a" },
                partial: true,
            },
        ];
        await presentAssistantMessage(mockTask, snapshot);
        expect(writeCalledWhileCheckpointPending).toBe(true);
        expect(mockTask.checkpointSave).toHaveBeenCalledTimes(1);
        mockTask.didCompleteReadingStream = true;
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_write",
                name: "write_to_file",
                params: { path: "out.ts", content: "ab" },
                nativeArgs: { path: "out.ts", content: "ab" },
                partial: false,
            },
        ];
        const finishPromise = presentAssistantMessage(mockTask, snapshot);
        releaseCheckpoint();
        await finishPromise;
        expect(mockTask.checkpointSave).toHaveBeenCalledTimes(1);
        expect(mockTask.currentStreamingDidCheckpoint).toBe(true);
    });
    it("runs disjoint parallel writes concurrently with isolated DiffViewProviders and a single pre-batch checkpoint", async () => {
        let releaseFirst;
        const firstWritePending = new Promise((resolve) => {
            releaseFirst = resolve;
        });
        const events = [];
        const seenProviders = [];
        let secondStartedBeforeFirstFinished = false;
        mockTask.cwd = "/repo";
        mockTask.providerRef = {
            deref: () => ({
                getState: vi.fn().mockResolvedValue({
                    autoApprovalEnabled: true,
                    alwaysAllowWrite: true,
                }),
            }),
        };
        mockTask.checkpointSave.mockImplementation(async () => {
            events.push("checkpoint");
        });
        mockWriteToFileHandle.mockImplementation(async (slotTask, block, callbacks) => {
            seenProviders.push(slotTask.diffViewProvider);
            const filePath = block.nativeArgs?.path;
            events.push(`start:${filePath}`);
            if (filePath === "a.ts") {
                await firstWritePending;
            }
            else {
                secondStartedBeforeFirstFinished = events.includes("start:a.ts") && !events.includes("end:a.ts");
            }
            events.push(`end:${filePath}`);
            callbacks.pushToolResult(`wrote ${filePath}`);
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_w1",
                name: "write_to_file",
                params: { path: "a.ts", content: "1" },
                nativeArgs: { path: "a.ts", content: "1" },
                partial: false,
            },
            {
                type: "tool_use",
                id: "call_w2",
                name: "write_to_file",
                params: { path: "b.ts", content: "2" },
                nativeArgs: { path: "b.ts", content: "2" },
                partial: false,
            },
        ];
        const runPromise = presentAssistantMessage(mockTask, snapshot);
        await vi.waitFor(() => expect(events).toContain("end:b.ts"));
        releaseFirst();
        await runPromise;
        expect(secondStartedBeforeFirstFinished).toBe(true);
        expect(mockTask.checkpointSave).toHaveBeenCalledTimes(1);
        expect(events[0]).toBe("checkpoint");
        expect(seenProviders).toHaveLength(2);
        expect(seenProviders[0]).toBeDefined();
        expect(seenProviders[1]).toBeDefined();
        expect(seenProviders[0]).not.toBe(seenProviders[1]);
        expect(mockTask.userMessageContent).toEqual([
            { type: "tool_result", tool_use_id: "call_w1", content: "wrote a.ts" },
            { type: "tool_result", tool_use_id: "call_w2", content: "wrote b.ts" },
        ]);
    });
    it("serializes writes targeting the same file path", async () => {
        let releaseFirst;
        const firstWritePending = new Promise((resolve) => {
            releaseFirst = resolve;
        });
        const events = [];
        mockTask.cwd = "/repo";
        mockTask.providerRef = {
            deref: () => ({
                getState: vi.fn().mockResolvedValue({
                    autoApprovalEnabled: true,
                    alwaysAllowWrite: true,
                }),
            }),
        };
        let callCount = 0;
        mockWriteToFileHandle.mockImplementation(async (_slotTask, block, callbacks) => {
            const idx = ++callCount;
            events.push(`start:${idx}:${block.nativeArgs?.path}`);
            if (idx === 1) {
                await firstWritePending;
            }
            events.push(`end:${idx}:${block.nativeArgs?.path}`);
            callbacks.pushToolResult(`wrote ${idx}`);
        });
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: "call_same1",
                name: "write_to_file",
                params: { path: "same.ts", content: "1" },
                nativeArgs: { path: "same.ts", content: "1" },
                partial: false,
            },
            {
                type: "tool_use",
                id: "call_same2",
                name: "write_to_file",
                params: { path: "same.ts", content: "2" },
                nativeArgs: { path: "same.ts", content: "2" },
                partial: false,
            },
        ];
        const runPromise = presentAssistantMessage(mockTask, snapshot);
        await vi.waitFor(() => expect(events).toEqual(["start:1:same.ts"]));
        releaseFirst();
        await runPromise;
        expect(events).toEqual(["start:1:same.ts", "end:1:same.ts", "start:2:same.ts", "end:2:same.ts"]);
    });
});
//# sourceMappingURL=presentAssistantMessage-parallel-reads.spec.js.map