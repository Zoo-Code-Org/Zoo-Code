import { RooCodeEventName } from "@roo-code/types";
// Mock the formatResponse module before importing the tool
vi.mock("../../prompts/responses", () => ({
    formatResponse: {
        toolError: vi.fn((msg) => `Error: ${msg}`),
        toolResult: vi.fn((msg) => `Result: ${msg}`),
        toolDenied: vi.fn(() => "Denied"),
    },
}));
// Mock vscode module
vi.mock("vscode", () => ({
    workspace: {
        getConfiguration: vi.fn(() => ({
            get: vi.fn(),
        })),
    },
}));
// Mock Package module
vi.mock("../../../shared/package", () => ({
    Package: {
        name: "zoo-code",
    },
}));
import { attemptCompletionTool } from "../AttemptCompletionTool";
import * as vscode from "vscode";
describe("attemptCompletionTool", () => {
    const expandedContent = [{ type: "text", text: "expanded" }];
    let mockTask;
    let mockPushToolResult;
    let mockAskApproval;
    let mockHandleError;
    let mockToolDescription;
    let mockAskFinishSubTaskApproval;
    let mockGetConfiguration;
    beforeEach(() => {
        mockPushToolResult = vi.fn();
        mockAskApproval = vi.fn();
        mockHandleError = vi.fn();
        mockToolDescription = vi.fn();
        mockAskFinishSubTaskApproval = vi.fn();
        mockGetConfiguration = vi.fn(() => ({
            get: vi.fn((key, defaultValue) => {
                if (key === "preventCompletionWithOpenTodos") {
                    return defaultValue; // Default to false unless overridden in test
                }
                return defaultValue;
            }),
        }));
        // Setup vscode mock
        vi.mocked(vscode.workspace.getConfiguration).mockImplementation(mockGetConfiguration);
        mockTask = {
            userMessageContent: [],
            userInputContent: vi.fn().mockResolvedValue(expandedContent),
            consecutiveMistakeCount: 0,
            recordToolError: vi.fn(),
            todoList: undefined,
            say: vi.fn().mockResolvedValue(undefined),
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
            emitFinalTokenUsageUpdate: vi.fn(),
            emit: vi.fn(),
            getTokenUsage: vi.fn().mockReturnValue({}),
            toolUsage: {},
            messageCounts: { user: 0, assistant: 0 },
            taskId: "task_1",
            apiConfiguration: { apiProvider: "test" },
            api: { getModel: vi.fn().mockReturnValue({ id: "test-model", info: {} }) },
            flushTelemetryInstallment: vi.fn(),
            setPendingTaskAction: vi.fn(),
            persistQueuedFeedbackAndAcknowledge: vi.fn().mockResolvedValue(true),
            waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
        };
    });
    describe("todo list validation", () => {
        it("should allow completion when there is no todo list", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            mockTask.todoList = undefined;
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            // Should not call pushToolResult with an error for empty todo list
            expect(mockTask.consecutiveMistakeCount).toBe(0);
            expect(mockTask.recordToolError).not.toHaveBeenCalled();
        });
        it("should allow completion when todo list is empty", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            mockTask.todoList = [];
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            expect(mockTask.consecutiveMistakeCount).toBe(0);
            expect(mockTask.recordToolError).not.toHaveBeenCalled();
        });
        it("should allow completion when all todos are completed", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const completedTodos = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "completed" },
            ];
            mockTask.todoList = completedTodos;
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            expect(mockTask.consecutiveMistakeCount).toBe(0);
            expect(mockTask.recordToolError).not.toHaveBeenCalled();
        });
        it("should prevent completion when there are pending todos", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const todosWithPending = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "pending" },
            ];
            mockTask.todoList = todosWithPending;
            // Enable the setting to prevent completion with open todos
            mockGetConfiguration.mockReturnValue({
                get: vi.fn((key, defaultValue) => {
                    if (key === "preventCompletionWithOpenTodos") {
                        return true; // Setting is enabled
                    }
                    return defaultValue;
                }),
            });
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion");
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Cannot complete task while there are incomplete todos"));
        });
        it("should prevent completion when there are in-progress todos", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const todosWithInProgress = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "in_progress" },
            ];
            mockTask.todoList = todosWithInProgress;
            // Enable the setting to prevent completion with open todos
            mockGetConfiguration.mockReturnValue({
                get: vi.fn((key, defaultValue) => {
                    if (key === "preventCompletionWithOpenTodos") {
                        return true; // Setting is enabled
                    }
                    return defaultValue;
                }),
            });
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion");
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Cannot complete task while there are incomplete todos"));
        });
        it("should prevent completion when there are mixed incomplete todos", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const mixedTodos = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "pending" },
                { id: "3", content: "Third task", status: "in_progress" },
            ];
            mockTask.todoList = mixedTodos;
            // Enable the setting to prevent completion with open todos
            mockGetConfiguration.mockReturnValue({
                get: vi.fn((key, defaultValue) => {
                    if (key === "preventCompletionWithOpenTodos") {
                        return true; // Setting is enabled
                    }
                    return defaultValue;
                }),
            });
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion");
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Cannot complete task while there are incomplete todos"));
        });
        it("should allow completion when setting is disabled even with incomplete todos", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const todosWithPending = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "pending" },
            ];
            mockTask.todoList = todosWithPending;
            // Ensure the setting is disabled (default behavior)
            mockGetConfiguration.mockReturnValue({
                get: vi.fn((key, defaultValue) => {
                    if (key === "preventCompletionWithOpenTodos") {
                        return false; // Setting is disabled
                    }
                    return defaultValue;
                }),
            });
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            // Should not prevent completion when setting is disabled
            expect(mockTask.consecutiveMistakeCount).toBe(0);
            expect(mockTask.recordToolError).not.toHaveBeenCalled();
            expect(mockPushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("Cannot complete task while there are incomplete todos"));
        });
        it("should prevent completion when setting is enabled with incomplete todos", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const todosWithPending = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "pending" },
            ];
            mockTask.todoList = todosWithPending;
            // Enable the setting
            mockGetConfiguration.mockReturnValue({
                get: vi.fn((key, defaultValue) => {
                    if (key === "preventCompletionWithOpenTodos") {
                        return true; // Setting is enabled
                    }
                    return defaultValue;
                }),
            });
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            // Should prevent completion when setting is enabled and there are incomplete todos
            expect(mockTask.consecutiveMistakeCount).toBe(1);
            expect(mockTask.recordToolError).toHaveBeenCalledWith("attempt_completion");
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Cannot complete task while there are incomplete todos"));
        });
        it("should allow completion when setting is enabled but all todos are completed", async () => {
            const block = {
                type: "tool_use",
                name: "attempt_completion",
                params: { result: "Task completed successfully" },
                nativeArgs: { result: "Task completed successfully" },
                partial: false,
            };
            const completedTodos = [
                { id: "1", content: "First task", status: "completed" },
                { id: "2", content: "Second task", status: "completed" },
            ];
            mockTask.todoList = completedTodos;
            // Enable the setting
            mockGetConfiguration.mockReturnValue({
                get: vi.fn((key, defaultValue) => {
                    if (key === "preventCompletionWithOpenTodos") {
                        return true; // Setting is enabled
                    }
                    return defaultValue;
                }),
            });
            const callbacks = {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
                askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                toolDescription: mockToolDescription,
            };
            await attemptCompletionTool.handle(mockTask, block, callbacks);
            // Should allow completion when setting is enabled but all todos are completed
            expect(mockTask.consecutiveMistakeCount).toBe(0);
            expect(mockTask.recordToolError).not.toHaveBeenCalled();
            expect(mockPushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("Cannot complete task while there are incomplete todos"));
        });
        describe("tool failure guardrail", () => {
            it("should prevent completion when a previous tool failed in the current turn", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Task completed successfully" },
                    nativeArgs: { result: "Task completed successfully" },
                    partial: false,
                };
                mockTask.todoList = undefined;
                mockTask.didToolFailInCurrentTurn = true;
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                const mockSay = vi.fn();
                mockTask.say = mockSay;
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockSay).toHaveBeenCalledWith("error", expect.stringContaining("errors.attempt_completion_tool_failed"));
                expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("errors.attempt_completion_tool_failed"));
            });
            it("should allow completion when no tools failed", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Task completed successfully" },
                    nativeArgs: { result: "Task completed successfully" },
                    partial: false,
                };
                mockTask.todoList = undefined;
                mockTask.didToolFailInCurrentTurn = false;
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockTask.consecutiveMistakeCount).toBe(0);
                expect(mockTask.recordToolError).not.toHaveBeenCalled();
            });
        });
        describe("completion lifecycle", () => {
            it("delegates an active subtask completion when the active parent awaits that child", async () => {
                let markPersistenceReady;
                const persistenceReady = new Promise((resolve) => {
                    markPersistenceReady = () => resolve(true);
                });
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "active", awaitingChildId: "child-1" },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    clearPendingTaskAction: vi.fn().mockResolvedValue(true),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
                    emitDelegatedTaskCompleted: vi.fn(),
                };
                const emitFinalTokenUsageUpdate = vi.fn();
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                    emitFinalTokenUsageUpdate,
                    waitForCurrentAssistantMessagePersistence: vi.fn(() => persistenceReady),
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-attempt-completion",
                };
                const handlingCompletion = attemptCompletionTool.handle(mockTask, block, callbacks);
                await vi.waitFor(() => expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalled());
                expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled();
                markPersistenceReady();
                await handlingCompletion;
                expect(mockAskFinishSubTaskApproval).toHaveBeenCalled();
                expect(mockProvider.setPendingTaskAction).toHaveBeenCalledWith("child-1", {
                    kind: "finish_subtask",
                    actionId: "call-attempt-completion",
                    approvalText: JSON.stringify({ tool: "finishTask" }),
                    parentTaskId: "parent-1",
                    result: "9",
                });
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
                    parentTaskId: "parent-1",
                    childTaskId: "child-1",
                    completionResultSummary: "9",
                    pendingActionId: "call-attempt-completion",
                });
                expect(mockTask.ask).not.toHaveBeenCalled();
                expect(mockPushToolResult).toHaveBeenCalledWith("");
                expect(mockTask.emitFinalTokenUsageUpdate).toHaveBeenCalledTimes(1);
                expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1);
                expect(mockPushToolResult.mock.invocationCallOrder[0]).toBeLessThan(emitFinalTokenUsageUpdate.mock.invocationCallOrder[0]);
                expect(emitFinalTokenUsageUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockProvider.emitDelegatedTaskCompleted.mock.invocationCallOrder[0]);
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it("does not delegate or emit completion when child history persistence fails", async () => {
                const persistenceError = new Error("history unavailable");
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => Promise.resolve({
                        historyItem: id === "child-1"
                            ? { id, status: "active" }
                            : { id, status: "active", awaitingChildId: "child-1" },
                    })),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                    waitForCurrentAssistantMessagePersistence: vi.fn().mockRejectedValue(persistenceError),
                });
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-attempt-completion",
                });
                expect(mockHandleError).toHaveBeenCalledWith("persisting task completion", persistenceError);
                expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled();
                expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled();
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it("does not delegate or report an error when child history persistence is cancelled", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => Promise.resolve({
                        historyItem: id === "child-1"
                            ? { id, status: "active" }
                            : { id, status: "active", awaitingChildId: "child-1" },
                    })),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                    waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(false),
                });
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-attempt-completion",
                });
                expect(mockHandleError).not.toHaveBeenCalled();
                expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled();
                expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled();
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it("does not reopen the parent when persistence is cancelled during approval", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => Promise.resolve({
                        historyItem: id === "child-1"
                            ? { id, status: "active" }
                            : { id, status: "active", awaitingChildId: "child-1" },
                    })),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                    waitForCurrentAssistantMessagePersistence: vi
                        .fn()
                        .mockResolvedValueOnce(true)
                        .mockResolvedValueOnce(false),
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-attempt-completion",
                });
                expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalledTimes(2);
                expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled();
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it("falls through to standalone completion when parent delegation becomes stale after approval", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    clearPendingTaskAction: vi.fn().mockResolvedValue(true),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockTask.ask = vi.fn().mockResolvedValue({ response: "messageResponse", text: "revise", images: [] });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-stale-completion",
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
                    parentTaskId: "parent-1",
                    childTaskId: "child-1",
                    completionResultSummary: "9",
                    pendingActionId: "call-stale-completion",
                });
                expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "call-stale-completion");
                expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false);
                expect(mockPushToolResult).not.toHaveBeenCalledWith("");
                // Flush once per validated attempt_completion call, before delegation is
                // attempted, independent of whether delegation succeeds.
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
            });
            it("does not resume the parent when the parent is no longer awaiting this child", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "active", awaitingChildId: undefined },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(undefined),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled();
                expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled();
                expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"));
                expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
            });
            it("delegates an interrupted subtask completion when the parent is still delegated and awaiting that child", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "interrupted" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(true),
                    emitDelegatedTaskCompleted: vi.fn(),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockAskFinishSubTaskApproval).toHaveBeenCalled();
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
                    parentTaskId: "parent-1",
                    childTaskId: "child-1",
                    completionResultSummary: "9",
                });
                expect(mockTask.ask).not.toHaveBeenCalled();
                expect(mockPushToolResult).toHaveBeenCalledWith("");
                expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1);
            });
            it("does not resume the parent when the parent is active but awaiting a different child", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "active", awaitingChildId: "different-child" },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(undefined),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockAskFinishSubTaskApproval).not.toHaveBeenCalled();
                expect(mockProvider.reopenParentFromDelegation).not.toHaveBeenCalled();
                expect(mockProvider.log).toHaveBeenCalledWith(expect.stringContaining("Skipping delegation"));
                expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
            });
            it("emits TaskCompleted only when completion is accepted", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "2" },
                    nativeArgs: { result: "2" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockHandleError).not.toHaveBeenCalled();
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
                expect(mockTask.waitForCurrentAssistantMessagePersistence).toHaveBeenCalledTimes(1);
                expect(vi.mocked(mockTask.waitForCurrentAssistantMessagePersistence).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(mockTask.emit).mock.invocationCallOrder[0]);
                expect(mockTask.emit).toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, "task_1", expect.anything(), expect.anything());
            });
            it("does not emit TaskCompleted when persistence is cancelled", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "2" },
                    nativeArgs: { result: "2" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
                mockTask.waitForCurrentAssistantMessagePersistence = vi.fn().mockResolvedValue(false);
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockHandleError).not.toHaveBeenCalled();
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it("reports accepted-completion persistence failures with persistence context", async () => {
                const persistenceError = new Error("history write failed");
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "2" },
                    nativeArgs: { result: "2" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
                mockTask.waitForCurrentAssistantMessagePersistence = vi.fn().mockRejectedValue(persistenceError);
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockHandleError).toHaveBeenCalledWith("persisting task completion", persistenceError);
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it("reports telemetry but does not emit the public TaskCompleted event when user provides follow-up feedback", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "2" },
                    nativeArgs: { result: "2" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({
                    response: "messageResponse",
                    text: "Different question now: what is 3+3?",
                    images: [],
                });
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockHandleError).not.toHaveBeenCalled();
                // Telemetry is reported on every model-initiated attempt_completion call,
                // regardless of whether the user accepts, declines, or gives feedback.
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
                expect(mockTask.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
                // The public RooCodeEventName.TaskCompleted API event still only fires once
                // the user actually accepts the result.
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
                expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("<user_message>"));
            });
            it("durably persists queued completion feedback before continuing", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Done" },
                    nativeArgs: { result: "Done" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({
                    response: "messageResponse",
                    text: "One more change",
                    queuedMessageId: "queued-1",
                });
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockTask.persistQueuedFeedbackAndAcknowledge).toHaveBeenCalledWith("queued-1", "One more change", undefined);
                expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("One more change"));
            });
            it("does not continue when queued completion feedback persistence fails", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Done" },
                    nativeArgs: { result: "Done" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({
                    response: "messageResponse",
                    text: "One more change",
                    queuedMessageId: "queued-1",
                });
                mockTask.persistQueuedFeedbackAndAcknowledge = vi.fn().mockResolvedValue(false);
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockHandleError).toHaveBeenCalledWith("inspecting site", expect.objectContaining({ message: expect.stringContaining("queued-1") }));
                expect(mockPushToolResult).not.toHaveBeenCalled();
            });
            it("records image-only completion feedback before continuing", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Done" },
                    nativeArgs: { result: "Done" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({
                    response: "messageResponse",
                    images: ["data:image/png;base64,feedback"],
                });
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockTask.say).toHaveBeenCalledWith("user_feedback", "", ["data:image/png;base64,feedback"]);
                expect(mockPushToolResult).toHaveBeenCalledTimes(1);
            });
            it.each([
                { label: "user segments", text: "@/allowed", segments: [{ text: "@/allowed", source: "user" }] },
                {
                    label: "mixed segments",
                    text: "@/secret @/mine",
                    segments: [
                        { text: "@/secret ", source: "generated" },
                        { text: "@/mine", source: "user" },
                    ],
                },
                { label: "missing segments", text: "@/secret", segments: undefined },
                { label: "undefined feedback", text: undefined, segments: undefined },
            ])("hands the feedback with $label to Task.userInputContent", async ({ text, segments }) => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Done" },
                    nativeArgs: { result: "Done" },
                    partial: false,
                };
                mockTask.ask = vi.fn().mockResolvedValue({ response: "messageResponse", text, images: [], segments });
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockTask.userInputContent).toHaveBeenCalledWith(text ?? "", segments);
                expect(mockTask.userMessageContent).toEqual(expandedContent);
            });
            it("does not clear pending metadata when stale delegation continues without an action id", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "Done" },
                    nativeArgs: { result: "Done" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => Promise.resolve({
                        historyItem: id === "child-1"
                            ? { id, status: "active" }
                            : { id, status: "delegated", awaitingChildId: "child-1" },
                    })),
                    setPendingTaskAction: vi.fn(),
                    clearPendingTaskAction: vi.fn(),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                await attemptCompletionTool.handle(mockTask, block, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolCallId: "",
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                });
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledWith({
                    parentTaskId: "parent-1",
                    childTaskId: "child-1",
                    completionResultSummary: "Done",
                });
                expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled();
                expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false);
            });
            it("returns the ball to a still-awaiting parent when the user accepts the completion ask after a failed handoff", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    clearPendingTaskAction: vi.fn().mockResolvedValue(true),
                    reopenParentFromDelegation: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
                    emitDelegatedTaskCompleted: vi.fn(),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-retry",
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                // The first handoff fails once (transient), the tool falls through to the
                // completion ask, and the user's yes must re-attempt the delegation instead
                // of acknowledging a subtask its parent still awaits (issue #2677).
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(2);
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(1, {
                    parentTaskId: "parent-1",
                    childTaskId: "child-1",
                    completionResultSummary: "9",
                    pendingActionId: "call-retry",
                });
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenNthCalledWith(2, {
                    parentTaskId: "parent-1",
                    childTaskId: "child-1",
                    completionResultSummary: "9",
                });
                expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "call-retry");
                expect(mockProvider.emitDelegatedTaskCompleted).toHaveBeenCalledTimes(1);
                expect(mockPushToolResult).toHaveBeenCalledWith("");
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
            it.each(["read failure", "missing parent"])("acknowledges without another handoff when the retry gate has a %s", async (failure) => {
                let parentReads = 0;
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id !== "parent-1")
                            throw new Error(`Unexpected task ${id}`);
                        if (++parentReads === 1) {
                            return Promise.resolve({
                                historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
                            });
                        }
                        return failure === "read failure"
                            ? Promise.reject(new Error("Parent history is unavailable"))
                            : Promise.resolve({ historyItem: undefined });
                    }),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    clearPendingTaskAction: vi.fn().mockResolvedValue(true),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
                    emitDelegatedTaskCompleted: vi.fn(),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockAskFinishSubTaskApproval.mockResolvedValue(true);
                await attemptCompletionTool.handle(mockTask, {
                    type: "tool_use",
                    name: "attempt_completion",
                    partial: false,
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                }, {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    toolDescription: mockToolDescription,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolCallId: "retry-gate",
                });
                expect(parentReads).toBe(2);
                expect(mockTask.ask).toHaveBeenCalledWith("completion_result", "", false);
                expect(mockAskFinishSubTaskApproval).toHaveBeenCalledTimes(1);
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1);
                expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "retry-gate");
                expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled();
                expect(mockTask.emit).toHaveBeenCalledTimes(1);
                expect(mockTask.emit).toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, "child-1", {}, {});
                expect(mockHandleError).not.toHaveBeenCalled();
            });
            it("falls back to a standalone acknowledgment when the user denies the retried finish ask", async () => {
                const block = {
                    type: "tool_use",
                    name: "attempt_completion",
                    params: { result: "9" },
                    nativeArgs: { result: "9" },
                    partial: false,
                };
                const mockProvider = {
                    log: vi.fn(),
                    getTaskWithId: vi.fn().mockImplementation((id) => {
                        if (id === "child-1") {
                            return Promise.resolve({ historyItem: { id, status: "active" } });
                        }
                        if (id === "parent-1") {
                            return Promise.resolve({
                                historyItem: { id, status: "delegated", awaitingChildId: "child-1" },
                            });
                        }
                        throw new Error(`unexpected task id ${id}`);
                    }),
                    setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
                    clearPendingTaskAction: vi.fn().mockResolvedValue(true),
                    reopenParentFromDelegation: vi.fn().mockResolvedValue(false),
                    emitDelegatedTaskCompleted: vi.fn(),
                };
                Object.assign(mockTask, {
                    taskId: "child-1",
                    parentTaskId: "parent-1",
                    providerRef: { deref: () => mockProvider },
                });
                mockTask.ask = vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
                mockAskFinishSubTaskApproval.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
                const callbacks = {
                    askApproval: mockAskApproval,
                    handleError: mockHandleError,
                    pushToolResult: mockPushToolResult,
                    askFinishSubTaskApproval: mockAskFinishSubTaskApproval,
                    toolDescription: mockToolDescription,
                    toolCallId: "call-retry-deny",
                };
                await attemptCompletionTool.handle(mockTask, block, callbacks);
                expect(mockAskFinishSubTaskApproval).toHaveBeenCalledTimes(2);
                expect(mockProvider.reopenParentFromDelegation).toHaveBeenCalledTimes(1);
                expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "call-retry-deny");
                expect(mockProvider.emitDelegatedTaskCompleted).not.toHaveBeenCalled();
                // The user chose to keep the subtask open: the retried finish ask resolves
                // like the first one, with a tool denial the model can act on.
                expect(mockPushToolResult).toHaveBeenCalledWith("Denied");
                expect(mockTask.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
            });
        });
    });
});
describe("attemptCompletionTool telemetry invariants", () => {
    function makeTask(overrides = {}) {
        return {
            consecutiveMistakeCount: 0,
            recordToolError: vi.fn(),
            todoList: undefined,
            say: vi.fn().mockResolvedValue(undefined),
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
            emitFinalTokenUsageUpdate: vi.fn(),
            emit: vi.fn(),
            getTokenUsage: vi.fn().mockReturnValue({}),
            toolUsage: {},
            messageCounts: { user: 0, assistant: 0 },
            taskId: "task_1",
            flushTelemetryInstallment: vi.fn(),
            waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
            ...overrides,
        };
    }
    it("does not emit a duplicate telemetry installment when replaying an already-completed subtask from history", async () => {
        const block = {
            type: "tool_use",
            name: "attempt_completion",
            params: { result: "done" },
            nativeArgs: { result: "done" },
            partial: false,
        };
        const mockProvider = {
            log: vi.fn(),
            getTaskWithId: vi.fn().mockImplementation((id) => {
                if (id === "child-1")
                    return Promise.resolve({ historyItem: { id, status: "completed" } });
                throw new Error(`unexpected task id ${id}`);
            }),
            reopenParentFromDelegation: vi.fn(),
        };
        const task = makeTask({
            taskId: "child-1",
            parentTaskId: "parent-1",
            toolUsage: { read_file: { attempts: 5, failures: 0 } },
            messageCounts: { user: 3, assistant: 4 },
        });
        Object.assign(task, { providerRef: { deref: () => mockProvider } });
        await attemptCompletionTool.handle(task, block, {
            askApproval: vi.fn(),
            handleError: vi.fn(),
            pushToolResult: vi.fn(),
            toolCallId: "",
            askFinishSubTaskApproval: vi.fn(),
            toolDescription: vi.fn(),
        });
        expect(task.flushTelemetryInstallment).not.toHaveBeenCalled();
    });
    it("does not emit the public TaskCompleted event when replaying an already-completed subtask from history", async () => {
        const block = {
            type: "tool_use",
            name: "attempt_completion",
            params: { result: "done" },
            nativeArgs: { result: "done" },
            partial: false,
        };
        const mockProvider = {
            log: vi.fn(),
            getTaskWithId: vi.fn().mockImplementation((id) => {
                if (id === "child-1")
                    return Promise.resolve({ historyItem: { id, status: "completed" } });
                throw new Error(`unexpected task id ${id}`);
            }),
            reopenParentFromDelegation: vi.fn(),
        };
        const task = makeTask({
            taskId: "child-1",
            parentTaskId: "parent-1",
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
        });
        Object.assign(task, { providerRef: { deref: () => mockProvider } });
        await attemptCompletionTool.handle(task, block, {
            askApproval: vi.fn(),
            handleError: vi.fn(),
            pushToolResult: vi.fn(),
            toolCallId: "",
            askFinishSubTaskApproval: vi.fn(),
            toolDescription: vi.fn(),
        });
        expect(task.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
    });
    it("emits the public TaskCompleted API event only when completion is accepted, but reports telemetry either way", async () => {
        const block = {
            type: "tool_use",
            name: "attempt_completion",
            params: { result: "done" },
            nativeArgs: { result: "done" },
            partial: false,
        };
        const task = makeTask({
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] }),
        });
        await attemptCompletionTool.handle(task, block, {
            askApproval: vi.fn(),
            handleError: vi.fn(),
            pushToolResult: vi.fn(),
            toolCallId: "",
            askFinishSubTaskApproval: vi.fn(),
            toolDescription: vi.fn(),
        });
        expect(task.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
        expect(task.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
        expect(task.emit).toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, "task_1", expect.anything(), expect.anything());
    });
    it("still reports telemetry for a model-initiated completion even when the user provides follow-up feedback instead of accepting", async () => {
        const block = {
            type: "tool_use",
            name: "attempt_completion",
            params: { result: "done" },
            nativeArgs: { result: "done" },
            partial: false,
        };
        const task = makeTask({
            ask: vi.fn().mockResolvedValue({ response: "messageResponse", text: "one more thing", images: [] }),
        });
        await attemptCompletionTool.handle(task, block, {
            askApproval: vi.fn(),
            handleError: vi.fn(),
            pushToolResult: vi.fn(),
            toolCallId: "",
            askFinishSubTaskApproval: vi.fn(),
            toolDescription: vi.fn(),
        });
        expect(task.flushTelemetryInstallment).toHaveBeenCalledTimes(1);
        expect(task.flushTelemetryInstallment).toHaveBeenCalledWith("attempt_completion");
        expect(task.emit).not.toHaveBeenCalledWith(RooCodeEventName.TaskCompleted, expect.anything(), expect.anything(), expect.anything());
    });
});
//# sourceMappingURL=attemptCompletionTool.spec.js.map