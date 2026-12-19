// npx vitest run __tests__/history-resume-delegation.spec.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as vscode from "vscode";
import { providerIdentifiers, RooCodeEventName } from "@roo-code/types";
/* vscode mock for Task/Provider imports */
vi.mock("vscode", () => {
    const window = {
        createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
        showErrorMessage: vi.fn(),
        onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    };
    const workspace = {
        getConfiguration: vi.fn(() => ({
            get: vi.fn((_key, defaultValue) => defaultValue),
            update: vi.fn(),
        })),
        workspaceFolders: [],
    };
    const env = { machineId: "test-machine", uriScheme: "vscode", appName: "VSCode", language: "en", sessionId: "sess" };
    const Uri = { file: (p) => ({ fsPath: p, toString: () => p }) };
    const commands = { executeCommand: vi.fn() };
    const ExtensionMode = { Development: 2 };
    const version = "1.0.0-test";
    return { window, workspace, env, Uri, commands, ExtensionMode, version };
});
// Mock TelemetryService (needed by attemptCompletionTool's emitPublicTaskCompleted)
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureTaskCompleted: vi.fn(),
        },
    },
}));
// Mock persistence BEFORE importing provider
vi.mock("../core/task-persistence/taskMessages", () => ({
    readTaskMessages: vi.fn().mockResolvedValue([]),
}));
vi.mock("../core/task-persistence", async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        readApiMessages: vi.fn().mockResolvedValue([]),
        saveApiMessages: vi.fn(async ({ messages }) => messages),
        saveTaskMessages: vi.fn(async ({ messages }) => messages),
    };
});
import { ClineProvider } from "../core/webview/ClineProvider";
import { readTaskMessages } from "../core/task-persistence/taskMessages";
import { readApiMessages, saveApiMessages, saveTaskMessages } from "../core/task-persistence";
import { makeProviderStub } from "./helpers/provider-stub";
function firstContentBlock(message) {
    if (!Array.isArray(message.content) || message.content.length === 0) {
        throw new Error("Expected a non-empty content block array");
    }
    return message.content[0];
}
/**
 * Create a minimal taskHistoryStore stub whose atomicUpdatePair calls both updaters
 * with the provided items and resolves, simulating the happy-path atomic write.
 */
