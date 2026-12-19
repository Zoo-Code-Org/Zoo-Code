// npx vitest run api/providers/__tests__/fireworks.spec.ts
import OpenAI from "openai";
import { fireworksDefaultModelId, fireworksModels } from "@roo-code/types";
import { FireworksHandler } from "../fireworks";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { clearAllMocks } from "../../../test-utils/reset";
// Create mock functions
const mockCreate = vi.fn();
// Mock OpenAI module
vi.mock("openai", () => ({
    default: vi.fn(function () {
        return {
            chat: {
                completions: {
                    create: mockCreate,
                },
            },
        };
    }),
}));
describe("FireworksHandler", () => {
    let handler;
    beforeEach(() => {
        clearAllMocks();
        // Set up default mock implementation
        mockCreate.mockImplementation(async () => asyncStreamFrom([
            {
                choices: [
                    {
                        delta: { content: "Test response" },
                        index: 0,
                    },
                ],
                usage: null,
            },
            {
                choices: [
                    {
                        delta: {},
                        index: 0,
                    },
                ],
                usage: {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    total_tokens: 15,
                },
            },
        ]));
        handler = new FireworksHandler({ fireworksApiKey: "test-key" });
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });
    it("should use the correct Fireworks base URL", () => {
        new FireworksHandler({ fireworksApiKey: "test-fireworks-api-key" });
        expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: "https://api.fireworks.ai/inference/v1" }));
    });
    it("should use the provided API key", () => {
        const fireworksApiKey = "test-fireworks-api-key";
        new FireworksHandler({ fireworksApiKey });
        expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: fireworksApiKey }));
    });
    it("should throw error when API key is not provided", () => {
        expect(() => new FireworksHandler({})).toThrow("API key is required");
    });
    it("should return default model when no model is specified", () => {
        const model = handler.getModel();
        expect(model.id).toBe(fireworksDefaultModelId);
        expect(model.info).toEqual(expect.objectContaining(fireworksModels[fireworksDefaultModelId]));
    });
    it("should return specified model when valid model is provided", () => {
        const testModelId = "accounts/fireworks/models/qwen3-235b-a22b-instruct-2507";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining(fireworksModels[testModelId]));
    });
    it("should omit max_tokens for a custom model", async () => {
        const handlerWithCustomModel = new FireworksHandler({
            apiModelId: "accounts/fireworks/models/deepseek-v4p1-flash",
            fireworksApiKey: "test-fireworks-api-key",
        });
        await collectStream(handlerWithCustomModel.createMessage("system prompt", []));
        expect(mockCreate.mock.calls[0][0].model).toBe("accounts/fireworks/models/deepseek-v4p1-flash");
        expect(mockCreate.mock.calls[0][0].max_tokens).toBeUndefined();
    });
    it("should still send a positive max_tokens for a known model", async () => {
        const handlerWithModel = new FireworksHandler({
            apiModelId: "accounts/fireworks/models/kimi-k2-instruct",
            fireworksApiKey: "test-fireworks-api-key",
        });
        await collectStream(handlerWithModel.createMessage("system prompt", []));
        expect(mockCreate.mock.calls[0][0].max_tokens).toBe(16384);
    });
    it.each([
        {
            modelId: "accounts/fireworks/models/glm-5p1",
            contextWindow: 202752,
            inputPrice: 1.4,
            outputPrice: 4.4,
            cacheReadsPrice: 0.26,
        },
        {
            modelId: "accounts/fireworks/models/kimi-k2p6",
            contextWindow: 262144,
            inputPrice: 0.95,
            outputPrice: 4.0,
            cacheReadsPrice: 0.16,
        },
        {
            modelId: "accounts/fireworks/models/deepseek-v4-pro",
            contextWindow: 1048576,
            inputPrice: 1.74,
            outputPrice: 3.48,
            cacheReadsPrice: 0.145,
        },
        {
            modelId: "accounts/fireworks/models/deepseek-v4-pro-0813",
            contextWindow: 1_000_000,
            inputPrice: 1.32,
            outputPrice: 3.96,
            cacheReadsPrice: 0.044,
        },
        {
            modelId: "accounts/fireworks/models/deepseek-v4-flash-vision-exp",
            contextWindow: 1_048_576,
            inputPrice: 0.22,
            outputPrice: 0.66,
            cacheReadsPrice: 0.007,
        },
    ])("should expose newly added model $modelId", ({ modelId, contextWindow, inputPrice, outputPrice, cacheReadsPrice }) => {
        expect(fireworksModels[modelId]).toBeDefined();
        const info = fireworksModels[modelId];
        expect(info.maxTokens).toBeGreaterThan(0);
        expect(info.contextWindow).toBe(contextWindow);
        expect(info.inputPrice).toBe(inputPrice);
        expect(info.outputPrice).toBe(outputPrice);
        expect(info.cacheReadsPrice).toBe(cacheReadsPrice);
        expect(info.description).toBeTruthy();
        const handlerWithModel = new FireworksHandler({
            apiModelId: modelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        expect(handlerWithModel.getModel().id).toBe(modelId);
    });
    it("should expose vision support for DeepSeek V4 Flash Vision Exp", () => {
        const model = fireworksModels["accounts/fireworks/models/deepseek-v4-flash-vision-exp"];
        expect(model).toMatchObject({
            supportsImages: true,
            supportsPromptCache: true,
            supportsMaxTokens: true,
        });
    });
    it("should return Kimi K2 Instruct model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/kimi-k2-instruct";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.6,
            outputPrice: 2.5,
            description: expect.stringContaining("Kimi K2 is a state-of-the-art mixture-of-experts"),
        }));
    });
    it("should return Kimi K2 Thinking model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/kimi-k2-thinking";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16000,
            contextWindow: 256000,
            supportsImages: false,
            supportsPromptCache: true,
            supportsTemperature: true,
            preserveReasoning: true,
            defaultTemperature: 1.0,
            inputPrice: 0.6,
            outputPrice: 2.5,
            cacheReadsPrice: 0.15,
        }));
    });
    it("should return Kimi K2.7 code model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/kimi-k2p7-code";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 262144,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTemperature: true,
            preserveReasoning: true,
            defaultTemperature: 1.0,
            inputPrice: 0.95,
            outputPrice: 4.0,
            cacheReadsPrice: 0.19,
        }));
    });
    it("should return MiniMax M2 model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/minimax-m2";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 4096,
            contextWindow: 204800,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.3,
            outputPrice: 1.2,
            description: expect.stringContaining("MiniMax M2 is a high-performance language model"),
        }));
    });
    it("should return Qwen3 235B model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/qwen3-235b-a22b-instruct-2507";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 32768,
            contextWindow: 256000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.22,
            outputPrice: 0.88,
            description: "Latest Qwen3 thinking model, competitive against the best closed source models in Jul 2025.",
        }));
    });
    it("should return DeepSeek R1 model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/deepseek-r1-0528";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 20480,
            contextWindow: 160000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 3,
            outputPrice: 8,
            description: expect.stringContaining("05/28 updated checkpoint of Deepseek R1"),
        }));
    });
    it("should return DeepSeek V3 model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/deepseek-v3";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.9,
            outputPrice: 0.9,
            description: expect.stringContaining("strong Mixture-of-Experts (MoE) language model"),
        }));
    });
    it("should return DeepSeek V3.1 model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/deepseek-v3p1";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 163840,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.56,
            outputPrice: 1.68,
            description: expect.stringContaining("DeepSeek v3.1 is an improved version"),
        }));
    });
    it("should return GLM-4.5 model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/glm-4p5";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.55,
            outputPrice: 2.19,
            description: expect.stringContaining("Z.ai GLM-4.5 with 355B total parameters"),
        }));
    });
    it("should return GLM-4.5-Air model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/glm-4p5-air";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.55,
            outputPrice: 2.19,
            description: expect.stringContaining("Z.ai GLM-4.5-Air with 106B total parameters"),
        }));
    });
    it("should return GLM-4.6 model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/glm-4p6";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 25344,
            contextWindow: 198000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.55,
            outputPrice: 2.19,
            description: expect.stringContaining("Z.ai GLM-4.6 is an advanced coding model"),
        }));
    });
    it("should return gpt-oss-20b model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/gpt-oss-20b";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.07,
            outputPrice: 0.3,
            description: expect.stringContaining("OpenAI gpt-oss-20b: Compact model for local/edge deployments"),
        }));
    });
    it("should return gpt-oss-120b model with correct configuration", () => {
        const testModelId = "accounts/fireworks/models/gpt-oss-120b";
        const handlerWithModel = new FireworksHandler({
            apiModelId: testModelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        const model = handlerWithModel.getModel();
        expect(model.id).toBe(testModelId);
        expect(model.info).toEqual(expect.objectContaining({
            maxTokens: 16384,
            contextWindow: 128000,
            supportsImages: false,
            supportsPromptCache: false,
            inputPrice: 0.15,
            outputPrice: 0.6,
            description: expect.stringContaining("OpenAI gpt-oss-120b: Production-grade, general-purpose model"),
        }));
    });
    it("completePrompt method should return text from Fireworks API", async () => {
        const expectedResponse = "This is a test response from Fireworks";
        mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: expectedResponse } }] });
        const result = await handler.completePrompt("test prompt");
        expect(result).toBe(expectedResponse);
    });
    it("should handle errors in completePrompt", async () => {
        const errorMessage = "Fireworks API error";
        mockCreate.mockRejectedValueOnce(new Error(errorMessage));
        await expect(handler.completePrompt("test prompt")).rejects.toThrow(`Fireworks completion error: ${errorMessage}`);
    });
    it("createMessage should yield text content from stream", async () => {
        const testContent = "This is test content from Fireworks stream";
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
    it("createMessage should pass correct parameters to Fireworks client", async () => {
        const modelId = "accounts/fireworks/models/kimi-k2-instruct";
        const modelInfo = fireworksModels[modelId];
        const handlerWithModel = new FireworksHandler({
            apiModelId: modelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
        const systemPrompt = "Test system prompt for Fireworks";
        const messages = [{ role: "user", content: "Test message for Fireworks" }];
        const messageGenerator = handlerWithModel.createMessage(systemPrompt, messages);
        await messageGenerator.next();
        expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
            model: modelId,
            max_tokens: modelInfo.maxTokens,
            temperature: 0.5,
            messages: expect.arrayContaining([{ role: "system", content: systemPrompt }]),
            stream: true,
            stream_options: { include_usage: true },
        }), undefined);
    });
    it("should use provider default temperature of 0.5 for models without defaultTemperature", async () => {
        const modelId = "accounts/fireworks/models/kimi-k2-instruct";
        const handlerWithModel = new FireworksHandler({
            apiModelId: modelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
        const messageGenerator = handlerWithModel.createMessage("system", []);
        await messageGenerator.next();
        expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
            temperature: 0.5,
        }), undefined);
    });
    it("should use model defaultTemperature (1.0) over provider default (0.5) for kimi-k2-thinking", async () => {
        const modelId = "accounts/fireworks/models/kimi-k2-thinking";
        const handlerWithModel = new FireworksHandler({
            apiModelId: modelId,
            fireworksApiKey: "test-fireworks-api-key",
        });
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
        const messageGenerator = handlerWithModel.createMessage("system", []);
        await messageGenerator.next();
        // Model's defaultTemperature (1.0) should take precedence over provider's default (0.5)
        expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
            temperature: 1.0,
        }), undefined);
    });
    it("should use user-specified temperature over model and provider defaults", async () => {
        const modelId = "accounts/fireworks/models/kimi-k2-thinking";
        const handlerWithModel = new FireworksHandler({
            apiModelId: modelId,
            fireworksApiKey: "test-fireworks-api-key",
            modelTemperature: 0.7,
        });
        mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
        const messageGenerator = handlerWithModel.createMessage("system", []);
        await messageGenerator.next();
        // User-specified temperature should take precedence over everything
        expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
            temperature: 0.7,
        }), undefined);
    });
    it("should handle empty response in completePrompt", async () => {
        mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: null } }] });
        const result = await handler.completePrompt("test prompt");
        expect(result).toBe("");
    });
    it("should handle missing choices in completePrompt", async () => {
        mockCreate.mockResolvedValueOnce({ choices: [] });
        const result = await handler.completePrompt("test prompt");
        expect(result).toBe("");
    });
    it("createMessage should handle stream with multiple chunks", async () => {
        mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
            {
                choices: [
                    {
                        delta: { content: "Hello" },
                        index: 0,
                    },
                ],
                usage: null,
            },
            {
                choices: [
                    {
                        delta: { content: " world" },
                        index: 0,
                    },
                ],
                usage: null,
            },
            {
                choices: [
                    {
                        delta: {},
                        index: 0,
                    },
                ],
                usage: {
                    prompt_tokens: 5,
                    completion_tokens: 10,
                    total_tokens: 15,
                },
            },
        ]));
        const systemPrompt = "You are a helpful assistant.";
        const messages = [{ role: "user", content: "Hi" }];
        const stream = handler.createMessage(systemPrompt, messages);
        const chunks = await collectStream(stream);
        expect(chunks[0]).toEqual({ type: "text", text: "Hello" });
        expect(chunks[1]).toEqual({ type: "text", text: " world" });
        expect(chunks[2]).toMatchObject({ type: "usage", inputTokens: 5, outputTokens: 10 });
    });
});
//# sourceMappingURL=fireworks.spec.js.map