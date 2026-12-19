// npx vitest run src/api/providers/__tests__/sambanova.spec.ts
import OpenAI from "openai";
import { sambaNovaDefaultModelId, sambaNovaModels } from "@roo-code/types";
import { SambaNovaHandler } from "../sambanova";
import { asyncStreamFrom } from "../../../test-utils/stream";
import { clearAllMocks } from "../../../test-utils/reset";
vitest.mock("openai", () => {
    const createMock = vitest.fn();
    return {
        default: vitest.fn(function () {
            return { chat: { completions: { create: createMock } } };
        }),
    };
});
describe("SambaNovaHandler", () => {
    let handler;
    let mockCreate;
    beforeEach(() => {
        clearAllMocks();
        mockCreate = OpenAI().chat.completions.create;
        handler = new SambaNovaHandler({ sambaNovaApiKey: "test-sambanova-api-key" });
    });
    it("should use the correct SambaNova base URL", () => {
        new SambaNovaHandler({ sambaNovaApiKey: "test-sambanova-api-key" });
        expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: "https://api.sambanova.ai/v1" }));
    });
    it("should use the provided API key", () => {
        const sambaNovaApiKey = "test-sambanova-api-key";
        new SambaNovaHandler({ sambaNovaApiKey });
        expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: sambaNovaApiKey }));
    });
    it("should return default model when no model is specified", () => {
        const model = handler.getModel();
        expect(model.id).toBe(sambaNovaDefaultModelId);
        expect(model.info).toEqual(sambaNovaModels[sambaNovaDefaultModelId]);
    });
    it("should return specified model when valid model is provided", () => {
        const testModelId = "Meta-Llama-3.3-70B-Instruct";
        const handlerWithModel = new SambaNovaHandler({
            apiModelId: testModelId,
            sambaNovaApiKey: "test-sambanova-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(sambaNovaModels[testModelId]);
    });
    it("completePrompt method should return text from SambaNova API", async () => {
        const expectedResponse = "This is a test response from SambaNova";
        mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: expectedResponse } }] });
        const result = await handler.completePrompt("test prompt");
        expect(result).toBe(expectedResponse);
    });
    it("should handle errors in completePrompt", async () => {
        const errorMessage = "SambaNova API error";
        mockCreate.mockRejectedValueOnce(new Error(errorMessage));
        await expect(handler.completePrompt("test prompt")).rejects.toThrow(`SambaNova completion error: ${errorMessage}`);
    });
    it("createMessage should yield text content from stream", async () => {
        const testContent = "This is test content from SambaNova stream";
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ choices: [{ delta: { content: testContent } }] }]));
        const stream = handler.createMessage("system prompt", []);
        const firstChunk = await stream.next();
        expect(firstChunk.done).toBe(false);
        expect(firstChunk.value).toEqual({ type: "text", text: testContent });
    });
    it("createMessage should yield usage data from stream", async () => {
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 20 } }]));
        const stream = handler.createMessage("system prompt", []);
        const firstChunk = await stream.next();
        expect(firstChunk.done).toBe(false);
        expect(firstChunk.value).toMatchObject({ type: "usage", inputTokens: 10, outputTokens: 20 });
    });
    it("createMessage should pass correct parameters to SambaNova client", async () => {
        const modelId = "Meta-Llama-3.3-70B-Instruct";
        const modelInfo = sambaNovaModels[modelId];
        const handlerWithModel = new SambaNovaHandler({
            apiModelId: modelId,
            sambaNovaApiKey: "test-sambanova-api-key",
        });
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
        const systemPrompt = "Test system prompt for SambaNova";
        const messages = [{ role: "user", content: "Test message for SambaNova" }];
        const messageGenerator = handlerWithModel.createMessage(systemPrompt, messages);
        await messageGenerator.next();
        expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
            model: modelId,
            max_tokens: modelInfo.maxTokens,
            temperature: 0.7,
            messages: expect.arrayContaining([{ role: "system", content: systemPrompt }]),
            stream: true,
            stream_options: { include_usage: true },
        }), undefined);
    });
});
//# sourceMappingURL=sambanova.spec.js.map