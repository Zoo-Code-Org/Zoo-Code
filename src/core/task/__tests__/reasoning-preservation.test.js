import { describe, it, expect, vi, beforeEach } from "vitest";
// All vi.mock() calls are hoisted to the top of the file by Vitest
// and are applied before any imports are resolved
// Mock vscode module before importing Task
vi.mock("vscode", () => ({
    workspace: {
        createFileSystemWatcher: vi.fn(() => ({
            onDidCreate: vi.fn(),
            onDidChange: vi.fn(),
            onDidDelete: vi.fn(),
            dispose: vi.fn(),
        })),
        getConfiguration: vi.fn(() => ({
            get: vi.fn(() => true),
        })),
        openTextDocument: vi.fn(),
        applyEdit: vi.fn(),
    },
    RelativePattern: vi.fn((base, pattern) => ({ base, pattern })),
    window: {
        createOutputChannel: vi.fn(() => ({
            appendLine: vi.fn(),
            dispose: vi.fn(),
        })),
        createTextEditorDecorationType: vi.fn(() => ({
            dispose: vi.fn(),
        })),
        showTextDocument: vi.fn(),
        activeTextEditor: undefined,
    },
    Uri: {
        file: vi.fn((path) => ({ fsPath: path })),
        parse: vi.fn((str) => ({ toString: () => str })),
    },
    Range: vi.fn(),
    Position: vi.fn(),
    WorkspaceEdit: vi.fn(function () {
        return {
            replace: vi.fn(),
            insert: vi.fn(),
            delete: vi.fn(),
        };
    }),
    ViewColumn: {
        One: 1,
        Two: 2,
        Three: 3,
    },
}));
// Mock other dependencies
vi.mock("../../services/mcp/McpServerManager", () => ({
    McpServerManager: {
        getInstance: vi.fn().mockResolvedValue(null),
    },
}));
vi.mock("../../integrations/terminal/TerminalRegistry", () => ({
    TerminalRegistry: {
        releaseTerminalsForTask: vi.fn(),
    },
}));
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureTaskCreated: vi.fn(),
            captureTaskRestarted: vi.fn(),
            captureConversationMessage: vi.fn(),
            captureLlmCompletion: vi.fn(),
            captureConsecutiveMistakeError: vi.fn(),
        },
    },
}));
vi.mock("@roo-code/cloud", () => ({
    CloudService: {
        isEnabled: () => false,
    },
}));
// Mock delay to prevent actual delays
vi.mock("delay", () => ({
    __esModule: true,
    default: vi.fn().mockResolvedValue(undefined),
}));
// Mock p-wait-for to prevent hanging on async conditions
vi.mock("p-wait-for", () => ({
    default: vi.fn().mockResolvedValue(undefined),
}));
// Mock execa
vi.mock("execa", () => ({
    execa: vi.fn(),
}));
// Mock fs/promises
vi.mock("fs/promises", () => ({
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue("[]"),
    unlink: vi.fn().mockResolvedValue(undefined),
    rmdir: vi.fn().mockResolvedValue(undefined),
}));
// Mock mentions
vi.mock("../../mentions", () => ({
    parseMentions: vi.fn().mockImplementation((text) => Promise.resolve({ text, mode: undefined, contentBlocks: [] })),
    openMention: vi.fn(),
    getLatestTerminalOutput: vi.fn(),
}));
// Mock extract-text
vi.mock("../../../integrations/misc/extract-text", () => ({
    extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}));
// Mock getEnvironmentDetails
vi.mock("../../environment/getEnvironmentDetails", () => ({
    getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}));
