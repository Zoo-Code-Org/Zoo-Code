// npx vitest core/tools/__tests__/newTaskTool.spec.ts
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
        publisher: "ZooCodeOrganization",
        version: "1.0.0",
        outputChannel: "Zoo-Code",
    },
}));
// Mock other modules first - these are hoisted to the top
vi.mock("../../../shared/modes", () => ({
    getModeBySlug: vi.fn(),
    defaultModeSlug: "ask",
}));
vi.mock("../../prompts/responses", () => ({
    formatResponse: {
        toolError: vi.fn((msg) => `Tool Error: ${msg}`),
    },
}));
vi.mock("../updateTodoListTool", () => ({
    parseMarkdownChecklist: vi.fn((md) => {
        // Simple mock implementation
        const lines = md.split("\n").filter((line) => line.trim());
        return lines.map((line, index) => {
            let status = "pending";
            let content = line;
            if (line.includes("[x]") || line.includes("[X]")) {
                status = "completed";
                content = line.replace(/^\[x\]\s*/i, "");
            }
            else if (line.includes("[-]") || line.includes("[~]")) {
                status = "in_progress";
                content = line.replace(/^\[-\]\s*/, "").replace(/^\[~\]\s*/, "");
            }
            else {
                content = line.replace(/^\[\s*\]\s*/, "");
            }
            return {
                id: `todo-${index}`,
                content,
                status,
            };
        });
    }),
}));
// Mock dependencies after modules are mocked
const mockAskApproval = vi.fn();
const mockHandleError = vi.fn();
const mockPushToolResult = vi.fn();
const mockEmit = vi.fn();
const mockRecordToolError = vi.fn();
const mockSayAndCreateMissingParamError = vi.fn();
const mockStartSubtask = vi
    .fn()
    .mockResolvedValue({ taskId: "mock-subtask-id" });
