// npx vitest run src/api/providers/__tests__/zai.spec.ts
import OpenAI from "openai";
import { internationalZAiDefaultModelId, mainlandZAiDefaultModelId, internationalZAiModels, mainlandZAiModels, ZAI_DEFAULT_TEMPERATURE, getZAiModels, } from "@roo-code/types";
import { ZAiHandler } from "../zai";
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
describe("ZAiHandler", () => {
    let handler;
    let mockCreate;
    beforeEach(() => {
        clearAllMocks();
        mockCreate = OpenAI().chat.completions.create;
    });
    describe("International Z AI", () => {
        beforeEach(() => {
            handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" });
        });
        it("should use the correct international Z AI base URL", () => {
            new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({
                baseURL: "https://api.z.ai/api/coding/paas/v4",
            }));
        });
        it("should use the provided API key for international", () => {
            const zaiApiKey = "test-zai-api-key";
            new ZAiHandler({ zaiApiKey, zaiApiLine: "international_coding" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }));
        });
        it("should return international default model when no model is specified", () => {
            const model = handler.getModel();
            expect(model.id).toBe(internationalZAiDefaultModelId);
            expect(model.info).toEqual(internationalZAiModels[internationalZAiDefaultModelId]);
        });
        it("should return specified international model when valid model is provided", () => {
            const testModelId = "glm-4.5-air";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
        });
        it("should return GLM-4.6 international model with correct configuration", () => {
            const testModelId = "glm-4.6";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(200_000);
        });
        it("should return GLM-4.7 international model with thinking support", () => {
            const testModelId = "glm-4.7";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(200_000);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"]);
            expect(model.info.reasoningEffort).toBe("medium");
            expect(model.info.preserveReasoning).toBe(true);
        });
        it("should return GLM-5.1 international model with thinking support and 128k max output", () => {
            const testModelId = "glm-5.1";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(200_000);
            expect(model.info.maxTokens).toBe(131_072);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"]);
            expect(model.info.reasoningEffort).toBe("medium");
            expect(model.info.preserveReasoning).toBe(true);
            expect(model.info.supportsImages).toBe(false);
        });
        it("should return GLM-5.2 international model with High/Max effort tiers and 1M context", () => {
            const testModelId = "glm-5.2";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.maxTokens).toBe(131_072);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "high", "max"]);
            expect(model.info.reasoningEffort).toBe("high");
            expect(model.info.preserveReasoning).toBe(true);
            expect(model.info.supportsMaxTokens).toBe(true);
            expect(model.info.inputPrice).toBe(1.4);
            expect(model.info.outputPrice).toBe(4.4);
            expect(model.info.cacheReadsPrice).toBe(0.26);
        });
        it("should expose GLM-5.3 for the international Coding Plan with official pricing", () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.3",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe("glm-5.3");
            expect(model.info).toMatchObject({
                contextWindow: 1_000_000,
                maxTokens: 131_072,
                supportsImages: false,
                supportsPromptCache: true,
                supportsMaxTokens: true,
                supportsReasoningEffort: ["low", "high", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "max",
                preserveReasoning: true,
                defaultTemperature: 1,
            });
            expect(model.info.inputPrice).toBe(1.4);
            expect(model.info.outputPrice).toBe(4.4);
            expect(model.info.cacheReadsPrice).toBe(0.26);
        });
        it("should expose GLM-5.4 for the international Coding Plan with a 1M context window", () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.4",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe("glm-5.4");
            // Regression: an unknown GLM id fell back to openAiModelInfoSaneDefaults
            // (128k), which made auto-condense fire at ~1/8 of the real window.
            // GLM-5.4 overrides the GLM-5.3 profile's supportsImages: false.
            expect(model.info).toMatchObject({
                contextWindow: 1_000_000,
                maxTokens: 131_072,
                supportsImages: true,
                supportsPromptCache: true,
                supportsMaxTokens: true,
                supportsReasoningEffort: ["low", "high", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "max",
                preserveReasoning: true,
                defaultTemperature: 1,
            });
            // GLM-5.4 has no published per-token pricing; GLM-5.3 pricing is provisional.
            expect(model.info.inputPrice).toBe(1.4);
            expect(model.info.outputPrice).toBe(4.4);
            expect(model.info.cacheReadsPrice).toBe(0.26);
        });
        it("should expose multimodal GLM-5.3-Flash for the international Coding Plan", () => {
            const model = new ZAiHandler({
                apiModelId: "glm-5.3-flash",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            }).getModel();
            expect(model.id).toBe("glm-5.3-flash");
            expect(model.info).toMatchObject({
                contextWindow: 1_000_000,
                maxTokens: 131_072,
                supportsImages: true,
                supportsPromptCache: true,
                supportsMaxTokens: true,
                supportsReasoningEffort: ["low", "high", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "max",
                preserveReasoning: true,
                defaultTemperature: 1,
                inputPrice: 0.15,
                outputPrice: 0.5,
                cacheReadsPrice: 0.03,
            });
        });
        it("should return GLM-5-Turbo international model with thinking support", () => {
            const testModelId = "glm-5-turbo";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(202_752);
            expect(model.info.maxTokens).toBe(131_072);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"]);
            expect(model.info.reasoningEffort).toBe("medium");
            expect(model.info.preserveReasoning).toBe(true);
        });
        it("should return GLM-4.5v international model with vision support", () => {
            const testModelId = "glm-4.5v";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.maxTokens).toBe(16_384);
            expect(model.info.contextWindow).toBe(131_072);
        });
    });
    describe("China Z AI", () => {
        beforeEach(() => {
            handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_coding" });
        });
        it("should use the correct China Z AI base URL", () => {
            new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_coding" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: "https://open.bigmodel.cn/api/coding/paas/v4" }));
        });
        it("should use the provided API key for China", () => {
            const zaiApiKey = "test-zai-api-key";
            new ZAiHandler({ zaiApiKey, zaiApiLine: "china_coding" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }));
        });
        it("should return China default model when no model is specified", () => {
            const model = handler.getModel();
            expect(model.id).toBe(mainlandZAiDefaultModelId);
            expect(model.info).toEqual(mainlandZAiModels[mainlandZAiDefaultModelId]);
        });
        it("should return specified China model when valid model is provided", () => {
            const testModelId = "glm-4.5-air";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
        });
        it("should return GLM-4.6 China model with correct configuration", () => {
            const testModelId = "glm-4.6";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(204_800);
        });
        it("should return GLM-4.5v China model with vision support", () => {
            const testModelId = "glm-4.5v";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.maxTokens).toBe(16_384);
            expect(model.info.contextWindow).toBe(131_072);
        });
        it("should return GLM-5.1 China model with thinking support and 128k max output", () => {
            const testModelId = "glm-5.1";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(204_800);
            expect(model.info.maxTokens).toBe(131_072);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"]);
            expect(model.info.reasoningEffort).toBe("medium");
            expect(model.info.preserveReasoning).toBe(true);
            expect(model.info.supportsImages).toBe(false);
        });
        it("should return GLM-5.2 China model with High/Max effort tiers and 1M context", () => {
            const testModelId = "glm-5.2";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.maxTokens).toBe(131_072);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "high", "max"]);
            expect(model.info.reasoningEffort).toBe("high");
            expect(model.info.preserveReasoning).toBe(true);
            expect(model.info.supportsMaxTokens).toBe(true);
            expect(model.info.inputPrice).toBe(0.68);
            expect(model.info.outputPrice).toBe(2.28);
            expect(model.info.cacheReadsPrice).toBe(0.13);
        });
        it("should expose GLM-5.3 for the China Coding Plan", () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.3",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe("glm-5.3");
            expect(model.info.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(model.info.requiredReasoningEffort).toBe(true);
            expect(model.info.reasoningEffort).toBe("max");
            expect(model.info.inputPrice).toBe(0.68);
            expect(model.info.outputPrice).toBe(2.28);
            expect(model.info.cacheReadsPrice).toBe(0.13);
        });
        it("should expose GLM-5.3-Flash for the China Coding Plan", () => {
            const model = new ZAiHandler({
                apiModelId: "glm-5.3-flash",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            }).getModel();
            expect(model.id).toBe("glm-5.3-flash");
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(model.info.requiredReasoningEffort).toBe(true);
            expect(model.info.inputPrice).toBe(0.075);
            expect(model.info.outputPrice).toBe(0.25);
            expect(model.info.cacheReadsPrice).toBe(0.015);
        });
        it("should return GLM-4.7 China model with thinking support", () => {
            const testModelId = "glm-4.7";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(204_800);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"]);
            expect(model.info.reasoningEffort).toBe("medium");
            expect(model.info.preserveReasoning).toBe(true);
        });
        it("should return GLM-5-Turbo China model with thinking support", () => {
            const testModelId = "glm-5-turbo";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_coding",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
            expect(model.info.contextWindow).toBe(202_752);
            expect(model.info.maxTokens).toBe(131_072);
            expect(model.info.supportsReasoningEffort).toEqual(["disable", "medium"]);
            expect(model.info.reasoningEffort).toBe("medium");
            expect(model.info.preserveReasoning).toBe(true);
        });
    });
    describe("International API", () => {
        beforeEach(() => {
            handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_api" });
        });
        it("should use the correct international API base URL", () => {
            new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_api" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({
                baseURL: "https://api.z.ai/api/paas/v4",
            }));
        });
        it("should use the provided API key for international API", () => {
            const zaiApiKey = "test-zai-api-key";
            new ZAiHandler({ zaiApiKey, zaiApiLine: "international_api" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }));
        });
        it("should return international default model when no model is specified", () => {
            const model = handler.getModel();
            expect(model.id).toBe(internationalZAiDefaultModelId);
            expect(model.info).toEqual(internationalZAiModels[internationalZAiDefaultModelId]);
        });
        it("should return specified international model when valid model is provided", () => {
            const testModelId = "glm-4.5-air";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_api",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(internationalZAiModels[testModelId]);
        });
        it("should expose GLM-5.3 on the international API", () => {
            expect(getZAiModels("international_api")).toHaveProperty("glm-5.3");
            expect(getZAiModels("international_api")).toHaveProperty("glm-5.3-flash");
            expect(getZAiModels("international_api")).toHaveProperty("glm-5.3-flashx");
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.3",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_api",
            });
            expect(handlerWithModel.getModel().id).toBe("glm-5.3");
        });
        it("should expose GLM-5.4 on the international API with its full context window", () => {
            expect(getZAiModels("international_api")).toHaveProperty("glm-5.4");
            const model = new ZAiHandler({
                apiModelId: "glm-5.4",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_api",
            }).getModel();
            expect(model.id).toBe("glm-5.4");
            expect(model.info.contextWindow).toBe(1_000_000);
        });
    });
    describe("China API", () => {
        beforeEach(() => {
            handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_api" });
        });
        it("should use the correct China API base URL", () => {
            new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "china_api" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({
                baseURL: "https://open.bigmodel.cn/api/paas/v4",
            }));
        });
        it("should use the provided API key for China API", () => {
            const zaiApiKey = "test-zai-api-key";
            new ZAiHandler({ zaiApiKey, zaiApiLine: "china_api" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: zaiApiKey }));
        });
        it("should return China default model when no model is specified", () => {
            const model = handler.getModel();
            expect(model.id).toBe(mainlandZAiDefaultModelId);
            expect(model.info).toEqual(mainlandZAiModels[mainlandZAiDefaultModelId]);
        });
        it("should return specified China model when valid model is provided", () => {
            const testModelId = "glm-4.5-air";
            const handlerWithModel = new ZAiHandler({
                apiModelId: testModelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "china_api",
            });
            const model = handlerWithModel.getModel();
            expect(model.id).toBe(testModelId);
            expect(model.info).toEqual(mainlandZAiModels[testModelId]);
        });
        it("should not expose Coding Plan-only models", () => {
            expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.3");
            expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.3-flash");
            expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.3-flashx");
            expect(getZAiModels("china_api")).not.toHaveProperty("glm-5.4");
        });
    });
    describe("Default behavior", () => {
        it("should default to international when no zaiApiLine is specified", () => {
            const handlerDefault = new ZAiHandler({ zaiApiKey: "test-zai-api-key" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({
                baseURL: "https://api.z.ai/api/coding/paas/v4",
            }));
            const model = handlerDefault.getModel();
            expect(model.id).toBe(internationalZAiDefaultModelId);
            expect(model.info).toEqual(internationalZAiModels[internationalZAiDefaultModelId]);
        });
        it("should use 'not-provided' as default API key when none is specified", () => {
            new ZAiHandler({ zaiApiLine: "international_coding" });
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "not-provided" }));
        });
    });
    describe("API Methods", () => {
        beforeEach(() => {
            handler = new ZAiHandler({ zaiApiKey: "test-zai-api-key", zaiApiLine: "international_coding" });
        });
        it("completePrompt method should return text from Z AI API", async () => {
            const expectedResponse = "This is a test response from Z AI";
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: expectedResponse } }] });
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe(expectedResponse);
        });
        it("should handle errors in completePrompt", async () => {
            const errorMessage = "Z AI API error";
            mockCreate.mockRejectedValueOnce(new Error(errorMessage));
            await expect(handler.completePrompt("test prompt")).rejects.toThrow(`Z.ai completion error: ${errorMessage}`);
        });
        it("createMessage should yield text content from stream", async () => {
            const testContent = "This is test content from Z AI stream";
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ choices: [{ delta: { content: testContent } }] }]));
            const stream = handler.createMessage("system prompt", []);
            const firstChunk = await stream.next();
            expect(firstChunk.done).toBe(false);
            expect(firstChunk.value).toEqual({ type: "text", text: testContent });
        });
        it("createMessage should yield usage data from stream", async () => {
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([
                {
                    choices: [{ delta: {} }],
                    usage: { prompt_tokens: 10, completion_tokens: 20 },
                },
            ]));
            const stream = handler.createMessage("system prompt", []);
            const firstChunk = await stream.next();
            expect(firstChunk.done).toBe(false);
            expect(firstChunk.value).toMatchObject({ type: "usage", inputTokens: 10, outputTokens: 20 });
        });
        it("createMessage should pass correct parameters to Z AI client", async () => {
            const modelId = "glm-4.5";
            const modelInfo = internationalZAiModels[modelId];
            const handlerWithModel = new ZAiHandler({
                apiModelId: modelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const systemPrompt = "Test system prompt for Z AI";
            const messages = [{ role: "user", content: "Test message for Z AI" }];
            const messageGenerator = handlerWithModel.createMessage(systemPrompt, messages);
            await messageGenerator.next();
            // Centralized 20% cap should apply to OpenAI-compatible providers like Z AI
            const expectedMaxTokens = Math.min(modelInfo.maxTokens, Math.ceil(modelInfo.contextWindow * 0.2));
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: modelId,
                max_tokens: expectedMaxTokens,
                temperature: ZAI_DEFAULT_TEMPERATURE,
                messages: expect.arrayContaining([{ role: "system", content: systemPrompt }]),
                stream: true,
                stream_options: { include_usage: true },
            }), undefined);
        });
    });
    describe("GLM-4.7 Thinking Mode", () => {
        it("should cap GLM-5.1 max_tokens to 20% of context window by default", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.1",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.1",
                max_tokens: 40_000,
            }));
        });
        it("should advertise supportsMaxTokens for configurable GLM models", () => {
            expect(internationalZAiModels["glm-5.1"].supportsMaxTokens).toBe(true);
            expect(internationalZAiModels["glm-5-turbo"].supportsMaxTokens).toBe(true);
            expect(mainlandZAiModels["glm-5.1"].supportsMaxTokens).toBe(true);
            expect(mainlandZAiModels["glm-5-turbo"].supportsMaxTokens).toBe(true);
            // Models without a configurable output budget should not advertise the flag.
            expect(internationalZAiModels["glm-4.7"].supportsMaxTokens).toBe(undefined);
        });
        it("should honor an explicit modelMaxTokens override instead of the 20% clamp", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.1",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                modelMaxTokens: 100_000,
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.1",
                max_tokens: 100_000,
            }));
        });
        it("should enable thinking by default for GLM-4.7 (default reasoningEffort is medium)", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-4.7",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                // No reasoningEffort setting - should use model default (medium)
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            // For GLM-4.7 with default reasoning (medium), thinking should be enabled
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-4.7",
                thinking: { type: "enabled" },
            }));
        });
        it("should send reasoning_effort:high by default for GLM-5.2 (model default)", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.2",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                // No reasoningEffort setting - should use model default (high)
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.2",
                thinking: { type: "enabled" },
                reasoning_effort: "high",
            }));
        });
        it("should send reasoning_effort:max for GLM-5.2 when reasoningEffort is set to max", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.2",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                reasoningEffort: "max",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.2",
                thinking: { type: "enabled" },
                reasoning_effort: "max",
            }));
        });
        it("should use the official GLM-5.3 thinking and sampling defaults", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.3",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                reasoningEffort: "disable",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.3",
                thinking: { type: "enabled", clear_thinking: false },
                reasoning_effort: "max",
                temperature: 1,
            }));
        });
        it("should use the GLM-5.3 thinking and sampling defaults for GLM-5.4", async () => {
            // GLM-5.4 defaults clear_thinking to false on all endpoints
            // (https://docs.z.ai/guides/capabilities/thinking-mode), so Zoo Code
            // must keep sending it explicitly like it does for GLM-5.3.
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.4",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                reasoningEffort: "disable",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.4",
                thinking: { type: "enabled", clear_thinking: false },
                reasoning_effort: "max",
                temperature: 1,
            }));
        });
        it.each(["glm-5.3-flash", "glm-5.3-flashx"])("should use the official GLM-5.3-Flash thinking and sampling defaults for %s", async (modelId) => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: modelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_api",
                reasoningEffort: "disable",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: modelId,
                thinking: { type: "enabled", clear_thinking: false },
                reasoning_effort: "max",
                temperature: 1,
            }));
        });
        it("should keep GLM-5.3 reasoning enabled when the master reasoning setting is disabled", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.3",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                enableReasoningEffort: false,
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.3",
                thinking: { type: "enabled", clear_thinking: false },
                reasoning_effort: "max",
            }));
        });
        it("should use the official GLM-5.3 parameters for completePrompt", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.3",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_api",
                reasoningEffort: "low",
            });
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
            await expect(handlerWithModel.completePrompt("prompt")).resolves.toBe("response");
            expect(mockCreate).toHaveBeenCalledWith({
                model: "glm-5.3",
                messages: [{ role: "user", content: "prompt" }],
                temperature: 1,
                thinking: { type: "enabled", clear_thinking: false },
                reasoning_effort: "low",
            });
        });
        it.each(["glm-5.3-flash", "glm-5.3-flashx"])("should use the official GLM-5.3-Flash parameters for completePrompt for %s", async (modelId) => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: modelId,
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_api",
                reasoningEffort: "low",
            });
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
            await expect(handlerWithModel.completePrompt("prompt")).resolves.toBe("response");
            expect(mockCreate).toHaveBeenCalledWith({
                model: modelId,
                messages: [{ role: "user", content: "prompt" }],
                temperature: 1,
                thinking: { type: "enabled", clear_thinking: false },
                reasoning_effort: "low",
            });
        });
        it("should omit reasoning_effort for GLM-5.2 when reasoningEffort is set to disable", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.2",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                reasoningEffort: "disable",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs.thinking).toEqual({ type: "disabled" });
            expect(callArgs.reasoning_effort).toBeUndefined();
        });
        it("should fall back to the model default effort when a persisted value is unsupported", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5.2",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                reasoningEffort: "medium",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5.2",
                thinking: { type: "enabled" },
                reasoning_effort: "high",
            }));
        });
        it("should disable thinking for GLM-4.7 when reasoningEffort is set to disable", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-4.7",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                enableReasoningEffort: true,
                reasoningEffort: "disable",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            // For GLM-4.7 with reasoning disabled, thinking should be disabled
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-4.7",
                thinking: { type: "disabled" },
            }));
        });
        it("should enable thinking for GLM-4.7 when reasoningEffort is set to medium", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-4.7",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                enableReasoningEffort: true,
                reasoningEffort: "medium",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            // For GLM-4.7 with reasoning set to medium, thinking should be enabled
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-4.7",
                thinking: { type: "enabled" },
            }));
        });
        it("should NOT add thinking parameter for non-thinking models like GLM-4.6", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-4.6",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            // For GLM-4.6 (no thinking support), thinking parameter should not be present
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs.thinking).toBeUndefined();
        });
        it("should enable thinking by default for GLM-5-Turbo", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5-turbo",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5-turbo",
                thinking: { type: "enabled" },
            }));
        });
        it("should disable thinking for GLM-5-Turbo when reasoningEffort is set to disable", async () => {
            const handlerWithModel = new ZAiHandler({
                apiModelId: "glm-5-turbo",
                zaiApiKey: "test-zai-api-key",
                zaiApiLine: "international_coding",
                enableReasoningEffort: true,
                reasoningEffort: "disable",
            });
            mockCreate.mockImplementationOnce(() => asyncStreamFrom([]));
            const messageGenerator = handlerWithModel.createMessage("system prompt", []);
            await messageGenerator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "glm-5-turbo",
                thinking: { type: "disabled" },
            }));
        });
    });
});
//# sourceMappingURL=zai.spec.js.map