function makeTaskHistoryStoreStub(childItem, parentItem, overrides = {}) {
    const itemMap = new Map([
        [childItem.id, childItem],
        [parentItem.id, parentItem],
    ]);
    const atomicUpdatePair = vi.fn(async (firstId, secondId, firstUpdater, secondUpdater) => {
        itemMap.set(firstId, firstUpdater(itemMap.get(firstId)));
        itemMap.set(secondId, secondUpdater(itemMap.get(secondId)));
        return [];
    });
    return {
        atomicUpdatePair: overrides.atomicUpdatePair ?? atomicUpdatePair,
        get: vi.fn((id) => itemMap.get(id)),
        invalidate: vi.fn().mockResolvedValue(undefined),
    };
}
function makeStatefulTaskHistoryStore(...items) {
    const itemMap = new Map(items.map((item) => [item.id, item]));
    return {
        get: vi.fn((id) => itemMap.get(id)),
        invalidate: vi.fn().mockResolvedValue(undefined),
        atomicUpdatePair: vi.fn(async (firstId, secondId, firstUpdater, secondUpdater) => {
            const first = itemMap.get(firstId);
            const second = itemMap.get(secondId);
            if (!first || !second)
                throw new Error(`Missing history item for atomic pair: ${firstId}, ${secondId}`);
            itemMap.set(firstId, firstUpdater(first));
            itemMap.set(secondId, secondUpdater(second));
            return [itemMap.get(firstId), itemMap.get(secondId)];
        }),
        atomicReadAndUpdate: vi.fn(async (id, updater) => {
            const item = itemMap.get(id);
            if (!item)
                throw new Error(`Missing history item: ${id}`);
            const updated = updater(item);
            itemMap.set(id, updated);
            return [updated];
        }),
    };
}
describe("History resume delegation - parent metadata transitions", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    it("rejects a stale restored completion action before changing parent or child state", async () => {
        const parentHistoryItem = {
            id: "parent-1",
            status: "delegated",
            awaitingChildId: "child-1",
            ts: Date.now(),
            task: "Parent task",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const childHistoryItem = {
            id: "child-1",
            status: "interrupted",
            pendingAction: {
                kind: "finish_subtask",
                actionId: "current-action",
                approvalText: JSON.stringify({ tool: "finishTask" }),
                parentTaskId: "parent-1",
                result: "Done",
            },
        };
        const taskHistoryStore = makeTaskHistoryStoreStub(childHistoryItem, parentHistoryItem);
        const removeClineFromStack = vi.fn();
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentHistoryItem }),
            getCurrentTask: vi.fn(() => ({ taskId: "child-1" })),
            removeClineFromStack,
            taskHistoryStore,
            log: vi.fn(),
        });
        const result = await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-1",
            childTaskId: "child-1",
            completionResultSummary: "Done",
            pendingActionId: "stale-action",
        });
        expect(result).toBe(false);
        expect(taskHistoryStore.atomicUpdatePair).not.toHaveBeenCalled();
        expect(removeClineFromStack).not.toHaveBeenCalled();
    });
    it("rejects an ownership change detected inside the atomic child updater", async () => {
        const parentHistoryItem = {
            id: "parent-1",
            status: "delegated",
            awaitingChildId: "child-1",
            ts: Date.now(),
            task: "Parent task",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const expectedAction = {
            kind: "finish_subtask",
            actionId: "finish-action",
            approvalText: JSON.stringify({ tool: "finishTask" }),
            parentTaskId: "parent-1",
            result: "Done",
        };
        const childHistoryItem = { id: "child-1", status: "active", pendingAction: expectedAction };
        const atomicUpdatePair = vi.fn(async (_firstId, _secondId, firstUpdater) => {
            firstUpdater({
                ...childHistoryItem,
                pendingAction: { ...expectedAction, actionId: "replacement-action" },
            });
            return [];
        });
        const taskHistoryStore = makeTaskHistoryStoreStub(childHistoryItem, parentHistoryItem, { atomicUpdatePair });
        const createTaskWithHistoryItem = vi.fn();
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentHistoryItem }),
            getCurrentTask: vi.fn(() => undefined),
            removeClineFromStack: vi.fn(),
            createTaskWithHistoryItem,
            taskHistoryStore,
            log: vi.fn(),
        });
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-1",
            childTaskId: "child-1",
            completionResultSummary: "Done",
            pendingActionId: "finish-action",
        })).rejects.toThrow("Pending action mismatch for child child-1");
        expect(atomicUpdatePair).toHaveBeenCalledTimes(1);
        expect(createTaskWithHistoryItem).not.toHaveBeenCalled();
    });
    it("reopenParentFromDelegation accepts an active parent awaiting the returning child", async () => {
        const providerEmit = vi.fn();
        const parentHistoryItem = {
            id: "parent-1",
            status: "active",
            delegatedToId: "child-1",
            awaitingChildId: "child-1",
            childIds: ["child-1"],
            ts: Date.now(),
            task: "Parent task",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
            mode: "code",
            workspace: "/tmp",
        };
        const getTaskWithId = vi.fn().mockResolvedValue({ historyItem: parentHistoryItem });
        const taskHistoryStore = makeTaskHistoryStoreStub({
            id: "child-1",
            status: "active",
            pendingAction: {
                kind: "finish_subtask",
                actionId: "finish-action",
                approvalText: JSON.stringify({ tool: "finishTask" }),
                parentTaskId: "parent-1",
                result: "Child done",
            },
        }, parentHistoryItem);
        const removeClineFromStack = vi.fn().mockResolvedValue(undefined);
        const createTaskWithHistoryItem = vi.fn().mockResolvedValue({
            taskId: "parent-1",
            skipPrevResponseIdOnce: false,
            resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
        });
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId,
            emit: providerEmit,
            getCurrentTask: vi.fn(() => ({ taskId: "child-1" })),
            removeClineFromStack,
            createTaskWithHistoryItem,
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-1",
            childTaskId: "child-1",
            completionResultSummary: "Child done",
            pendingActionId: "finish-action",
        });
        // atomicUpdatePair called with child first, parent second
        expect(taskHistoryStore.atomicUpdatePair).toHaveBeenCalledTimes(1);
        const [firstId, secondId, firstUpdater, secondUpdater] = taskHistoryStore.atomicUpdatePair.mock.calls[0];
        expect(firstId).toBe("child-1");
        expect(secondId).toBe("parent-1");
        // Verify child updater produces completed status and persists completionResultSummary
        // so startup reconciliation has the real result if the parent write fails.
        const updatedChild = firstUpdater({
            id: "child-1",
            status: "active",
            pendingAction: {
                kind: "finish_subtask",
                actionId: "finish-action",
                approvalText: "{}",
                parentTaskId: "parent-1",
                result: "Child done",
            },
        });
        expect(updatedChild.status).toBe("completed");
        expect(updatedChild.completionResultSummary).toBe("Child done");
        expect(updatedChild.pendingAction).toBeUndefined();
        // Verify parent updater produces active status with correct fields
        const updatedParent = secondUpdater(parentHistoryItem);
        expect(updatedParent).toMatchObject({
            id: "parent-1",
            status: "active",
            completedByChildId: "child-1",
            completionResultSummary: "Child done",
            awaitingChildId: undefined,
            delegatedToId: undefined,
            childIds: ["child-1"],
        });
        // atomicUpdatePair must happen before createTaskWithHistoryItem
        const atomicCall = taskHistoryStore.atomicUpdatePair.mock.invocationCallOrder[0];
        const createCall = createTaskWithHistoryItem.mock.invocationCallOrder[0];
        expect(atomicCall).toBeLessThan(createCall);
        // Verify child closed and parent reopened with updated metadata
        expect(removeClineFromStack).toHaveBeenCalledTimes(1);
        expect(removeClineFromStack).toHaveBeenCalledWith();
        expect(createTaskWithHistoryItem).toHaveBeenCalledWith(expect.objectContaining({
            status: "active",
            completedByChildId: "child-1",
        }), { startTask: false });
    });
    it("reopenParentFromDelegation injects subtask_result into both UI and API histories", async () => {
        const parentItem = {
            id: "p1",
            status: "delegated",
            awaitingChildId: "c1",
            childIds: [],
            ts: 100,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "c1", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/storage" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "c1" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                taskId: "p1",
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
        });
        // Start with existing messages in history
        const existingUiMessages = [{ type: "ask", ask: "tool", text: "Old tool", ts: 50 }];
        const existingApiMessages = [
            { role: "user", content: [{ type: "text", text: "Old request" }], ts: 50 },
        ];
        vi.mocked(readTaskMessages).mockResolvedValue(existingUiMessages);
        vi.mocked(readApiMessages).mockResolvedValue(existingApiMessages);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p1",
            childTaskId: "c1",
            completionResultSummary: "Subtask completed successfully",
        });
        // Verify UI history injection (say: subtask_result)
        expect(saveTaskMessages).toHaveBeenCalledWith(expect.objectContaining({
            messages: expect.arrayContaining([
                expect.objectContaining({
                    messageId: expect.any(String),
                    type: "say",
                    say: "subtask_result",
                    text: "Subtask completed successfully",
                }),
            ]),
            taskId: "p1",
            globalStoragePath: "/storage",
            merge: true,
        }));
        // Verify API history injection (user role message)
        expect(saveApiMessages).toHaveBeenCalledWith(expect.objectContaining({
            messages: expect.arrayContaining([
                expect.objectContaining({
                    messageId: expect.any(String),
                    role: "user",
                    content: expect.arrayContaining([
                        expect.objectContaining({
                            type: "text",
                            text: expect.stringContaining("Subtask c1 completed"),
                        }),
                    ]),
                }),
            ]),
            taskId: "p1",
            globalStoragePath: "/storage",
            merge: true,
        }));
        // Verify both include original messages
        const uiCall = vi.mocked(saveTaskMessages).mock.calls[0][0];
        expect(uiCall.messages).toHaveLength(2); // 1 original + 1 injected
        const apiCall = vi.mocked(saveApiMessages).mock.calls[0][0];
        expect(apiCall.messages).toHaveLength(2); // 1 original + 1 injected
    });
    it("hydrates the reopened parent from locked merge results without authoritative rewrites", async () => {
        const parentItem = {
            id: "parent-merge",
            status: "delegated",
            awaitingChildId: "child-merge",
            childIds: ["child-merge"],
            ts: 100,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const overwriteClineMessages = vi.fn();
        const overwriteApiConversationHistory = vi.fn();
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-merge", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/storage" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "child-merge" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                overwriteClineMessages,
                overwriteApiConversationHistory,
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([{ ts: 1, type: "say", say: "text", text: "initial UI" }]);
        vi.mocked(readApiMessages).mockResolvedValue([{ ts: 1, role: "user", content: "initial API" }]);
        vi.mocked(saveTaskMessages).mockImplementationOnce(async ({ messages }) => [
            { ts: 1, type: "say", say: "text", text: "initial UI" },
            { ts: 2, type: "say", say: "text", text: "concurrent UI" },
            messages.at(-1),
        ]);
        vi.mocked(saveApiMessages).mockImplementationOnce(async ({ messages }) => [
            { ts: 1, role: "user", content: "initial API" },
            { ts: 2, role: "assistant", content: "concurrent API" },
            messages.at(-1),
        ]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-merge",
            childTaskId: "child-merge",
            completionResultSummary: "Done",
        });
        expect(overwriteClineMessages).toHaveBeenCalledWith(expect.arrayContaining([
            { ts: 1, type: "say", say: "text", text: "initial UI" },
            { ts: 2, type: "say", say: "text", text: "concurrent UI" },
            expect.objectContaining({ type: "say", say: "subtask_result", text: "Done" }),
        ]), false);
        expect(overwriteApiConversationHistory).toHaveBeenCalledWith(expect.arrayContaining([
            { ts: 1, role: "user", content: "initial API" },
            { ts: 2, role: "assistant", content: "concurrent API" },
            expect.objectContaining({ role: "user" }),
        ]), false);
    });
    it("does not reopen or overwrite a parent when its UI history cannot be read", async () => {
        const parentItem = {
            id: "parent-read-failure",
            status: "delegated",
            awaitingChildId: "child-read-failure",
            childIds: ["child-read-failure"],
            ts: 100,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const log = vi.fn();
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-read-failure", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/storage" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            getCurrentTask: vi.fn(() => ({ taskId: "child-read-failure" })),
            taskHistoryStore,
            log,
        });
        vi.mocked(readTaskMessages).mockRejectedValue(new Error("history unavailable"));
        const result = await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-read-failure",
            childTaskId: "child-read-failure",
            completionResultSummary: "Child done",
        });
        expect(result).toBe(false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("history unavailable"));
        expect(readApiMessages).not.toHaveBeenCalled();
        expect(saveTaskMessages).not.toHaveBeenCalled();
        expect(saveApiMessages).not.toHaveBeenCalled();
        expect(taskHistoryStore.atomicUpdatePair).not.toHaveBeenCalled();
    });
    it("does not reopen or overwrite a parent when its API history cannot be read", async () => {
        const parentItem = {
            id: "parent-api-read-failure",
            status: "delegated",
            awaitingChildId: "child-api-read-failure",
            childIds: ["child-api-read-failure"],
            ts: 100,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const log = vi.fn();
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-api-read-failure", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/storage" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            getCurrentTask: vi.fn(() => ({ taskId: "child-api-read-failure" })),
            taskHistoryStore,
            log,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockRejectedValue(new Error("api history unavailable"));
        const result = await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-api-read-failure",
            childTaskId: "child-api-read-failure",
            completionResultSummary: "Child done",
        });
        expect(result).toBe(false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("api history unavailable"));
        expect(saveTaskMessages).not.toHaveBeenCalled();
        expect(saveApiMessages).not.toHaveBeenCalled();
        expect(taskHistoryStore.atomicUpdatePair).not.toHaveBeenCalled();
    });
    it("reopenParentFromDelegation injects tool_result when new_task tool_use exists in API history", async () => {
        const parentItem = {
            id: "p-tool",
            status: "delegated",
            awaitingChildId: "c-tool",
            childIds: [],
            ts: 100,
            task: "Parent with tool_use",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "c-tool", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/storage" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "c-tool" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                taskId: "p-tool",
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
        });
        // Include an assistant message with new_task tool_use to exercise the tool_result path
        const existingUiMessages = [{ type: "ask", ask: "tool", text: "new_task request", ts: 50 }];
        const existingApiMessages = [
            { role: "user", content: [{ type: "text", text: "Create a subtask" }], ts: 40 },
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_use",
                        name: "new_task",
                        id: "toolu_abc123",
                        input: { mode: "code", message: "Do something" },
                    },
                ],
                ts: 50,
            },
        ];
        vi.mocked(readTaskMessages).mockResolvedValue(existingUiMessages);
        vi.mocked(readApiMessages).mockResolvedValue(existingApiMessages);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p-tool",
            childTaskId: "c-tool",
            completionResultSummary: "Subtask completed via tool_result",
        });
        // Verify API history injection uses tool_result (not text fallback)
        expect(saveApiMessages).toHaveBeenCalledWith(expect.objectContaining({
            messages: expect.arrayContaining([
                expect.objectContaining({
                    role: "user",
                    content: expect.arrayContaining([
                        expect.objectContaining({
                            type: "tool_result",
                            tool_use_id: "toolu_abc123",
                            content: expect.stringContaining("Subtask c-tool completed"),
                        }),
                    ]),
                }),
            ]),
            taskId: "p-tool",
            globalStoragePath: "/storage",
        }));
        // Verify total message count: 2 original + 1 injected user message with tool_result
        const apiCall = vi.mocked(saveApiMessages).mock.calls[0][0];
        expect(apiCall.messages).toHaveLength(3);
        // Verify the injected message is a user message with tool_result type
        const injectedMsg = apiCall.messages[2];
        expect(injectedMsg.role).toBe("user");
        const injectedBlock = firstContentBlock(injectedMsg);
        expect(injectedBlock.type).toBe("tool_result");
        if (injectedBlock.type === "tool_result") {
            expect(injectedBlock.tool_use_id).toBe("toolu_abc123");
            // Format contract with the e2e mock fixtures: the parent-resume fixtures in
            // apps/vscode-e2e/src/fixtures/subtasks.ts match on this injected
            // "completed.\n\nResult:" prefix (SUBTASK_RESULT_INJECTION). If this template
            // changes, update the fixtures in the same PR or they silently never fire.
            expect(injectedBlock.content).toMatch(/^Subtask .+ completed\.\n\nResult:\n/);
        }
    });
    it("reopenParentFromDelegation injects plain text when no new_task tool_use exists in API history", async () => {
        const parentItem = {
            id: "p-no-tool",
            status: "delegated",
            awaitingChildId: "c-no-tool",
            childIds: [],
            ts: 100,
            task: "Parent without tool_use",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "c-no-tool", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/storage" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "c-no-tool" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                taskId: "p-no-tool",
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
        });
        // No assistant tool_use in history
        const existingUiMessages = [{ type: "ask", ask: "tool", text: "subtask request", ts: 50 }];
        const existingApiMessages = [
            { role: "user", content: [{ type: "text", text: "Create a subtask" }], ts: 40 },
        ];
        vi.mocked(readTaskMessages).mockResolvedValue(existingUiMessages);
        vi.mocked(readApiMessages).mockResolvedValue(existingApiMessages);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p-no-tool",
            childTaskId: "c-no-tool",
            completionResultSummary: "Subtask completed without tool_use",
        });
        const apiCall = vi.mocked(saveApiMessages).mock.calls[0][0];
        // Should append a user text note
        expect(apiCall.messages).toHaveLength(2);
        const injected = apiCall.messages[1];
        expect(injected.role).toBe("user");
        const injectedBlock = firstContentBlock(injected);
        expect(injectedBlock.type).toBe("text");
        if (injectedBlock.type === "text") {
            expect(injectedBlock.text).toContain("Subtask c-no-tool completed");
        }
    });
    it("reopenParentFromDelegation sets skipPrevResponseIdOnce via resumeAfterDelegation", async () => {
        const parentInstance = {
            taskId: "parent-2",
            skipPrevResponseIdOnce: false,
            resumeAfterDelegation: vi.fn().mockImplementation(async function () {
                // Simulate what the real resumeAfterDelegation does
                this.skipPrevResponseIdOnce = true;
            }),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: "parent-2",
            status: "delegated",
            awaitingChildId: "child-2",
            childIds: [],
            ts: 200,
            task: "P",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-2", status: "active" }, parentItem);
        let currentTask = { taskId: "child-2" };
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => currentTask),
            removeClineFromStack: vi.fn(async () => {
                currentTask = undefined;
            }),
            createTaskWithHistoryItem: vi.fn(async () => (currentTask = parentInstance)),
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-2",
            childTaskId: "child-2",
            completionResultSummary: "Done",
        });
        await vi.waitFor(() => expect(parentInstance.resumeAfterDelegation).toHaveBeenCalledTimes(1));
        // Critical: verify skipPrevResponseIdOnce set to true by resumeAfterDelegation
        expect(parentInstance.skipPrevResponseIdOnce).toBe(true);
        expect(parentInstance.resumeAfterDelegation).toHaveBeenCalledTimes(1);
    });
    it("reopenParentFromDelegation emits events in correct order: TaskDelegationCompleted → TaskDelegationResumed", async () => {
        const emitSpy = vi.fn();
        const parentItem = {
            id: "p3",
            status: "delegated",
            awaitingChildId: "c3",
            childIds: [],
            ts: 300,
            task: "P3",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "c3", status: "active" }, parentItem);
        const parentInstance = {
            taskId: "p3",
            resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        let currentTask = { taskId: "c3" };
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: emitSpy,
            getCurrentTask: vi.fn(() => currentTask),
            removeClineFromStack: vi.fn(async () => {
                currentTask = undefined;
            }),
            createTaskWithHistoryItem: vi.fn(async () => (currentTask = parentInstance)),
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p3",
            childTaskId: "c3",
            completionResultSummary: "Summary",
        });
        await vi.waitFor(() => expect(parentInstance.resumeAfterDelegation).toHaveBeenCalledTimes(1));
        // Verify both events emitted
        const eventNames = emitSpy.mock.calls.map((c) => c[0]);
        expect(eventNames).toContain(RooCodeEventName.TaskDelegationCompleted);
        expect(eventNames).toContain(RooCodeEventName.TaskDelegationResumed);
        // CRITICAL: verify ordering (TaskDelegationCompleted before TaskDelegationResumed)
        const completedIdx = emitSpy.mock.calls.findIndex((c) => c[0] === RooCodeEventName.TaskDelegationCompleted);
        const resumedIdx = emitSpy.mock.calls.findIndex((c) => c[0] === RooCodeEventName.TaskDelegationResumed);
        expect(completedIdx).toBeGreaterThanOrEqual(0);
        expect(resumedIdx).toBeGreaterThan(completedIdx);
        // RPD-05: atomicUpdatePair must be called before TaskDelegationCompleted
        const atomicCallOrder = taskHistoryStore.atomicUpdatePair.mock.invocationCallOrder[0];
        const completedEmitCallOrder = emitSpy.mock.invocationCallOrder[completedIdx];
        expect(atomicCallOrder).toBeLessThan(completedEmitCallOrder);
    });
    it("reopenParentFromDelegation continues when overwrite operations fail and still resumes/emits (RPD-06)", async () => {
        const emitSpy = vi.fn();
        const parentInstance = {
            taskId: "parent-rpd06",
            resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
            overwriteClineMessages: vi.fn().mockRejectedValue(new Error("ui overwrite failed")),
            overwriteApiConversationHistory: vi.fn().mockRejectedValue(new Error("api overwrite failed")),
        };
        const parentItem = {
            id: "parent-rpd06",
            status: "delegated",
            awaitingChildId: "child-rpd06",
            childIds: ["child-rpd06"],
            ts: 800,
            task: "Parent RPD-06",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-rpd06", status: "active" }, parentItem);
        let currentTask = { taskId: "child-rpd06" };
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: emitSpy,
            getCurrentTask: vi.fn(() => currentTask),
            removeClineFromStack: vi.fn(async () => {
                currentTask = undefined;
            }),
            createTaskWithHistoryItem: vi.fn(async () => (currentTask = parentInstance)),
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-rpd06",
            childTaskId: "child-rpd06",
            completionResultSummary: "Subtask finished despite overwrite failures",
        })).resolves.toBe(true);
        await vi.waitFor(() => expect(parentInstance.resumeAfterDelegation).toHaveBeenCalledTimes(1));
        expect(parentInstance.overwriteClineMessages).toHaveBeenCalledTimes(1);
        expect(parentInstance.overwriteApiConversationHistory).toHaveBeenCalledTimes(1);
        expect(parentInstance.resumeAfterDelegation).toHaveBeenCalledTimes(1);
        expect(emitSpy).toHaveBeenCalledWith(RooCodeEventName.TaskDelegationCompleted, "parent-rpd06", "child-rpd06", "Subtask finished despite overwrite failures");
        expect(emitSpy).toHaveBeenCalledWith(RooCodeEventName.TaskDelegationResumed, "parent-rpd06", "child-rpd06");
        const completedIdx = emitSpy.mock.calls.findIndex((c) => c[0] === RooCodeEventName.TaskDelegationCompleted);
        const resumedIdx = emitSpy.mock.calls.findIndex((c) => c[0] === RooCodeEventName.TaskDelegationResumed);
        expect(completedIdx).toBeGreaterThanOrEqual(0);
        expect(resumedIdx).toBeGreaterThan(completedIdx);
    });
    it("keeps a failed scheduled parent resume visible and resumable without emitting resumed success", async () => {
        const resumeError = new Error("provider stream failed");
        const emitSpy = vi.fn();
        const log = vi.fn();
        const parentInstance = {
            taskId: "parent-resume-failure",
            resumeAfterDelegation: vi.fn().mockRejectedValue(resumeError),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: "parent-resume-failure",
            status: "delegated",
            awaitingChildId: "child-resume-failure",
            childIds: ["child-resume-failure"],
            ts: 900,
            task: "Parent resume failure",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-resume-failure", status: "active" }, parentItem);
        let scheduled;
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: emitSpy,
            log,
            getCurrentTask: vi.fn(() => parentInstance),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue(parentInstance),
            taskScheduler: {
                schedule: vi.fn((_task, run) => {
                    scheduled = run();
                    return scheduled;
                }),
            },
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => { });
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-resume-failure",
            childTaskId: "child-resume-failure",
            completionResultSummary: "Child completed",
        })).resolves.toBe(true);
        await expect(scheduled).rejects.toThrow(resumeError);
        expect(log).toHaveBeenCalledWith(expect.stringContaining("provider stream failed"));
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Open the task from history to retry"));
        expect(emitSpy).not.toHaveBeenCalledWith(RooCodeEventName.TaskDelegationResumed, "parent-resume-failure", "child-resume-failure");
        expect(parentInstance.taskId).toBe("parent-resume-failure");
        consoleError.mockRestore();
    });
    it("releases the shared parent queue when scheduler admission rejects", async () => {
        const scheduleError = new Error("scheduler unavailable");
        const parentInstance = {
            taskId: "parent-scheduler-rejection",
            resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: parentInstance.taskId,
            status: "delegated",
            awaitingChildId: "child-scheduler-rejection",
            childIds: ["child-scheduler-rejection"],
            ts: 901,
            task: "Parent scheduler rejection",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-scheduler-rejection", status: "active" }, parentItem);
        const emit = vi.fn();
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit,
            getCurrentTask: vi.fn(() => parentInstance),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue(parentInstance),
            taskScheduler: {
                schedule: vi.fn().mockRejectedValue(scheduleError),
            },
            taskHistoryStore,
        });
        const laterTransition = vi.fn();
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => { });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: parentInstance.taskId,
            childTaskId: "child-scheduler-rejection",
            completionResultSummary: "Child completed",
        })).resolves.toBe(true);
        await ClineProvider.prototype.runDelegationTransition.call(provider, parentInstance.taskId, async () => laterTransition());
        expect(parentInstance.resumeAfterDelegation).not.toHaveBeenCalled();
        expect(laterTransition).toHaveBeenCalledTimes(1);
        expect(emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskDelegationResumed, parentInstance.taskId, "child-scheduler-rejection");
        expect(consoleError).toHaveBeenCalledWith(`[reopenParentFromDelegation] taskScheduler.schedule failed:`, scheduleError);
        consoleError.mockRestore();
    });
    it("reopenParentFromDelegation does NOT emit TaskPaused or TaskUnpaused (new flow only)", async () => {
        const emitSpy = vi.fn();
        const parentItem = {
            id: "p4",
            status: "delegated",
            awaitingChildId: "c4",
            childIds: [],
            ts: 400,
            task: "P4",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "c4", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: emitSpy,
            getCurrentTask: vi.fn(() => ({ taskId: "c4" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p4",
            childTaskId: "c4",
            completionResultSummary: "S",
        });
        // CRITICAL: verify legacy pause/unpause events NOT emitted
        const eventNames = emitSpy.mock.calls.map((c) => c[0]);
        expect(eventNames).not.toContain(RooCodeEventName.TaskPaused);
        expect(eventNames).not.toContain(RooCodeEventName.TaskUnpaused);
        expect(eventNames).not.toContain(RooCodeEventName.TaskSpawned);
    });
    it("reopenParentFromDelegation skips stale resume when another task remains current (RPD-02)", async () => {
        const parentInstance = {
            resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: "parent-rpd02",
            status: "delegated",
            awaitingChildId: "child-rpd02",
            childIds: ["child-rpd02"],
            ts: 600,
            task: "Parent RPD-02",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-rpd02", status: "active" }, parentItem);
        const removeClineFromStack = vi.fn().mockResolvedValue(undefined);
        const createTaskWithHistoryItem = vi.fn().mockResolvedValue(parentInstance);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "different-open-task" })),
            removeClineFromStack,
            createTaskWithHistoryItem,
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-rpd02",
            childTaskId: "child-rpd02",
            completionResultSummary: "Child done without being current",
        });
        expect(removeClineFromStack).not.toHaveBeenCalled();
        // Verify atomicUpdatePair called with child first (completed) and parent second (active)
        expect(taskHistoryStore.atomicUpdatePair).toHaveBeenCalledTimes(1);
        const [firstId, secondId, firstUpdater, secondUpdater] = taskHistoryStore.atomicUpdatePair.mock.calls[0];
        expect(firstId).toBe("child-rpd02");
        expect(secondId).toBe("parent-rpd02");
        const updatedChild = firstUpdater({ id: "child-rpd02", status: "active" });
        expect(updatedChild.status).toBe("completed");
        const updatedParent = secondUpdater(parentItem);
        expect(updatedParent).toMatchObject({ id: "parent-rpd02", status: "active", completedByChildId: "child-rpd02" });
        expect(createTaskWithHistoryItem).toHaveBeenCalledWith(expect.objectContaining({
            id: "parent-rpd02",
            status: "active",
            completedByChildId: "child-rpd02",
        }), { startTask: false });
        await vi.waitFor(() => expect(taskHistoryStore.invalidate).toHaveBeenCalledWith("parent-rpd02"));
        expect(parentInstance.resumeAfterDelegation).not.toHaveBeenCalled();
    });
    it("serializes real cross-provider completion and redelegation through resume invocation", async () => {
        let releaseResume;
        const resumeBlocked = new Promise((resolve) => {
            releaseResume = resolve;
        });
        let releaseChildRun;
        const childRunBlocked = new Promise((resolve) => {
            releaseChildRun = resolve;
        });
        const parentInstanceA = {
            taskId: "parent-shared-transition",
            abort: false,
            abandoned: false,
            resumeAfterDelegation: vi.fn(() => resumeBlocked),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: parentInstanceA.taskId,
            status: "delegated",
            awaitingChildId: "child-c1",
            delegatedToId: "child-c1",
            childIds: ["child-c1"],
            ts: 1,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
            mode: "code",
        };
        const taskHistoryStore = makeStatefulTaskHistoryStore(parentItem, {
            id: "child-c1",
            status: "active",
            parentTaskId: parentItem.id,
        });
        let currentTaskA = { taskId: "child-c1" };
        let runScheduledContinuation;
        let settleScheduledContinuation;
        const scheduledContinuationSettled = new Promise((resolve) => {
            settleScheduledContinuation = resolve;
        });
        let scheduledContinuation;
        const emitA = vi.fn();
        const providerA = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn(async (id) => ({ historyItem: taskHistoryStore.get(id) })),
            emit: emitA,
            getCurrentTask: vi.fn(() => currentTaskA),
            removeClineFromStack: vi.fn(async () => {
                currentTaskA = undefined;
            }),
            createTaskWithHistoryItem: vi.fn(async () => (currentTaskA = parentInstanceA)),
            taskScheduler: {
                schedule: vi.fn((_task, run) => {
                    runScheduledContinuation = () => (scheduledContinuation ??= run());
                    return scheduledContinuationSettled;
                }),
            },
            taskHistoryStore,
        });
        const parentInstanceB = {
            taskId: parentItem.id,
            apiConfiguration: { apiProvider: providerIdentifiers.anthropic, anthropicApiKey: "task-local-key" },
            getTaskMode: vi.fn().mockResolvedValue("code"),
            getTaskApiConfigName: vi.fn().mockResolvedValue("task-local-profile"),
            flushPendingToolResultsToHistory: vi.fn().mockResolvedValue(true),
            retrySaveApiConversationHistory: vi.fn(),
        };
        const childC2 = {
            taskId: "child-c2",
            run: vi.fn(async () => {
                expect(taskHistoryStore.get(parentItem.id)).toMatchObject({
                    status: "delegated",
                    awaitingChildId: "child-c2",
                });
                await childRunBlocked;
            }),
        };
        let currentTaskB = parentInstanceB;
        let childRun;
        const removeParentB = vi.fn(async () => {
            currentTaskB = undefined;
        });
        const createChildC2 = vi.fn(async () => {
            currentTaskB = childC2;
            return childC2;
        });
        const providerB = makeProviderStub({
            taskHistoryStore,
            getCurrentTask: vi.fn(() => currentTaskB),
            removeClineFromStack: removeParentB,
            createTask: createChildC2,
            taskScheduler: {
                schedule: vi.fn((_task, run) => (childRun = run())),
            },
            emit: vi.fn(),
            log: vi.fn(),
            isViewLaunched: false,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(providerA, {
            parentTaskId: parentItem.id,
            childTaskId: "child-c1",
            completionResultSummary: "C1 done",
        });
        expect(taskHistoryStore.get("child-c1")).toMatchObject({ status: "completed" });
        expect(taskHistoryStore.get(parentItem.id)).toMatchObject({
            status: "active",
            completedByChildId: "child-c1",
            awaitingChildId: undefined,
        });
        const providerBTransition = ClineProvider.prototype.delegateParentAndOpenChild.call(providerB, {
            parentTaskId: parentItem.id,
            message: "Run C2",
            initialTodos: [],
            mode: "code",
        });
        await Promise.resolve();
        expect(removeParentB).not.toHaveBeenCalled();
        expect(createChildC2).not.toHaveBeenCalled();
        expect(taskHistoryStore.atomicReadAndUpdate).not.toHaveBeenCalled();
        const continuationRun = runScheduledContinuation();
        await vi.waitFor(() => expect(parentInstanceA.resumeAfterDelegation).toHaveBeenCalledTimes(1));
        await expect(providerBTransition).resolves.toBe(childC2);
        expect(removeParentB).toHaveBeenCalledTimes(1);
        expect(createChildC2).toHaveBeenCalledTimes(1);
        expect(taskHistoryStore.atomicReadAndUpdate).toHaveBeenCalledTimes(1);
        expect(taskHistoryStore.get(parentItem.id)).toMatchObject({
            status: "delegated",
            awaitingChildId: "child-c2",
            delegatedToId: "child-c2",
            childIds: ["child-c1", "child-c2"],
        });
        await vi.waitFor(() => expect(childC2.run).toHaveBeenCalledTimes(1));
        expect(parentInstanceA.resumeAfterDelegation).toHaveBeenCalledTimes(1);
        expect(emitA).not.toHaveBeenCalledWith(RooCodeEventName.TaskDelegationResumed, parentItem.id, "child-c1");
        releaseChildRun();
        await childRun;
        releaseResume();
        await continuationRun;
        settleScheduledContinuation();
        await scheduledContinuationSettled;
        expect(emitA).toHaveBeenCalledWith(RooCodeEventName.TaskDelegationResumed, parentItem.id, "child-c1");
    });
    it("allows resumed work to re-enter the same parent transition queue", async () => {
        const parentInstance = {
            taskId: "parent-reentrant",
            abort: false,
            abandoned: false,
            resumeAfterDelegation: vi.fn(),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: parentInstance.taskId,
            status: "delegated",
            awaitingChildId: "child-reentrant",
            childIds: ["child-reentrant"],
            ts: 1,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-reentrant", status: "active" }, parentItem);
        let currentTask = { taskId: "child-reentrant" };
        let runScheduledContinuation;
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => currentTask),
            removeClineFromStack: vi.fn(async () => {
                currentTask = undefined;
            }),
            createTaskWithHistoryItem: vi.fn(async () => (currentTask = parentInstance)),
            taskScheduler: {
                schedule: vi.fn((_task, run) => {
                    runScheduledContinuation = run;
                    return new Promise(() => { });
                }),
            },
            taskHistoryStore,
        });
        const reentrantTransition = vi.fn();
        parentInstance.resumeAfterDelegation.mockImplementation(async () => {
            await ClineProvider.prototype.runDelegationTransition.call(provider, parentInstance.taskId, async () => reentrantTransition());
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: parentInstance.taskId,
            childTaskId: "child-reentrant",
            completionResultSummary: "done",
        });
        await runScheduledContinuation();
        expect(parentInstance.resumeAfterDelegation).toHaveBeenCalledTimes(1);
        expect(reentrantTransition).toHaveBeenCalledTimes(1);
    });
    it.each([
        { name: "cancelled child", cancelled: true },
        { name: "aborted parent instance", instance: { abort: true } },
        { name: "abandoned parent instance", instance: { abandoned: true } },
        { name: "current parent instance mismatch", currentMismatch: true },
        { name: "missing persisted parent", missingPersisted: true },
        { name: "non-active persisted parent", persisted: { status: "delegated" } },
        { name: "wrong completing child", persisted: { completedByChildId: "child-c2" } },
        { name: "new awaited child", persisted: { awaitingChildId: "child-c2" } },
        { name: "new delegated child", persisted: { delegatedToId: "child-c2" } },
    ])("skips resume for $name during ownership revalidation", async ({ cancelled, instance, currentMismatch, missingPersisted, persisted }) => {
        const emit = vi.fn();
        const log = vi.fn();
        const parentInstance = {
            taskId: "parent-stale-owner",
            abort: instance?.abort ?? false,
            abandoned: instance?.abandoned ?? false,
            resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
            overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
            overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
        };
        const parentItem = {
            id: parentInstance.taskId,
            status: "delegated",
            awaitingChildId: "child-c1",
            childIds: ["child-c1"],
            ts: 1,
            task: "Parent",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-c1", status: "active" }, parentItem);
        let currentTask = { taskId: "child-c1" };
        let runScheduledContinuation;
        const cancelledDelegationChildIds = new Set();
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit,
            log,
            getCurrentTask: vi.fn(() => currentTask),
            removeClineFromStack: vi.fn(async () => {
                currentTask = undefined;
            }),
            createTaskWithHistoryItem: vi.fn(async () => (currentTask = parentInstance)),
            taskScheduler: {
                schedule: vi.fn((_task, run) => {
                    runScheduledContinuation = run;
                    return new Promise(() => { });
                }),
            },
            taskHistoryStore,
            cancelledDelegationChildIds,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: parentInstance.taskId,
            childTaskId: "child-c1",
            completionResultSummary: "C1 done",
        });
        const completedParent = taskHistoryStore.get(parentInstance.taskId);
        if (cancelled)
            cancelledDelegationChildIds.add("child-c1");
        if (currentMismatch)
            currentTask = { taskId: "other-parent-instance" };
        taskHistoryStore.get.mockImplementation((id) => id === parentInstance.taskId && !missingPersisted
            ? { ...completedParent, ...persisted }
            : undefined);
        await runScheduledContinuation();
        expect(parentInstance.resumeAfterDelegation).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskDelegationResumed, parentInstance.taskId, "child-c1");
        expect(log).toHaveBeenCalledWith(expect.stringContaining("Skipping stale parent continuation"));
    });
    it("reopenParentFromDelegation propagates atomicUpdatePair failure — parent not reopened (RPD-04)", async () => {
        const parentItem = {
            id: "parent-rpd04",
            status: "delegated",
            awaitingChildId: "child-rpd04",
            childIds: ["child-rpd04"],
            ts: 700,
            task: "Parent RPD-04",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const persistError = new Error("atomic pair write failed");
        const atomicUpdatePair = vi.fn().mockRejectedValue(persistError);
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-rpd04", status: "active" }, parentItem, {
            atomicUpdatePair,
        });
        const createTaskWithHistoryItem = vi.fn();
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "child-rpd04" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem,
            taskHistoryStore,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        // Failure propagates — child is closed (step 4 already ran) but parent is NOT reopened
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-rpd04",
            childTaskId: "child-rpd04",
            completionResultSummary: "Child completion with persistence failure",
        })).rejects.toThrow(persistError);
        expect(createTaskWithHistoryItem).not.toHaveBeenCalled();
    });
    it("reopenParentFromDelegation aborts parent reopen when all persistence paths fail (RPD-05)", async () => {
        const persistError = new Error("parent status persist failed");
        const removeClineFromStack = vi.fn().mockResolvedValue(undefined);
        const createTaskWithHistoryItem = vi.fn();
        const parentItem = {
            id: "parent-rpd05",
            status: "delegated",
            awaitingChildId: "child-rpd05",
            childIds: ["child-rpd05"],
            ts: 800,
            task: "Parent RPD-05",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        // atomicUpdatePair failure aborts the reopen flow.
        const atomicUpdatePair = vi.fn().mockRejectedValue(persistError);
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "child-rpd05", status: "active" }, parentItem, {
            atomicUpdatePair,
        });
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            log: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "child-rpd05" })),
            removeClineFromStack,
            createTaskWithHistoryItem,
            taskHistoryStore,
            updateTaskHistory: vi.fn().mockRejectedValue(persistError),
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-rpd05",
            childTaskId: "child-rpd05",
            completionResultSummary: "Child completion",
        })).rejects.toThrow(persistError);
        // Child is closed before the atomic write (new ordering) — child closed, parent not reopened
        expect(removeClineFromStack).toHaveBeenCalledTimes(1);
        expect(createTaskWithHistoryItem).not.toHaveBeenCalled();
    });
    it("handles empty history gracefully when injecting synthetic messages", async () => {
        const parentItem = {
            id: "p5",
            status: "delegated",
            awaitingChildId: "c5",
            childIds: [],
            ts: 500,
            task: "P5",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub({ id: "c5", status: "active" }, parentItem);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            getCurrentTask: vi.fn(() => ({ taskId: "c5" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
        });
        // Mock read failures or empty returns
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p5",
            childTaskId: "c5",
            completionResultSummary: "Result",
        })).resolves.toBe(true);
        // Verify saves still occurred with just the injected message
        expect(saveTaskMessages).toHaveBeenCalledWith(expect.objectContaining({
            messages: [
                expect.objectContaining({
                    type: "say",
                    say: "subtask_result",
                }),
            ],
        }));
        expect(saveApiMessages).toHaveBeenCalledWith(expect.objectContaining({
            messages: [
                expect.objectContaining({
                    role: "user",
                }),
            ],
        }));
    });
    it("reopenParentFromDelegation aborts when parent is already active (stale-delegation guard)", async () => {
        const logSpy = vi.fn();
        const atomicUpdatePair = vi.fn();
        const saveTaskMessagesMock = vi.mocked(saveTaskMessages);
        const saveApiMessagesMock = vi.mocked(saveApiMessages);
        const makeProvider = (historyItem) => makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem }),
            emit: vi.fn(),
            log: logSpy,
            getCurrentTask: vi.fn(() => null),
            removeClineFromStack: vi.fn(),
            createTaskWithHistoryItem: vi.fn(),
            taskHistoryStore: { atomicUpdatePair, get: vi.fn() },
        });
        const providerActive = makeProvider({
            id: "parent-guard",
            status: "active",
            awaitingChildId: undefined,
        });
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(providerActive, {
            parentTaskId: "parent-guard",
            childTaskId: "child-guard",
            completionResultSummary: "should be ignored",
        })).resolves.toBe(false);
        expect(saveTaskMessagesMock).not.toHaveBeenCalled();
        expect(saveApiMessagesMock).not.toHaveBeenCalled();
        expect(atomicUpdatePair).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[reopenParentFromDelegation] Aborting"));
    });
    it("reopenParentFromDelegation aborts when in-process cancellation failed closed", async () => {
        const logSpy = vi.fn();
        const atomicUpdatePair = vi.fn();
        const saveTaskMessagesMock = vi.mocked(saveTaskMessages);
        const saveApiMessagesMock = vi.mocked(saveApiMessages);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({
                historyItem: {
                    id: "parent-guard",
                    status: "delegated",
                    awaitingChildId: "child-guard",
                },
            }),
            emit: vi.fn(),
            log: logSpy,
            getCurrentTask: vi.fn(() => null),
            removeClineFromStack: vi.fn(),
            createTaskWithHistoryItem: vi.fn(),
            taskHistoryStore: { atomicUpdatePair, get: vi.fn() },
            cancelledDelegationChildIds: new Set(["child-guard"]),
        });
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "parent-guard",
            childTaskId: "child-guard",
            completionResultSummary: "should be ignored",
        })).resolves.toBe(false);
        expect(saveTaskMessagesMock).not.toHaveBeenCalled();
        expect(saveApiMessagesMock).not.toHaveBeenCalled();
        expect(atomicUpdatePair).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[reopenParentFromDelegation] Aborting"));
    });
    it("reopenParentFromDelegation aborts when parent awaits a different child (stale-delegation guard)", async () => {
        const logSpy = vi.fn();
        const atomicUpdatePair = vi.fn();
        const saveTaskMessagesMock = vi.mocked(saveTaskMessages);
        const saveApiMessagesMock = vi.mocked(saveApiMessages);
        const makeProvider = (historyItem) => makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem }),
            emit: vi.fn(),
            log: logSpy,
            getCurrentTask: vi.fn(() => null),
            removeClineFromStack: vi.fn(),
            createTaskWithHistoryItem: vi.fn(),
            taskHistoryStore: { atomicUpdatePair, get: vi.fn() },
        });
        const providerWrongChild = makeProvider({
            id: "parent-guard",
            status: "delegated",
            awaitingChildId: "other-child",
        });
        await expect(ClineProvider.prototype.reopenParentFromDelegation.call(providerWrongChild, {
            parentTaskId: "parent-guard",
            childTaskId: "child-guard",
            completionResultSummary: "should be ignored",
        })).resolves.toBe(false);
        expect(saveTaskMessagesMock).not.toHaveBeenCalled();
        expect(saveApiMessagesMock).not.toHaveBeenCalled();
        expect(atomicUpdatePair).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[reopenParentFromDelegation] Aborting"));
    });
    it("serializes delegation transitions and continues after a rejected predecessor", async () => {
        const provider = makeProviderStub({});
        const calls = [];
        let rejectFirst;
        const first = provider["runDelegationTransition"]("parent-lock", async () => {
            calls.push("first");
            await new Promise((_resolve, reject) => {
                rejectFirst = reject;
            });
        });
        const second = provider["runDelegationTransition"]("parent-lock", async () => {
            calls.push("second");
            return "done";
        });
        await Promise.resolve();
        expect(calls).toEqual(["first"]);
        rejectFirst(new Error("first transition failed"));
        await expect(first).rejects.toThrow("first transition failed");
        await expect(second).resolves.toBe("done");
        expect(calls).toEqual(["first", "second"]);
    });
    it("reopenParentFromDelegation posts taskHistoryItemUpdated for both records when view is launched", async () => {
        const childItem = { id: "c-webview", status: "active" };
        const parentItem = {
            id: "p-webview",
            status: "delegated",
            awaitingChildId: "c-webview",
            childIds: [],
            ts: 100,
            task: "Parent webview",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        // The store exposes the initial records until atomicUpdatePair commits.
        const updatedChild = { ...childItem, status: "completed" };
        const updatedParent = {
            ...parentItem,
            status: "active",
            awaitingChildId: undefined,
            completedByChildId: "c-webview",
        };
        const itemMap = new Map([
            ["c-webview", childItem],
            ["p-webview", parentItem],
        ]);
        const taskHistoryStore = {
            atomicUpdatePair: vi.fn(async (_fId, _sId, fU, sU) => {
                // Child double provides id and status, the fields read by this updater.
                fU(childItem);
                // Parent double provides id, status, delegation links, timestamp, task, token counts, and cost.
                sU(parentItem);
                itemMap.set("c-webview", updatedChild);
                itemMap.set("p-webview", updatedParent);
                return [];
            }),
            get: vi.fn((id) => itemMap.get(id)),
        };
        const postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            isViewLaunched: true,
            getCurrentTask: vi.fn(() => ({ taskId: "c-webview" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
            postMessageToWebview,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p-webview",
            childTaskId: "c-webview",
            completionResultSummary: "Done",
        });
        // Must post taskHistoryItemUpdated for both the child (completed) and parent (active)
        const webviewCalls = postMessageToWebview.mock.calls.filter((c) => c[0]?.type === "taskHistoryItemUpdated");
        expect(webviewCalls).toHaveLength(2);
        const childMsg = webviewCalls.find((c) => c[0].taskHistoryItem.id === "c-webview");
        expect(childMsg?.[0].taskHistoryItem).toMatchObject({ id: "c-webview", status: "completed" });
        const parentMsg = webviewCalls.find((c) => c[0].taskHistoryItem.id === "p-webview");
        expect(parentMsg?.[0].taskHistoryItem).toMatchObject({ id: "p-webview", status: "active" });
        // Both must be sent after atomicUpdatePair (verified by call order)
        const atomicOrder = taskHistoryStore.atomicUpdatePair.mock.invocationCallOrder[0];
        for (const call of webviewCalls) {
            const msgOrder = postMessageToWebview.mock.invocationCallOrder[postMessageToWebview.mock.calls.indexOf(call)];
            expect(atomicOrder).toBeLessThan(msgOrder);
        }
    });
    it("reopenParentFromDelegation does NOT post taskHistoryItemUpdated when view is not launched", async () => {
        const childItem = { id: "c-noview", status: "active" };
        const parentItem = {
            id: "p-noview",
            status: "delegated",
            awaitingChildId: "c-noview",
            childIds: [],
            ts: 100,
            task: "Parent no-view",
            tokensIn: 0,
            tokensOut: 0,
            totalCost: 0,
        };
        const taskHistoryStore = makeTaskHistoryStoreStub(childItem, parentItem);
        const postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        const provider = makeProviderStub({
            contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
            getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
            emit: vi.fn(),
            isViewLaunched: false,
            getCurrentTask: vi.fn(() => ({ taskId: "c-noview" })),
            removeClineFromStack: vi.fn().mockResolvedValue(undefined),
            createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
            }),
            taskHistoryStore,
            postMessageToWebview,
        });
        vi.mocked(readTaskMessages).mockResolvedValue([]);
        vi.mocked(readApiMessages).mockResolvedValue([]);
        await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
            parentTaskId: "p-noview",
            childTaskId: "c-noview",
            completionResultSummary: "Done",
        });
        const webviewCalls = postMessageToWebview.mock.calls.filter((c) => c[0]?.type === "taskHistoryItemUpdated");
        expect(webviewCalls).toHaveLength(0);
    });
    describe("atomicUpdatePair handoff correctness", () => {
        it("after reopenParentFromDelegation, child is completed and parent is active atomically", async () => {
            const parentItem = {
                id: "p-handoff",
                status: "delegated",
                awaitingChildId: "c-handoff",
                childIds: [],
                ts: 100,
                task: "Parent",
                tokensIn: 0,
                tokensOut: 0,
                totalCost: 0,
            };
            const childItem = { id: "c-handoff", status: "active" };
            let capturedChildResult;
            let capturedParentResult;
            const atomicUpdatePair = vi.fn(async (_firstId, _secondId, firstUpdater, secondUpdater) => {
                // Both updaters must be applied atomically
                capturedChildResult = firstUpdater(childItem);
                capturedParentResult = secondUpdater(parentItem);
                return [];
            });
            const taskHistoryStore = { atomicUpdatePair, get: vi.fn(() => childItem) };
            const provider = makeProviderStub({
                contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
                getTaskWithId: vi.fn().mockResolvedValue({ historyItem: parentItem }),
                emit: vi.fn(),
                getCurrentTask: vi.fn(() => ({ taskId: "c-handoff" })),
                removeClineFromStack: vi.fn().mockResolvedValue(undefined),
                createTaskWithHistoryItem: vi.fn().mockResolvedValue({
                    resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                }),
                taskHistoryStore,
            });
            vi.mocked(readTaskMessages).mockResolvedValue([]);
            vi.mocked(readApiMessages).mockResolvedValue([]);
            await ClineProvider.prototype.reopenParentFromDelegation.call(provider, {
                parentTaskId: "p-handoff",
                childTaskId: "c-handoff",
                completionResultSummary: "Done",
            });
            // After atomicUpdatePair: child completed AND parent active — never one without the other
            expect(capturedChildResult?.status).toBe("completed");
            expect(capturedParentResult?.status).toBe("active");
            expect(capturedParentResult?.awaitingChildId).toBeUndefined();
            expect(capturedParentResult?.completedByChildId).toBe("c-handoff");
        });
    });
    describe("Issue #566 — manual stop/resume of a delegated subtask", () => {
        it("reopens the parent after a subtask is cancelled mid-stream, resumed, and completes (interrupted → attempt_completion)", async () => {
            // Step 1: simulate cancelTask()'s persisted transition — child "active" → "interrupted",
            // parent stays "delegated" with awaitingChildId intact (ClineProvider.ts cancelTaskInternal).
            const childItem = {
                id: "child-566",
                status: "interrupted",
                parentTaskId: "parent-566",
                ts: 1,
                task: "Child task",
                tokensIn: 0,
                tokensOut: 0,
                totalCost: 0,
                mode: "code",
                workspace: "/tmp",
            };
            const parentItem = {
                id: "parent-566",
                status: "delegated",
                delegatedToId: "child-566",
                awaitingChildId: "child-566",
                childIds: ["child-566"],
                ts: 0,
                task: "Parent task",
                tokensIn: 0,
                tokensOut: 0,
                totalCost: 0,
                mode: "code",
                workspace: "/tmp",
            };
            // Step 2: user clicks "Resume" — the extension rehydrates the child from its persisted
            // history item (createTaskWithHistoryItem passes historyItem.status through as
            // initialStatus), so the resumed task instance still reports "interrupted".
            let currentActiveId = "child-566";
            let currentTask = {
                taskId: "child-566",
            };
            const emitSpy = vi.fn();
            const removeClineFromStack = vi.fn().mockImplementation(async () => {
                currentActiveId = undefined;
                currentTask = undefined;
            });
            const createTaskWithHistoryItem = vi.fn().mockImplementation(async (historyItem) => {
                currentActiveId = historyItem.id;
                currentTask = {
                    taskId: historyItem.id,
                    resumeAfterDelegation: vi.fn().mockResolvedValue(undefined),
                    overwriteClineMessages: vi.fn().mockResolvedValue(undefined),
                    overwriteApiConversationHistory: vi.fn().mockResolvedValue(undefined),
                };
                return currentTask;
            });
            const getTaskWithId = vi.fn(async (id) => {
                const item = id === "child-566" ? childItem : id === "parent-566" ? parentItem : undefined;
                if (!item)
                    throw new Error("Task not found");
                return { historyItem: item };
            });
            const taskHistoryStore = {
                atomicUpdatePair: vi.fn(async (_firstId, _secondId, firstUpdater, secondUpdater) => {
                    Object.assign(childItem, firstUpdater(childItem));
                    Object.assign(parentItem, secondUpdater(parentItem));
                    return [];
                }),
                get: vi.fn((id) => id === "child-566" ? childItem : id === "parent-566" ? parentItem : undefined),
            };
            const provider = makeProviderStub({
                contextProxy: { globalStorageUri: { fsPath: "/tmp" } },
                getTaskWithId,
                emit: emitSpy,
                getCurrentTask: vi.fn(() => currentTask),
                removeClineFromStack,
                createTaskWithHistoryItem,
                taskHistoryStore,
                reopenParentFromDelegation: vi.fn(async (params) => {
                    // Intentional self-reference: the provider variable is initialized before this stub is invoked.
                    return await ClineProvider.prototype.reopenParentFromDelegation.call(provider, params);
                }),
            });
            vi.mocked(readTaskMessages).mockResolvedValue([]);
            vi.mocked(readApiMessages).mockResolvedValue([]);
            // Step 3: the resumed subtask finishes its work and calls attempt_completion.
            const { attemptCompletionTool } = await import("../core/tools/AttemptCompletionTool");
            const resumedChildTask = {
                taskId: "child-566",
                parentTask: undefined, // live parent reference is gone after resume; only parentTaskId survives
                parentTaskId: "parent-566",
                historyItem: { parentTaskId: "parent-566" },
                providerRef: { deref: () => provider },
                ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
                say: vi.fn().mockResolvedValue(undefined),
                emit: vi.fn(),
                getTokenUsage: vi.fn(() => ({})),
                toolUsage: {},
                clineMessages: [],
                userMessageContent: [],
                consecutiveMistakeCount: 0,
                emitFinalTokenUsageUpdate: vi.fn(),
                flushTelemetryInstallment: vi.fn(),
                waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
            };
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Child finished after resume" },
                nativeArgs: { result: "Child finished after resume" },
                partial: false,
            };
            await attemptCompletionTool.handle(resumedChildTask, block, {
                askApproval: vi.fn(),
                handleError: vi.fn(async (_action, err) => {
                    throw err;
                }),
                pushToolResult: vi.fn(),
                askFinishSubTaskApproval: vi.fn(async () => true),
                toolDescription: () => "desc",
                // This callbacks double omits toolCallId because this path does not read it.
            });
            await vi.waitFor(() => expect(currentTask?.resumeAfterDelegation).toHaveBeenCalledTimes(1));
            // The parent must regain control — this is the exact behavior issue #566 reported as broken.
            expect(currentActiveId).toBe("parent-566");
            expect(childItem.status).toBe("completed");
            expect(parentItem.status).toBe("active");
            expect(parentItem.awaitingChildId).toBeUndefined();
            const eventNames = emitSpy.mock.calls.map((c) => c[0]);
            expect(eventNames).toContain(RooCodeEventName.TaskDelegationCompleted);
            expect(eventNames).toContain(RooCodeEventName.TaskDelegationResumed);
        });
    });
});
//# sourceMappingURL=ClineProvider.history-resume-delegation.spec.js.map