// Mock RooIgnoreController
vi.mock("../../ignore/RooIgnoreController");
// Mock condense
vi.mock("../../condense", () => ({
    summarizeConversation: vi.fn().mockResolvedValue({
        messages: [],
        summary: "summary",
        cost: 0,
        newContextTokens: 1,
    }),
}));
// Mock storage utilities
vi.mock("../../../utils/storage", () => ({
    getTaskDirectoryPath: vi
        .fn()
        .mockImplementation((globalStoragePath, taskId) => Promise.resolve(`${globalStoragePath}/tasks/${taskId}`)),
    getSettingsDirectoryPath: vi
        .fn()
        .mockImplementation((globalStoragePath) => Promise.resolve(`${globalStoragePath}/settings`)),
}));
// Mock fs utilities
vi.mock("../../../utils/fs", () => ({
    fileExistsAtPath: vi.fn().mockReturnValue(false),
}));
// Import Task AFTER all vi.mock() calls - Vitest hoists mocks so this works
import { Task } from "../Task";
import { LiteLLMHandler } from "../../../api/providers/lite-llm";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
describe("Task reasoning preservation", () => {
    let mockProvider;
    let mockApiConfiguration;
    beforeEach(() => {
        // Mock provider with necessary methods
        mockProvider = {
            postStateToWebview: vi.fn().mockResolvedValue(undefined),
            postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
            getState: vi.fn().mockResolvedValue({
                mode: "code",
                experiments: {},
            }),
            context: {
                globalStorageUri: { fsPath: "/test/storage" },
                extensionPath: "/test/extension",
            },
            log: vi.fn(),
            updateTaskHistory: vi.fn().mockResolvedValue(undefined),
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
        };
        mockApiConfiguration = {
            apiProvider: providerIdentifiers.anthropic,
            apiKey: "test-key",
        };
    });
    it("should append reasoning to assistant message when preserveReasoning is true", async () => {
        // Create a task instance
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        // Mock the API to return a model with preserveReasoning enabled
        const mockModelInfo = {
            contextWindow: 16000,
            supportsPromptCache: true,
            preserveReasoning: true,
        };
        task.api = {
            getModel: vi.fn().mockReturnValue({
                id: "test-model",
                info: mockModelInfo,
            }),
        };
        // Mock the API conversation history
        task.apiConversationHistory = [];
        // Simulate adding an assistant message with reasoning
        const assistantMessage = "Here is my response to your question.";
        const reasoningMessage = "Let me think about this step by step. First, I need to...";
        // Spy on addToApiConversationHistory
        const addToApiHistorySpy = vi.spyOn(task, "addToApiConversationHistory");
        // Simulate what happens in the streaming loop when preserveReasoning is true
        let finalAssistantMessage = assistantMessage;
        if (reasoningMessage && task.api.getModel().info.preserveReasoning) {
            finalAssistantMessage = `<think>${reasoningMessage}</think>\n${assistantMessage}`;
        }
        await task.addToApiConversationHistory({
            role: "assistant",
            content: [{ type: "text", text: finalAssistantMessage }],
        });
        // Verify that reasoning was prepended in <think> tags to the assistant message
        expect(addToApiHistorySpy).toHaveBeenCalledWith({
            role: "assistant",
            content: [
                {
                    type: "text",
                    text: "<think>Let me think about this step by step. First, I need to...</think>\nHere is my response to your question.",
                },
            ],
        });
        // Verify the API conversation history contains the message with reasoning
        expect(task.apiConversationHistory).toHaveLength(1);
        expect(task.apiConversationHistory[0].content[0].text).toContain("<think>");
        expect(task.apiConversationHistory[0].content[0].text).toContain("</think>");
        expect(task.apiConversationHistory[0].content[0].text).toContain("Here is my response to your question.");
        expect(task.apiConversationHistory[0].content[0].text).toContain("Let me think about this step by step. First, I need to...");
    });
    it("should NOT append reasoning to assistant message when preserveReasoning is false", async () => {
        // Create a task instance
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        // Mock the API to return a model with preserveReasoning disabled (or undefined)
        const mockModelInfo = {
            contextWindow: 16000,
            supportsPromptCache: true,
            preserveReasoning: false,
        };
        task.api = {
            getModel: vi.fn().mockReturnValue({
                id: "test-model",
                info: mockModelInfo,
            }),
        };
        // Mock the API conversation history
        task.apiConversationHistory = [];
        // Simulate adding an assistant message with reasoning
        const assistantMessage = "Here is my response to your question.";
        const reasoningMessage = "Let me think about this step by step. First, I need to...";
        // Spy on addToApiConversationHistory
        const addToApiHistorySpy = vi.spyOn(task, "addToApiConversationHistory");
        // Simulate what happens in the streaming loop when preserveReasoning is false
        let finalAssistantMessage = assistantMessage;
        if (reasoningMessage && task.api.getModel().info.preserveReasoning) {
            finalAssistantMessage = `<think>${reasoningMessage}</think>\n${assistantMessage}`;
        }
        await task.addToApiConversationHistory({
            role: "assistant",
            content: [{ type: "text", text: finalAssistantMessage }],
        });
        // Verify that reasoning was NOT appended to the assistant message
        expect(addToApiHistorySpy).toHaveBeenCalledWith({
            role: "assistant",
            content: [{ type: "text", text: "Here is my response to your question." }],
        });
        // Verify the API conversation history does NOT contain reasoning
        expect(task.apiConversationHistory).toHaveLength(1);
        expect(task.apiConversationHistory[0].content[0].text).toBe("Here is my response to your question.");
        expect(task.apiConversationHistory[0].content[0].text).not.toContain("<think>");
    });
    it("should handle empty reasoning message gracefully when preserveReasoning is true", async () => {
        // Create a task instance
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        // Mock the API to return a model with preserveReasoning enabled
        const mockModelInfo = {
            contextWindow: 16000,
            supportsPromptCache: true,
            preserveReasoning: true,
        };
        task.api = {
            getModel: vi.fn().mockReturnValue({
                id: "test-model",
                info: mockModelInfo,
            }),
        };
        // Mock the API conversation history
        task.apiConversationHistory = [];
        const assistantMessage = "Here is my response.";
        const reasoningMessage = ""; // Empty reasoning
        // Spy on addToApiConversationHistory
        const addToApiHistorySpy = vi.spyOn(task, "addToApiConversationHistory");
        // Simulate what happens in the streaming loop
        let finalAssistantMessage = assistantMessage;
        if (reasoningMessage && task.api.getModel().info.preserveReasoning) {
            finalAssistantMessage = `<think>${reasoningMessage}</think>\n${assistantMessage}`;
        }
        await task.addToApiConversationHistory({
            role: "assistant",
            content: [{ type: "text", text: finalAssistantMessage }],
        });
        // Verify that no reasoning tags were added when reasoning is empty
        expect(addToApiHistorySpy).toHaveBeenCalledWith({
            role: "assistant",
            content: [{ type: "text", text: "Here is my response." }],
        });
        // Verify the message doesn't contain reasoning tags
        expect(task.apiConversationHistory[0].content[0].text).toBe("Here is my response.");
        expect(task.apiConversationHistory[0].content[0].text).not.toContain("<think>");
    });
    it("should handle undefined preserveReasoning (defaults to false)", async () => {
        // Create a task instance
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        // Mock the API to return a model without preserveReasoning field (undefined)
        const mockModelInfo = {
            contextWindow: 16000,
            supportsPromptCache: true,
            // preserveReasoning is undefined
        };
        task.api = {
            getModel: vi.fn().mockReturnValue({
                id: "test-model",
                info: mockModelInfo,
            }),
        };
        // Mock the API conversation history
        task.apiConversationHistory = [];
        const assistantMessage = "Here is my response.";
        const reasoningMessage = "Some reasoning here.";
        // Simulate what happens in the streaming loop
        let finalAssistantMessage = assistantMessage;
        if (reasoningMessage && task.api.getModel().info.preserveReasoning) {
            finalAssistantMessage = `<think>${reasoningMessage}</think>\n${assistantMessage}`;
        }
        await task.addToApiConversationHistory({
            role: "assistant",
            content: [{ type: "text", text: finalAssistantMessage }],
        });
        // Verify reasoning was NOT prepended (undefined defaults to false)
        expect(task.apiConversationHistory[0].content[0].text).toBe("Here is my response.");
        expect(task.apiConversationHistory[0].content[0].text).not.toContain("<think>");
    });
    it("should embed encrypted reasoning as first assistant content block", async () => {
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        task.saveApiConversationHistory = vi.fn().mockResolvedValue(undefined);
        // Mock API handler to provide encrypted reasoning data and response id
        task.api = {
            getEncryptedContent: vi.fn().mockReturnValue({
                encrypted_content: "encrypted_payload",
                id: "rs_test",
            }),
            getResponseId: vi.fn().mockReturnValue("resp_test"),
        };
        await task.addToApiConversationHistory({
            role: "assistant",
            content: [{ type: "text", text: "Here is my response." }],
        });
        expect(task.apiConversationHistory).toHaveLength(1);
        const stored = task.apiConversationHistory[0];
        expect(stored.role).toBe("assistant");
        expect(Array.isArray(stored.content)).toBe(true);
        expect(stored.id).toBe("resp_test");
        const [reasoningBlock, textBlock] = stored.content;
        expect(reasoningBlock).toMatchObject({
            type: "reasoning",
            encrypted_content: "encrypted_payload",
            id: "rs_test",
        });
        expect(textBlock).toMatchObject({
            type: "text",
            text: "Here is my response.",
        });
    });
    it("should store plain text reasoning from streaming for all providers", async () => {
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        task.saveApiConversationHistory = vi.fn().mockResolvedValue(undefined);
        // Mock API handler without getEncryptedContent (like Anthropic, Gemini, etc.)
        task.api = {
            getModel: vi.fn().mockReturnValue({
                id: "test-model",
                info: {
                    contextWindow: 16000,
                    supportsPromptCache: true,
                },
            }),
        };
        // Simulate the new path: passing reasoning as a parameter
        const reasoningText = "Let me analyze this carefully. First, I'll consider the requirements...";
        const assistantText = "Here is my response.";
        await task.addToApiConversationHistory({
            role: "assistant",
            content: [{ type: "text", text: assistantText }],
        }, reasoningText);
        expect(task.apiConversationHistory).toHaveLength(1);
        const stored = task.apiConversationHistory[0];
        expect(stored.role).toBe("assistant");
        expect(Array.isArray(stored.content)).toBe(true);
        const [reasoningBlock, textBlock] = stored.content;
        // Verify reasoning is stored with plain text, not encrypted
        expect(reasoningBlock).toMatchObject({
            type: "reasoning",
            text: reasoningText,
            summary: [],
        });
        // Verify there's no encrypted_content field (that's only for OpenAI Native)
        expect(reasoningBlock.encrypted_content).toBeUndefined();
        expect(textBlock).toMatchObject({
            type: "text",
            text: assistantText,
        });
    });
    it.each([
        { setting: "on", detected: false, preserve: true },
        { setting: "off", detected: true, preserve: false },
        { setting: "auto", detected: true, preserve: true },
        { setting: "auto", detected: false, preserve: false },
    ])("filters history with the LiteLLM $setting request snapshot ($detected)", async (testCase) => {
        const { setting, detected, preserve } = testCase;
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        const handler = new LiteLLMHandler({ litellmModelId: "alias", litellmPreserveReasoning: setting });
        handler["models"] = {
            alias: { contextWindow: 123456, supportsPromptCache: false, preserveReasoning: detected },
        };
        const snapshot = handler.getModel().info;
        await task["addToApiConversationHistory"]({ role: "assistant", content: [{ type: "text", text: "Answer" }] }, "Earlier reasoning");
        const history = task["buildCleanConversationHistory"](task.apiConversationHistory, snapshot);
        expect(history[0]).toMatchObject({
            role: "assistant",
            content: preserve
                ? [
                    { type: "reasoning", text: "Earlier reasoning", summary: [] },
                    { type: "text", text: "Answer" },
                ]
                : "Answer",
        });
        // Filtering outbound history does not remove stored/UI reasoning.
        expect(task.apiConversationHistory[0].content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "reasoning", text: "Earlier reasoning" })]));
    });
    it("should keep plain text reasoning in buildCleanConversationHistory when preserveReasoning is true", async () => {
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        const requestModelInfo = {
            contextWindow: 16000,
            supportsPromptCache: true,
            preserveReasoning: true,
        };
        await task["addToApiConversationHistory"]({
            role: "assistant",
            content: [{ type: "text", text: "Reading the file." }],
        }, "I should read the file first.");
        const history = task["buildCleanConversationHistory"](task.apiConversationHistory, requestModelInfo);
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({
            role: "assistant",
            content: [
                { type: "reasoning", text: "I should read the file first.", summary: [] },
                { type: "text", text: "Reading the file." },
            ],
        });
    });
    it("should strip plain text reasoning in buildCleanConversationHistory when preserveReasoning is not set", async () => {
        const task = new Task({
            provider: mockProvider,
            apiConfiguration: mockApiConfiguration,
            task: "Test task",
            startTask: false,
        });
        // preserveReasoning is undefined on this model info
        const requestModelInfo = {
            contextWindow: 16000,
            supportsPromptCache: true,
        };
        await task["addToApiConversationHistory"]({
            role: "assistant",
            content: [{ type: "text", text: "Reading the file." }],
        }, "I should read the file first.");
        const history = task["buildCleanConversationHistory"](task.apiConversationHistory, requestModelInfo);
        expect(history).toHaveLength(1);
        expect(history[0]).toMatchObject({
            role: "assistant",
            content: "Reading the file.",
        });
        expect(JSON.stringify(history)).not.toContain("reasoning");
    });
});
//# sourceMappingURL=reasoning-preservation.test.js.map