// Adapter to satisfy legacy expectations while exercising new delegation path
const mockDelegateParentAndOpenChild = vi.fn(async (args) => {
    // Call legacy spy so existing expectations still pass
    await mockStartSubtask(args.message, args.initialTodos, args.mode);
    return { taskId: "child-1" };
});
const mockCheckpointSave = vi.fn();
// Mock the Cline instance and its methods/properties
const mockCline = {
    ask: vi.fn(),
    sayAndCreateMissingParamError: mockSayAndCreateMissingParamError,
    emit: mockEmit,
    recordToolError: mockRecordToolError,
    consecutiveMistakeCount: 0,
    pausedModeSlug: "ask",
    taskId: "mock-parent-task-id",
    enableCheckpoints: false,
    checkpointSave: mockCheckpointSave,
    startSubtask: mockStartSubtask,
    providerRef: {
        deref: vi.fn(() => ({
            getState: vi.fn(() => ({ customModes: [], mode: "ask" })),
            handleModeSwitch: vi.fn(),
            delegateParentAndOpenChild: mockDelegateParentAndOpenChild,
        })),
    },
};
// Import the class to test AFTER mocks are set up
import { newTaskTool } from "../NewTaskTool";
import { getModeBySlug } from "../../../shared/modes";
import * as vscode from "vscode";
const withNativeArgs = (block) => ({
    ...block,
    // Native tool calling: `nativeArgs` is the source of truth for tool execution.
    // These tests intentionally exercise missing-param behavior, so we allow undefined
    // values and let the tool's runtime validation handle it.
    nativeArgs: {
        mode: block.params.mode,
        message: block.params.message,
        todos: block.params.todos,
    },
});
describe("newTaskTool", () => {
    beforeEach(() => {
        // Reset mocks before each test
        vi.clearAllMocks();
        mockAskApproval.mockResolvedValue(true); // Default to approved
        vi.mocked(getModeBySlug).mockReturnValue({
            slug: "code",
            name: "Code Mode",
            roleDefinition: "Test role definition",
            groups: ["command", "read", "edit"],
        }); // Default valid mode
        mockCline.consecutiveMistakeCount = 0;
        // Default: VSCode setting is disabled
        const mockGet = vi.fn().mockReturnValue(false);
        vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
            get: mockGet,
        });
    });
    it("should correctly un-escape \\\\@ to \\@ in the message passed to the new task", async () => {
        const block = {
            type: "tool_use", // Add required 'type' property
            name: "new_task", // Correct property name
            params: {
                mode: "code",
                message: "Review this: \\\\@file1.txt and also \\\\\\\\@file2.txt", // Input with \\@ and \\\\@
                todos: "[ ] First task\n[ ] Second task",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        // Verify askApproval was called
        expect(mockAskApproval).toHaveBeenCalled();
        // Verify the message passed to startSubtask reflects the code's behavior in unit tests
        expect(mockStartSubtask).toHaveBeenCalledWith("Review this: \\@file1.txt and also \\\\\\@file2.txt", // Unit Test Expectation: \\@ -> \@, \\\\@ -> \\\\@
        expect.arrayContaining([
            expect.objectContaining({ content: "First task" }),
            expect.objectContaining({ content: "Second task" }),
        ]), "code");
        // Verify side effects
        expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task"));
    });
    it("should not un-escape single escaped @", async () => {
        const block = {
            type: "tool_use", // Add required 'type' property
            name: "new_task", // Correct property name
            params: {
                mode: "code",
                message: "This is already unescaped: \\@file1.txt",
                todos: "[ ] Test todo",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        expect(mockStartSubtask).toHaveBeenCalledWith("This is already unescaped: \\@file1.txt", // Expected: \@ remains \@
        expect.any(Array), "code");
    });
    it("should not un-escape non-escaped @", async () => {
        const block = {
            type: "tool_use", // Add required 'type' property
            name: "new_task", // Correct property name
            params: {
                mode: "code",
                message: "A normal mention @file1.txt",
                todos: "[ ] Test todo",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        expect(mockStartSubtask).toHaveBeenCalledWith("A normal mention @file1.txt", // Expected: @ remains @
        expect.any(Array), "code");
    });
    it("should handle mixed escaping scenarios", async () => {
        const block = {
            type: "tool_use", // Add required 'type' property
            name: "new_task", // Correct property name
            params: {
                mode: "code",
                message: "Mix: @file0.txt, \\@file1.txt, \\\\@file2.txt, \\\\\\\\@file3.txt",
                todos: "[ ] Test todo",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        expect(mockStartSubtask).toHaveBeenCalledWith("Mix: @file0.txt, \\@file1.txt, \\@file2.txt, \\\\\\@file3.txt", // Unit Test Expectation: @->@, \@->\@, \\@->\@, \\\\@->\\\\@
        expect.any(Array), "code");
    });
    it("should handle missing todos parameter gracefully (backward compatibility)", async () => {
        const block = {
            type: "tool_use",
            name: "new_task",
            params: {
                mode: "code",
                message: "Test message",
                // todos missing - should work for backward compatibility
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        // Should NOT error when todos is missing
        expect(mockSayAndCreateMissingParamError).not.toHaveBeenCalledWith("new_task", "todos");
        expect(mockCline.consecutiveMistakeCount).toBe(0);
        expect(mockCline.recordToolError).not.toHaveBeenCalledWith("new_task");
        // Should create task with empty todos array
        expect(mockStartSubtask).toHaveBeenCalledWith("Test message", [], "code");
        // Should complete successfully
        expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task"));
    });
    it("should work with todos parameter when provided", async () => {
        const block = {
            type: "tool_use",
            name: "new_task",
            params: {
                mode: "code",
                message: "Test message with todos",
                todos: "[ ] First task\n[ ] Second task",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        // Should parse and include todos when provided
        expect(mockStartSubtask).toHaveBeenCalledWith("Test message with todos", expect.arrayContaining([
            expect.objectContaining({ content: "First task" }),
            expect.objectContaining({ content: "Second task" }),
        ]), "code");
        expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task"));
    });
    it("should error when mode parameter is missing", async () => {
        const block = {
            type: "tool_use",
            name: "new_task",
            params: {
                // mode missing
                message: "Test message",
                todos: "[ ] Test todo",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        expect(mockSayAndCreateMissingParamError).toHaveBeenCalledWith("new_task", "mode");
        expect(mockCline.consecutiveMistakeCount).toBe(1);
        expect(mockCline.recordToolError).toHaveBeenCalledWith("new_task");
    });
    it("should error when message parameter is missing", async () => {
        const block = {
            type: "tool_use",
            name: "new_task",
            params: {
                mode: "code",
                // message missing
                todos: "[ ] Test todo",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        expect(mockSayAndCreateMissingParamError).toHaveBeenCalledWith("new_task", "message");
        expect(mockCline.consecutiveMistakeCount).toBe(1);
        expect(mockCline.recordToolError).toHaveBeenCalledWith("new_task");
    });
    it("should parse todos with different statuses correctly", async () => {
        const block = {
            type: "tool_use",
            name: "new_task",
            params: {
                mode: "code",
                message: "Test message",
                todos: "[ ] Pending task\n[x] Completed task\n[-] In progress task",
            },
            partial: false,
        };
        await newTaskTool.handle(mockCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "",
        });
        expect(mockStartSubtask).toHaveBeenCalledWith("Test message", expect.arrayContaining([
            expect.objectContaining({ content: "Pending task", status: "pending" }),
            expect.objectContaining({ content: "Completed task", status: "completed" }),
            expect.objectContaining({ content: "In progress task", status: "in_progress" }),
        ]), "code");
    });
    describe("VSCode setting: newTaskRequireTodos", () => {
        it("should NOT require todos when VSCode setting is disabled (default)", async () => {
            // Ensure VSCode setting is disabled
            const mockGet = vi.fn().mockReturnValue(false);
            vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                get: mockGet,
            });
            const block = {
                type: "tool_use",
                name: "new_task",
                params: {
                    mode: "code",
                    message: "Test message",
                    // todos missing - should work when setting is disabled
                },
                partial: false,
            };
            await newTaskTool.handle(mockCline, withNativeArgs(block), {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
            });
            // Should NOT error when todos is missing and setting is disabled
            expect(mockSayAndCreateMissingParamError).not.toHaveBeenCalledWith("new_task", "todos");
            expect(mockCline.consecutiveMistakeCount).toBe(0);
            expect(mockCline.recordToolError).not.toHaveBeenCalledWith("new_task");
            // Should create task with empty todos array
            expect(mockStartSubtask).toHaveBeenCalledWith("Test message", [], "code");
            // Should complete successfully
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task"));
        });
        it("should REQUIRE todos when VSCode setting is enabled", async () => {
            // Enable VSCode setting
            const mockGet = vi.fn().mockReturnValue(true);
            vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                get: mockGet,
            });
            const block = {
                type: "tool_use",
                name: "new_task",
                params: {
                    mode: "code",
                    message: "Test message",
                    // todos missing - should error when setting is enabled
                },
                partial: false,
            };
            await newTaskTool.handle(mockCline, withNativeArgs(block), {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
            });
            // Should error when todos is missing and setting is enabled
            expect(mockSayAndCreateMissingParamError).toHaveBeenCalledWith("new_task", "todos");
            expect(mockCline.consecutiveMistakeCount).toBe(1);
            expect(mockCline.recordToolError).toHaveBeenCalledWith("new_task");
            // Should NOT create task
            expect(mockStartSubtask).not.toHaveBeenCalled();
            expect(mockPushToolResult).not.toHaveBeenCalledWith(expect.stringContaining("Successfully created new task"));
        });
        it("should work with todos when VSCode setting is enabled", async () => {
            // Enable VSCode setting
            const mockGet = vi.fn().mockReturnValue(true);
            vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                get: mockGet,
            });
            const block = {
                type: "tool_use",
                name: "new_task",
                params: {
                    mode: "code",
                    message: "Test message",
                    todos: "[ ] First task\n[ ] Second task",
                },
                partial: false,
            };
            await newTaskTool.handle(mockCline, withNativeArgs(block), {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
            });
            // Should NOT error when todos is provided and setting is enabled
            expect(mockSayAndCreateMissingParamError).not.toHaveBeenCalledWith("new_task", "todos");
            expect(mockCline.consecutiveMistakeCount).toBe(0);
            // Should create task with parsed todos
            expect(mockStartSubtask).toHaveBeenCalledWith("Test message", expect.arrayContaining([
                expect.objectContaining({ content: "First task" }),
                expect.objectContaining({ content: "Second task" }),
            ]), "code");
            // Should complete successfully
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task"));
        });
        it("should work with empty todos string when VSCode setting is enabled", async () => {
            // Enable VSCode setting
            const mockGet = vi.fn().mockReturnValue(true);
            vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                get: mockGet,
            });
            const block = {
                type: "tool_use",
                name: "new_task",
                params: {
                    mode: "code",
                    message: "Test message",
                    todos: "", // Empty string should be accepted
                },
                partial: false,
            };
            await newTaskTool.handle(mockCline, withNativeArgs(block), {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
            });
            // Should NOT error when todos is empty string and setting is enabled
            expect(mockSayAndCreateMissingParamError).not.toHaveBeenCalledWith("new_task", "todos");
            expect(mockCline.consecutiveMistakeCount).toBe(0);
            // Should create task with empty todos array
            expect(mockStartSubtask).toHaveBeenCalledWith("Test message", [], "code");
            // Should complete successfully
            expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task"));
        });
        it("should check VSCode setting with Package.name configuration key", async () => {
            const mockGet = vi.fn().mockReturnValue(false);
            const mockGetConfiguration = vi.fn().mockReturnValue({
                get: mockGet,
            });
            vi.mocked(vscode.workspace.getConfiguration).mockImplementation(mockGetConfiguration);
            const block = {
                type: "tool_use",
                name: "new_task",
                params: {
                    mode: "code",
                    message: "Test message",
                },
                partial: false,
            };
            await newTaskTool.handle(mockCline, withNativeArgs(block), {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
            });
            // Verify that VSCode configuration was accessed with Package.name
            expect(mockGetConfiguration).toHaveBeenCalledWith("zoo-code");
            expect(mockGet).toHaveBeenCalledWith("newTaskRequireTodos", false);
        });
    });
    // Add more tests for error handling (invalid mode, approval denied) if needed
});
describe("newTaskTool delegation flow", () => {
    it("delegates to provider and does not call legacy startSubtask", async () => {
        // Arrange: stub provider delegation
        const providerSpy = {
            getState: vi.fn().mockResolvedValue({
                mode: "ask",
                experiments: {},
            }),
            setPendingTaskAction: vi.fn().mockResolvedValue(undefined),
            delegateParentAndOpenChild: vi.fn().mockResolvedValue({ taskId: "child-1" }),
            handleModeSwitch: vi.fn(),
        };
        // Use a fresh local cline instance to avoid cross-test interference
        const localStartSubtask = vi.fn();
        const localEmit = vi.fn();
        const localCline = {
            ask: vi.fn(),
            sayAndCreateMissingParamError: mockSayAndCreateMissingParamError,
            emit: localEmit,
            recordToolError: mockRecordToolError,
            consecutiveMistakeCount: 0,
            pausedModeSlug: "ask",
            taskId: "mock-parent-task-id",
            setPendingTaskAction: vi.fn(),
            enableCheckpoints: false,
            checkpointSave: mockCheckpointSave,
            startSubtask: localStartSubtask,
            providerRef: {
                deref: vi.fn(() => providerSpy),
            },
        };
        const block = {
            type: "tool_use",
            name: "new_task",
            params: {
                mode: "code",
                message: "Do something",
                // no todos -> should default to []
            },
            partial: false,
        };
        // Act
        await newTaskTool.handle(localCline, withNativeArgs(block), {
            askApproval: mockAskApproval,
            handleError: mockHandleError,
            pushToolResult: mockPushToolResult,
            toolCallId: "call-new-task",
        });
        expect(providerSpy.setPendingTaskAction).toHaveBeenCalledWith("mock-parent-task-id", {
            kind: "create_subtask",
            actionId: "call-new-task",
            approvalText: expect.stringContaining('"tool":"newTask"'),
            mode: "code",
            message: "Do something",
            todos: [],
        });
        // Assert: provider method called with correct params
        expect(providerSpy.delegateParentAndOpenChild).toHaveBeenCalledWith({
            parentTaskId: "mock-parent-task-id",
            message: "Do something",
            initialTodos: [],
            mode: "code",
            pendingActionId: "call-new-task",
        });
        // Assert: legacy path not used
        expect(localStartSubtask).not.toHaveBeenCalled();
        // Assert: no pause/unpause events emitted in delegation path
        const pauseEvents = localEmit.mock.calls.filter((c) => c[0] === "taskPaused" || c[0] === "taskUnpaused");
        expect(pauseEvents.length).toBe(0);
        // Assert: tool result reflects delegation
        expect(mockPushToolResult).toHaveBeenCalledWith(expect.stringContaining("Delegated to child task child-1"));
    });
    describe("modeSlug contract (issue 2906)", () => {
        // One cast for the double: it provides ask, providerRef, pushToolResult
        // collaborators, recordToolError, and consecutiveMistakeCount.
        const taskDouble = mockCline;
        it("emits the target mode slug in the execute approval message", async () => {
            const block = {
                type: "tool_use",
                name: "new_task",
                params: { mode: "code", message: "Child task" },
                partial: false,
            };
            await newTaskTool.handle(taskDouble, withNativeArgs(block), {
                askApproval: mockAskApproval,
                handleError: mockHandleError,
                pushToolResult: mockPushToolResult,
                toolCallId: "",
            });
            // The approval check reads the slug from this message. The display
            // mode name rides beside it and stays what the webview renders.
            expect(mockAskApproval).toHaveBeenCalled();
            const text = mockAskApproval.mock.calls[0][1];
            expect(JSON.parse(text).modeSlug).toBe("code");
        });
        it("emits the streamed slug in the partial message, empty when none", async () => {
            // handlePartial awaits task.ask(...).catch, so the mock must resolve.
            mockCline.ask.mockResolvedValue(undefined);
            for (const mode of ["code", undefined]) {
                mockCline.ask.mockClear();
                const block = {
                    type: "tool_use",
                    name: "new_task",
                    params: { mode, message: "Child task" },
                    partial: true,
                };
                await newTaskTool.handlePartial(taskDouble, block);
                const [type, text, partial] = mockCline.ask.mock.calls[0];
                expect(type).toBe("tool");
                expect(JSON.parse(text).modeSlug).toBe(mode ?? "");
                expect(partial).toBe(true);
            }
        });
    });
});
//# sourceMappingURL=newTaskTool.spec.js.map