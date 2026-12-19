// npx vitest src/core/assistant-message/__tests__/presentAssistantMessage-images.spec.ts
import { DispatchState } from "../../task/dispatchState";
import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import { presentAssistantMessage } from "../presentAssistantMessage";
import { validateToolUse } from "../../tools/validateToolUse";
// Mock dependencies
vi.mock("../../task/Task");
vi.mock("../../tools/validateToolUse", () => ({
    validateToolUse: vi.fn(),
    isValidToolName: vi.fn((toolName) => ["read_file", "write_to_file", "ask_followup_question", "attempt_completion", "use_mcp_tool"].includes(toolName)),
}));
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureToolUsage: vi.fn(),
            captureConsecutiveMistakeError: vi.fn(),
        },
    },
}));
// The snapshot the presenter consumes; the getState double below deliberately
// disagrees with it so any surviving live-read re-entry is caught by assertions.
const baseSnapshot = {
    disabledTools: [],
    customModes: [],
};
let realPushToolResultToUserContent;
beforeAll(async () => {
    const actual = await vi.importActual("../../task/Task");
    realPushToolResultToUserContent = actual.Task.prototype.pushToolResultToUserContent;
});
describe("presentAssistantMessage - Image Handling in Native Tool Calling", () => {
    let mockTask;
    beforeEach(() => {
        // Create a mock Task with minimal properties needed for testing
        mockTask = {
            taskId: "test-task-id",
            instanceId: "test-instance",
            abort: false,
            dispatchState: DispatchState.IDLE,
            pendingWork: null,
            currentStreamingContentIndex: 0,
            assistantMessageContent: [],
            userMessageContent: [],
            userInputContent: vi.fn(async (text) => [
                { type: "text", text: `<user_message>\n${text}\n</user_message>` },
            ]),
            didCompleteReadingStream: false,
            didRejectTool: false,
            didAlreadyUseTool: false,
            activeToolContexts: new Map(),
            consecutiveMistakeCount: 0,
            getTaskMode: vi.fn().mockResolvedValue("code"),
            api: {
                getModel: () => ({ id: "test-model", info: {} }),
            },
            recordToolUsage: vi.fn(),
            toolRepetitionDetector: {
                check: vi.fn().mockReturnValue({ action: "allow" }),
            },
            providerRef: {
                deref: () => ({
                    getState: vi.fn().mockResolvedValue({
                        mode: "code",
                        // Poisoned: disagrees with baseSnapshot, so a live
                        // read here changes validation behavior and fails tests.
                        customModes: [{ slug: "poison", name: "Poison", roleDefinition: "", groups: [] }],
                        disabledTools: ["ask_followup_question"],
                        experiments: { imageGeneration: true },
                    }),
                }),
            },
            say: vi.fn().mockResolvedValue(undefined),
            ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
        };
        // Bind the REAL Task.prototype method to this structural double: it only
        // reads and rewrites `userMessageContent`, which the double provides.
        mockTask.pushToolResultToUserContent = vi.fn((toolResult) => realPushToolResultToUserContent.call(mockTask, toolResult));
    });
    it("should preserve images in tool_result for native tool calling", async () => {
        // Set up a tool_use block with an ID (indicates native tool calling)
        const toolCallId = "tool_call_123";
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: toolCallId, // ID indicates native tool calling
                name: "ask_followup_question",
                params: { question: "What do you see?" },
                nativeArgs: { question: "What do you see?", follow_up: [] },
            },
        ];
        // Create a mock askApproval that includes images in the response
        mockTask.ask = vi.fn().mockResolvedValue({
            response: "yesButtonClicked",
            text: "I see a cat",
            images: ["data:image/png;base64,base64ImageData"],
        });
        // Execute presentAssistantMessage
        await presentAssistantMessage(mockTask, baseSnapshot);
        // Frozen-snapshot proof: a live read of the poisoned getState double
        // would have produced { ask_followup_question: false } requirements
        // and a non-empty customModes list here.
        const validateCalls = vi.mocked(validateToolUse).mock.calls;
        expect(validateCalls[0][2]).toEqual([]);
        expect(validateCalls[0][3]).toEqual({});
        // Verify that userMessageContent was populated
        expect(mockTask.userMessageContent.length).toBeGreaterThan(0);
        // Find the tool_result block
        const toolResult = mockTask.userMessageContent.find((item) => item.type === "tool_result" && item.tool_use_id === toolCallId);
        expect(toolResult).toBeDefined();
        expect(toolResult.tool_use_id).toBe(toolCallId);
        // For native tool calling, tool_result content should be a string (text only)
        expect(typeof toolResult.content).toBe("string");
        expect(toolResult.content).toContain("I see a cat");
        // Images should be added as separate blocks AFTER the tool_result
        const imageBlocks = mockTask.userMessageContent.filter((item) => item.type === "image");
        expect(imageBlocks.length).toBeGreaterThan(0);
        expect(imageBlocks[0].source.data).toBe("base64ImageData");
    });
    it("should convert to string when no images are present (native tool calling)", async () => {
        // Set up a tool_use block with an ID (indicates native protocol)
        const toolCallId = "tool_call_456";
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: toolCallId,
                name: "ask_followup_question",
                params: { question: "What is your name?" },
                nativeArgs: { question: "What is your name?", follow_up: [] },
            },
        ];
        // Response with text but NO images
        mockTask.ask = vi.fn().mockResolvedValue({
            response: "yesButtonClicked",
            text: "My name is Alice",
            images: undefined,
        });
        await presentAssistantMessage(mockTask, baseSnapshot);
        const toolResult = mockTask.userMessageContent.find((item) => item.type === "tool_result" && item.tool_use_id === toolCallId);
        expect(toolResult).toBeDefined();
        // When no images, content should be a string
        expect(typeof toolResult.content).toBe("string");
    });
    it("should fail fast when tool_use is missing id (legacy/XML-style tool call)", async () => {
        // tool_use without an id is treated as legacy/XML-style tool call and must be rejected.
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                name: "ask_followup_question",
                params: { question: "What do you see?" },
            },
        ];
        mockTask.ask = vi.fn().mockResolvedValue({
            response: "yesButtonClicked",
            text: "I see a dog",
            images: ["data:image/png;base64,dogImageData"],
        });
        await presentAssistantMessage(mockTask, baseSnapshot);
        const textBlocks = mockTask.userMessageContent.filter((item) => item.type === "text");
        expect(textBlocks.length).toBeGreaterThan(0);
        expect(textBlocks.some((b) => String(b.text).includes("XML tool calls are no longer supported"))).toBe(true);
        // Should not proceed to execute tool or add images as tool output.
        expect(mockTask.userMessageContent.some((item) => item.type === "image")).toBe(false);
    });
    it("should handle empty tool result gracefully", async () => {
        const toolCallId = "tool_call_789";
        mockTask.assistantMessageContent = [
            {
                type: "tool_use",
                id: toolCallId,
                name: "attempt_completion",
                params: { result: "Task completed" },
            },
        ];
        // Empty response
        mockTask.ask = vi.fn().mockResolvedValue({
            response: "yesButtonClicked",
            text: undefined,
            images: undefined,
        });
        await presentAssistantMessage(mockTask, baseSnapshot);
        const toolResult = mockTask.userMessageContent.find((item) => item.type === "tool_result" && item.tool_use_id === toolCallId);
        expect(toolResult).toBeDefined();
        // Should have fallback text
        expect(toolResult.content).toBeTruthy();
    });
    describe("Multiple tool calls handling", () => {
        it("should send tool_result with is_error for skipped tools in native tool calling when didRejectTool is true", async () => {
            // Simulate multiple tool calls with native protocol (all have IDs)
            const toolCallId1 = "tool_call_001";
            const toolCallId2 = "tool_call_002";
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: toolCallId1,
                    name: "read_file",
                    params: { path: "test.txt" },
                },
                {
                    type: "tool_use",
                    id: toolCallId2,
                    name: "write_to_file",
                    params: { path: "output.txt", content: "test" },
                },
            ];
            // First tool is rejected
            mockTask.didRejectTool = true;
            // Process the second tool (should be skipped)
            mockTask.currentStreamingContentIndex = 1;
            await presentAssistantMessage(mockTask, baseSnapshot);
            // Find the tool_result for the second tool
            const toolResult = mockTask.userMessageContent.find((item) => item.type === "tool_result" && item.tool_use_id === toolCallId2);
            // Verify that a tool_result block was created (not a text block)
            expect(toolResult).toBeDefined();
            expect(toolResult.tool_use_id).toBe(toolCallId2);
            expect(toolResult.is_error).toBe(true);
            expect(toolResult.content).toContain("due to user rejecting a previous tool");
            // Ensure no text blocks were added for this rejection
            const textBlocks = mockTask.userMessageContent.filter((item) => item.type === "text" && item.text.includes("due to user rejecting"));
            expect(textBlocks.length).toBe(0);
        });
        it("should reject subsequent tool calls when a legacy/XML-style tool call is encountered", async () => {
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    name: "read_file",
                    params: { path: "test.txt" },
                },
                {
                    type: "tool_use",
                    name: "write_to_file",
                    params: { path: "output.txt", content: "test" },
                },
            ];
            // First tool is rejected
            mockTask.didRejectTool = true;
            // Process the second tool (should be skipped)
            mockTask.currentStreamingContentIndex = 1;
            await presentAssistantMessage(mockTask, baseSnapshot);
            const textBlocks = mockTask.userMessageContent.filter((item) => item.type === "text");
            expect(textBlocks.some((b) => String(b.text).includes("XML tool calls are no longer supported"))).toBe(true);
            // Ensure no tool_result blocks were added
            expect(mockTask.userMessageContent.some((item) => item.type === "tool_result")).toBe(false);
        });
        it("should handle partial tool blocks when didRejectTool is true in native tool calling", async () => {
            const toolCallId = "tool_call_005";
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: toolCallId,
                    name: "write_to_file",
                    params: { path: "output.txt", content: "test" },
                    partial: true, // Partial tool block
                },
            ];
            mockTask.didRejectTool = true;
            await presentAssistantMessage(mockTask, baseSnapshot);
            // Find the tool_result
            const toolResult = mockTask.userMessageContent.find((item) => item.type === "tool_result" && item.tool_use_id === toolCallId);
            // Verify tool_result was created for partial block
            expect(toolResult).toBeDefined();
            expect(toolResult.is_error).toBe(true);
            expect(toolResult.content).toContain("was interrupted and not executed");
        });
    });
    describe("tool_result contiguity (GitHub #1307)", () => {
        it("groups images after all tool_results when parallel tools return images", async () => {
            const toolCallId1 = "tool_call_img_1";
            const toolCallId2 = "tool_call_img_2";
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: toolCallId1,
                    name: "ask_followup_question",
                    params: { question: "Q1?", follow_up: [] },
                    nativeArgs: { question: "Q1?", follow_up: [] },
                },
                {
                    type: "tool_use",
                    id: toolCallId2,
                    name: "ask_followup_question",
                    params: { question: "Q2?", follow_up: [] },
                    nativeArgs: { question: "Q2?", follow_up: [] },
                },
            ];
            // The tool asks the followup question via task.ask("followup", ...);
            // distinct image data per question so ordering is observable.
            mockTask.ask = vi.fn().mockImplementation((type, message) => {
                if (type !== "followup") {
                    return Promise.resolve({ response: "yesButtonClicked", text: "approved", images: undefined });
                }
                const prefix = message.includes("Q1") ? "a" : "b";
                return Promise.resolve({
                    response: "yesButtonClicked",
                    text: `answer ${prefix}`,
                    images: [`data:image/png;base64,${prefix}-result`],
                });
            });
            await presentAssistantMessage(mockTask, baseSnapshot);
            // Images must come after all tool_result blocks (#1307). Feedback
            // text blocks join the tail in push order. No image may appear
            // before the second tool_result.
            expect(mockTask.userMessageContent.map((block) => block.type)).toEqual([
                "tool_result",
                "tool_result",
                "text",
                "image",
                "text",
                "image",
            ]);
            expect(mockTask.userMessageContent
                .filter((block) => block.type === "tool_result")
                .map((block) => block.tool_use_id)).toEqual([toolCallId1, toolCallId2]);
            expect(mockTask.userMessageContent
                .filter((block) => block.type === "image")
                .map((block) => block.source.data)).toEqual(["a-result", "b-result"]);
        });
        it("relocates an earlier tool's images after a later tool_result with no images", async () => {
            const toolCallId1 = "tool_call_img_3";
            const toolCallId2 = "tool_call_img_4";
            mockTask.assistantMessageContent = [
                {
                    type: "tool_use",
                    id: toolCallId1,
                    name: "ask_followup_question",
                    params: { question: "Q1?", follow_up: [] },
                    nativeArgs: { question: "Q1?", follow_up: [] },
                },
                {
                    type: "tool_use",
                    id: toolCallId2,
                    name: "ask_followup_question",
                    params: { question: "Q2?", follow_up: [] },
                    nativeArgs: { question: "Q2?", follow_up: [] },
                },
            ];
            mockTask.ask = vi.fn().mockImplementation((type, message) => {
                if (type === "followup" && message.includes("Q1")) {
                    return Promise.resolve({
                        response: "yesButtonClicked",
                        text: "answer a",
                        images: ["data:image/png;base64,a-result"],
                    });
                }
                return Promise.resolve({ response: "yesButtonClicked", text: "answer b", images: undefined });
            });
            await presentAssistantMessage(mockTask, baseSnapshot);
            // The image must come after the last tool_result (#1307), never
            // between tool_result blocks. Feedback text joins the tail.
            expect(mockTask.userMessageContent.map((block) => block.type)).toEqual([
                "tool_result",
                "tool_result",
                "text",
                "image",
                "text",
            ]);
            expect(mockTask.userMessageContent
                .filter((block) => block.type === "tool_result")
                .map((block) => block.tool_use_id)).toEqual([toolCallId1, toolCallId2]);
            expect(mockTask.userMessageContent
                .filter((block) => block.type === "image")
                .map((block) => block.source.data)).toEqual(["a-result"]);
        });
    });
});
//# sourceMappingURL=presentAssistantMessage-images.spec.js.map