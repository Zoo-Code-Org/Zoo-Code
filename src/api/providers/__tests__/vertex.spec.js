// npx vitest run src/api/providers/__tests__/vertex.spec.ts
// Mock vscode first to avoid import errors
vitest.mock("vscode", () => ({
    workspace: {
        getConfiguration: vitest.fn(() => ({
            get: vitest.fn((_key, defaultValue) => defaultValue),
        })),
    },
}));
const mockCaptureException = vitest.fn();
vitest.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: (...args) => mockCaptureException(...args),
        },
    },
}));
import { t } from "i18next";
import { VertexHandler } from "../vertex";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
// @google/genai's GenerateContentResponse exposes `text` via a getter backed by
// `candidates`, so the stub only carries the field the provider reads; the double
// cast is the least-friction way to satisfy the class type in mocks.
const stubGenerateContentResponse = (text) => ({ text });
describe("VertexHandler", () => {
    let handler;
    beforeEach(() => {
        mockCaptureException.mockClear();
        // Create mock functions
        const mockGenerateContentStream = vitest.fn();
        const mockGenerateContent = vitest.fn();
        const mockGetGenerativeModel = vitest.fn();
        handler = new VertexHandler({
            apiModelId: "gemini-3-flash-preview",
            vertexProjectId: "test-project",
            vertexRegion: "us-central1",
        });
        // Replace the client with our mock
        handler["client"] = {
            models: {
                generateContentStream: mockGenerateContentStream,
                generateContent: mockGenerateContent,
                getGenerativeModel: mockGetGenerativeModel,
            },
        };
    });
    describe("createMessage", () => {
        const mockMessages = [
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there!" },
        ];
        const systemPrompt = "You are a helpful assistant";
        it("parses final Gemini usage metadata through the Vertex handler", async () => {
            const generateContentStream = vitest.spyOn(handler["client"].models, "generateContentStream");
            // These are synthetic SDK responses, not a recorded Vertex stream.
            generateContentStream.mockResolvedValueOnce(asyncStreamFrom([
                {
                    candidates: [{ content: { parts: [{ text: "Hello" }] } }],
                    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 },
                },
                {
                    usageMetadata: {
                        promptTokenCount: 10,
                        candidatesTokenCount: 5,
                        cachedContentTokenCount: 3,
                        thoughtsTokenCount: 2,
                    },
                },
            ]));
            const chunks = await collectStream(handler.createMessage(systemPrompt, mockMessages));
            expect(chunks.filter((chunk) => chunk.type === "text")).toEqual([{ type: "text", text: "Hello" }]);
            expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
                expect.objectContaining({
                    type: "usage",
                    inputTokens: 10,
                    outputTokens: 5,
                    cacheReadTokens: 3,
                    reasoningTokens: 2,
                }),
            ]);
            // Catalog prices per million: $0.50 input, $0.05 cached input, and $3 output.
            // Seven uncached inputs, three cached inputs, and seven outputs (including thoughts).
            expect(chunks.find((chunk) => chunk.type === "usage")?.totalCost).toBeCloseTo(0.00002465, 12);
            expect(generateContentStream).toHaveBeenCalledOnce();
        });
    });
    describe("completePrompt", () => {
        it("should complete prompt successfully for Gemini", async () => {
            // Mock the response with text property
            ;
            handler["client"].models.generateContent.mockResolvedValue({
                text: "Test Gemini response",
            });
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("Test Gemini response");
            // Verify the call to generateContent
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                model: expect.any(String),
                contents: [{ role: "user", parts: [{ text: "Test prompt" }] }],
                config: expect.objectContaining({
                    temperature: 1,
                }),
            }));
        });
        it("should handle API errors for Gemini", async () => {
            const mockError = new Error("Vertex API error");
            handler["client"].models.generateContent.mockRejectedValue(mockError);
            await expect(handler.completePrompt("Test prompt")).rejects.toThrow(t("common:errors.gemini.generate_complete_prompt", { error: "Vertex API error" }));
        });
        it("should handle empty response for Gemini", async () => {
            // Mock the response with empty text
            ;
            handler["client"].models.generateContent.mockResolvedValue({
                text: "",
            });
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should pass abort signal through to client via config.abortSignal", async () => {
            const controller = new AbortController();
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            expect(handler["client"].models.generateContent).toHaveBeenCalledWith(expect.objectContaining({
                model: expect.any(String),
                contents: [{ role: "user", parts: [{ text: "test prompt" }] }],
                config: expect.objectContaining({
                    abortSignal: controller.signal,
                    httpOptions: undefined,
                    temperature: 1,
                }),
            }));
        });
        it("should work without options (backward compatible)", async () => {
            vi.mocked(handler["client"].models.generateContent).mockResolvedValue(stubGenerateContentResponse("response"));
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
        });
    });
    describe("createMessage abort signal (inherited from GeminiHandler)", () => {
        it("should reject immediately with AbortError when the external signal is pre-aborted", async () => {
            const controller = new AbortController();
            controller.abort();
            const stream = handler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(handler["client"].models.generateContentStream).not.toHaveBeenCalled();
        });
    });
    describe("getModel", () => {
        it("should return correct model info for Gemini", () => {
            // Create a new instance with specific model ID
            const testHandler = new VertexHandler({
                apiModelId: "gemini-2.0-flash-001",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            // Don't mock getModel here as we want to test the actual implementation
            const modelInfo = testHandler.getModel();
            expect(modelInfo.id).toBe("gemini-2.0-flash-001");
            expect(modelInfo.info).toBeDefined();
            expect(modelInfo.info.maxTokens).toBe(8192);
            expect(modelInfo.info.contextWindow).toBe(1048576);
        });
        it("should exclude apply_diff and include edit in tool preferences", () => {
            const testHandler = new VertexHandler({
                apiModelId: "gemini-2.0-flash-001",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const modelInfo = testHandler.getModel();
            expect(modelInfo.info.excludedTools).toContain("apply_diff");
            expect(modelInfo.info.includedTools).toContain("edit");
        });
        it("should not duplicate tool entries if already present", () => {
            const testHandler = new VertexHandler({
                apiModelId: "gemini-2.0-flash-001",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const modelInfo = testHandler.getModel();
            const excludedCount = modelInfo.info.excludedTools.filter((t) => t === "apply_diff").length;
            const includedCount = modelInfo.info.includedTools.filter((t) => t === "edit").length;
            expect(excludedCount).toBe(1);
            expect(includedCount).toBe(1);
        });
    });
});
//# sourceMappingURL=vertex.spec.js.map