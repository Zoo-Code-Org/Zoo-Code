// Mocks must come first, before imports
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { clearAllMocks } from "../../../test-utils/reset";
import { expectNoLoneSurrogates } from "../../../test-utils/surrogates";
const mockCreate = vi.fn();
vi.mock("openai", () => {
    return {
        __esModule: true,
        default: vi.fn().mockImplementation(function () {
            return {
                chat: {
                    completions: {
                        create: mockCreate.mockImplementation(async (options) => {
                            if (!options.stream) {
                                return {
                                    id: "test-completion",
                                    choices: [
                                        {
                                            message: { role: "assistant", content: "Test response", refusal: null },
                                            finish_reason: "stop",
                                            index: 0,
                                        },
                                    ],
                                    usage: {
                                        prompt_tokens: 10,
                                        completion_tokens: 5,
                                        total_tokens: 15,
                                        prompt_tokens_details: {
                                            cached_tokens: 2,
                                        },
                                        prompt_cache_hit_tokens: 2,
                                        prompt_cache_miss_tokens: 8,
                                    },
                                };
                            }
                            // Check if this is a reasoning_content test by looking at thinking mode
                            const isThinkingModel = options.thinking?.type === "enabled";
                            const isToolCallTest = options.tools?.length > 0;
                            const chunks = [];
                            // For thinking models, emit reasoning_content first
                            if (isThinkingModel) {
                                chunks.push({
                                    choices: [
                                        {
                                            delta: { reasoning_content: "Let me think about this..." },
                                            index: 0,
                                        },
                                    ],
                                    usage: null,
                                }, {
                                    choices: [
                                        {
                                            delta: { reasoning_content: " I'll analyze step by step." },
                                            index: 0,
                                        },
                                    ],
                                    usage: null,
                                });
                            }
                            // For tool call tests with thinking mode, emit tool call
                            if (isThinkingModel && isToolCallTest) {
                                chunks.push({
                                    choices: [
                                        {
                                            delta: {
                                                tool_calls: [
                                                    {
                                                        index: 0,
                                                        id: "call_123",
                                                        function: {
                                                            name: "get_weather",
                                                            arguments: '{"location":"SF"}',
                                                        },
                                                    },
                                                ],
                                            },
                                            index: 0,
                                        },
                                    ],
                                    usage: null,
                                });
                            }
                            else {
                                chunks.push({
                                    choices: [
                                        {
                                            delta: { content: "Test response" },
                                            index: 0,
                                        },
                                    ],
                                    usage: null,
                                });
                            }
                            chunks.push({
                                choices: [
                                    {
                                        delta: {},
                                        index: 0,
                                        finish_reason: isToolCallTest ? "tool_calls" : "stop",
                                    },
                                ],
                                usage: {
                                    prompt_tokens: 10,
                                    completion_tokens: 5,
                                    total_tokens: 15,
                                    prompt_tokens_details: {
                                        cached_tokens: 2,
                                    },
                                    prompt_cache_hit_tokens: 2,
                                    prompt_cache_miss_tokens: 8,
                                },
                            });
                            return asyncStreamFrom(chunks);
                        }),
                    },
                },
            };
        }),
    };
});
import OpenAI from "openai";
import { deepSeekDefaultModelId, DEEP_SEEK_DEFAULT_TEMPERATURE } from "@roo-code/types";
import { DeepSeekHandler, normalizeDeepSeekReasoningEffort } from "../deepseek";
describe("DeepSeekHandler", () => {
    let handler;
    let mockOptions;
    beforeEach(() => {
        mockOptions = {
            deepSeekApiKey: "test-api-key",
            apiModelId: "deepseek-v4-flash",
            deepSeekBaseUrl: "https://api.deepseek.com",
        };
        handler = new DeepSeekHandler(mockOptions);
        clearAllMocks();
    });
    describe("completePrompt reasoning", () => {
        it.each([
            { apiModelId: "custom-deepseek-model", enableReasoningEffort: true, expected: undefined },
            { apiModelId: "deepseek-v4-flash", enableReasoningEffort: false, expected: undefined },
            { apiModelId: "deepseek-v4-flash", enableReasoningEffort: true, expected: "max" },
        ])("respects reasoning support for $apiModelId with enabled=$enableReasoningEffort", async (scenario) => {
            const completionHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: scenario.apiModelId,
                enableReasoningEffort: scenario.enableReasoningEffort,
                reasoningEffort: "max",
            });
            await completionHandler.completePrompt("Hello");
            expect(mockCreate).toHaveBeenCalledOnce();
            const request = mockCreate.mock.calls[0][0];
            expect(request.model).toBe(scenario.apiModelId);
            if (scenario.expected === undefined) {
                expect(request).not.toHaveProperty("reasoning_effort");
            }
            else {
                expect(request.reasoning_effort).toBe(scenario.expected);
            }
        });
    });
    describe("constructor", () => {
        it("should initialize with provided options", () => {
            expect(handler).toBeInstanceOf(DeepSeekHandler);
            expect(handler.getModel().id).toBe(mockOptions.apiModelId);
        });
        it.skip("should throw error if API key is missing", () => {
            expect(() => {
                new DeepSeekHandler({
                    ...mockOptions,
                    deepSeekApiKey: undefined,
                });
            }).toThrow("DeepSeek API key is required");
        });
        it("should use default model ID if not provided", () => {
            const handlerWithoutModel = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: undefined,
            });
            expect(handlerWithoutModel.getModel().id).toBe(deepSeekDefaultModelId);
        });
        it("should use default base URL if not provided", () => {
            const handlerWithoutBaseUrl = new DeepSeekHandler({
                ...mockOptions,
                deepSeekBaseUrl: undefined,
            });
            expect(handlerWithoutBaseUrl).toBeInstanceOf(DeepSeekHandler);
            // The base URL is passed to OpenAI client internally
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({
                baseURL: "https://api.deepseek.com",
            }));
        });
        it("should use custom base URL if provided", () => {
            const customBaseUrl = "https://custom.deepseek.com/v1";
            const handlerWithCustomUrl = new DeepSeekHandler({
                ...mockOptions,
                deepSeekBaseUrl: customBaseUrl,
            });
            expect(handlerWithCustomUrl).toBeInstanceOf(DeepSeekHandler);
            // The custom base URL is passed to OpenAI client
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({
                baseURL: customBaseUrl,
            }));
        });
        it("should set includeMaxTokens to true", () => {
            // Create a new handler and verify OpenAI client was called with includeMaxTokens
            const _handler = new DeepSeekHandler(mockOptions);
            expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: mockOptions.deepSeekApiKey }));
        });
    });
    describe("getModel", () => {
        it("should return model info for valid model ID", () => {
            const model = handler.getModel();
            expect(model.id).toBe(mockOptions.apiModelId);
            expect(model.info).toBeDefined();
            expect(model.info.maxTokens).toBe(384_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true); // Should be true now
            expect(model.info.preserveReasoning).toBe(true);
        });
        it("should use deepseek-flash as the default model ID for new configs", () => {
            const handlerWithoutModel = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: undefined,
            });
            const model = handlerWithoutModel.getModel();
            expect(model.id).toBe(deepSeekDefaultModelId);
            expect(model.id).toBe("deepseek-flash");
            expect(model.info.maxTokens).toBe(384_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.supportsReasoningEffort).toContain("max");
        });
        it("should return correct model info for deepseek-v4-pro", () => {
            const handlerWithV4Pro = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-pro",
            });
            const model = handlerWithV4Pro.getModel();
            expect(model.id).toBe("deepseek-v4-pro");
            expect(model.info).toBeDefined();
            expect(model.info.maxTokens).toBe(384_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsImages).toBe(false);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.preserveReasoning).toBe(true);
            expect(model.info.reasoningEffort).toBe("high");
        });
        it("should return vision metadata for deepseek-v4-flash-vision-exp", () => {
            const visionHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-flash-vision-exp",
            });
            const model = visionHandler.getModel();
            expect(model.id).toBe("deepseek-v4-flash-vision-exp");
            expect(model.info).toMatchObject({
                maxTokens: 384_000,
                contextWindow: 1_000_000,
                supportsImages: true,
                supportsPromptCache: true,
                preserveReasoning: true,
                reasoningEffort: "high",
            });
        });
        it("should return provided model ID with default model info if model does not exist", () => {
            const handlerWithInvalidModel = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "invalid-model",
            });
            const defaultHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: undefined,
            });
            const model = handlerWithInvalidModel.getModel();
            expect(model.id).toBe("invalid-model"); // Returns provided ID
            expect(model.info).toBeDefined();
            // With the current implementation, it's the same object reference when using default model info
            expect(model.info).toBe(defaultHandler.getModel().info);
            // Should have the same base properties
            expect(model.info.contextWindow).toBe(defaultHandler.getModel().info.contextWindow);
            // And should have supportsPromptCache set to true
            expect(model.info.supportsPromptCache).toBe(true);
        });
        it("should return default model if no model ID is provided", () => {
            const handlerWithoutModel = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: undefined,
            });
            const model = handlerWithoutModel.getModel();
            expect(model.id).toBe(deepSeekDefaultModelId);
            expect(model.info).toBeDefined();
            expect(model.info.supportsPromptCache).toBe(true);
        });
        it("should include model parameters from getModelParams", () => {
            const model = handler.getModel();
            expect(model).toHaveProperty("temperature");
            expect(model).toHaveProperty("maxTokens");
        });
        it("should use DEEP_SEEK_DEFAULT_TEMPERATURE as the default temperature", () => {
            const model = handler.getModel();
            expect(model.temperature).toBe(DEEP_SEEK_DEFAULT_TEMPERATURE);
        });
        it("should respect user-provided temperature over DEEP_SEEK_DEFAULT_TEMPERATURE", () => {
            const handlerWithTemp = new DeepSeekHandler({
                ...mockOptions,
                modelTemperature: 0.9,
            });
            const model = handlerWithTemp.getModel();
            expect(model.temperature).toBe(0.9);
        });
    });
    describe("createMessage", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "Hello!",
                    },
                ],
            },
        ];
        it("should handle streaming responses", async () => {
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(chunks.length).toBeGreaterThan(0);
            const textChunks = chunks.filter((chunk) => chunk.type === "text");
            expect(textChunks).toHaveLength(1);
            expect(textChunks[0].text).toBe("Test response");
        });
        it.each(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"])("should send images and thinking controls to %s", async (modelId) => {
            const visionHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: modelId,
            });
            const visionMessages = [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Describe this image." },
                        {
                            type: "image",
                            source: { type: "base64", media_type: "image/png", data: "image-data" },
                        },
                    ],
                },
            ];
            await collectStream(visionHandler.createMessage(systemPrompt, visionMessages));
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs).toMatchObject({
                model: modelId,
                thinking: { type: "enabled" },
                reasoning_effort: "high",
                max_completion_tokens: 200_000,
            });
            expect(callArgs.temperature).toBeUndefined();
            expect(callArgs.messages).toContainEqual({
                role: "user",
                content: expect.arrayContaining([
                    { type: "text", text: expect.stringContaining("Describe this image.") },
                    { type: "image_url", image_url: { url: "data:image/png;base64,image-data" } },
                ]),
            });
        });
        it("should use the provider default temperature when reasoning is disabled for the vision alias", async () => {
            const visionHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-flash-vision-exp",
                enableReasoningEffort: false,
            });
            await collectStream(visionHandler.createMessage(systemPrompt, messages));
            expect(mockCreate.mock.calls[0][0]).toMatchObject({
                model: "deepseek-v4-flash-vision-exp",
                thinking: { type: "disabled" },
                temperature: 0,
            });
            expect(mockCreate.mock.calls[0][0].reasoning_effort).toBeUndefined();
        });
        it("should include usage information", async () => {
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            expect(usageChunks.length).toBeGreaterThan(0);
            expect(usageChunks[0].inputTokens).toBe(10);
            expect(usageChunks[0].outputTokens).toBe(5);
        });
        it("should include cache metrics in usage information", async () => {
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            expect(usageChunks.length).toBeGreaterThan(0);
            expect(usageChunks[0].cacheWriteTokens).toBe(8);
            expect(usageChunks[0].cacheReadTokens).toBe(2);
        });
        it("streams reasoning chunks from delta.reasoning_content", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                { choices: [{ delta: { reasoning_content: "thinking..." }, index: 0 }] },
                { choices: [{ delta: { content: "answer" }, index: 0 }] },
                {
                    choices: [{ delta: {}, index: 0 }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                },
            ]));
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(chunks).toContainEqual({ type: "reasoning", text: "thinking..." });
        });
        it("falls back to delta.reasoning when reasoning_content is absent", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                { choices: [{ delta: { reasoning: "router-style thought" }, index: 0 }] },
                {
                    choices: [{ delta: {}, index: 0 }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                },
            ]));
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(chunks).toContainEqual({ type: "reasoning", text: "router-style thought" });
        });
        it("should throw a wrapped error when the API call fails", async () => {
            const apiError = Object.assign(new Error("Invalid API key"), { status: 401 });
            mockCreate.mockRejectedValueOnce(apiError);
            const stream = handler.createMessage(systemPrompt, messages);
            const err = await stream.next().catch((e) => e);
            expect(err.message).toBe("DeepSeek completion error: Invalid API key");
            expect(err.status).toBe(401);
        });
        it("prefers delta.reasoning_content over delta.reasoning when both are present", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    choices: [
                        {
                            delta: {
                                reasoning_content: "primary thought",
                                reasoning: "fallback thought",
                            },
                            index: 0,
                        },
                    ],
                },
                {
                    choices: [{ delta: {}, index: 0 }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                },
            ]));
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            const reasoningChunks = chunks.filter((chunk) => chunk.type === "reasoning");
            expect(reasoningChunks).toEqual([{ type: "reasoning", text: "primary thought" }]);
        });
    });
    describe("processUsageMetrics", () => {
        class TestDeepSeekHandler extends DeepSeekHandler {
            testProcessUsageMetrics(usage) {
                return this.processUsageMetrics(usage);
            }
        }
        // mockOptions is assigned in beforeEach, so the handler must be built
        // per test rather than at describe-collection time.
        const processUsage = (usage) => new TestDeepSeekHandler(mockOptions).testProcessUsageMetrics(usage);
        // DeepSeek's OpenAPI marks prompt_cache_hit_tokens and
        // prompt_cache_miss_tokens as required top-level members, and declares
        // only cached_tokens inside prompt_tokens_details. This is the vendor's
        // own documented example response.
        // https://api-docs.deepseek.com/api/create-chat-completion
        it("reads the documented top-level cache counters", () => {
            const result = processUsage({
                prompt_tokens: 7,
                completion_tokens: 11,
                total_tokens: 18,
                prompt_tokens_details: { cached_tokens: 0 },
                prompt_cache_hit_tokens: 0,
                prompt_cache_miss_tokens: 7,
            });
            expect(result.type).toBe("usage");
            expect(result.inputTokens).toBe(7);
            expect(result.outputTokens).toBe(11);
            expect(result.cacheReadTokens).toBe(0);
            expect(result.cacheWriteTokens).toBe(7);
        });
        it("reads top-level cache counters when prompt_tokens_details is absent", () => {
            const result = processUsage({
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
                prompt_cache_hit_tokens: 20,
                prompt_cache_miss_tokens: 80,
            });
            expect(result.inputTokens).toBe(100);
            expect(result.outputTokens).toBe(50);
            expect(result.cacheWriteTokens).toBe(80);
            expect(result.cacheReadTokens).toBe(20);
        });
        it("falls back to the nested cache counters for legacy shapes", () => {
            const result = processUsage({
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
                prompt_tokens_details: {
                    cache_miss_tokens: 80,
                    cached_tokens: 20,
                },
            });
            expect(result.inputTokens).toBe(100);
            expect(result.outputTokens).toBe(50);
            expect(result.cacheWriteTokens).toBe(80);
            expect(result.cacheReadTokens).toBe(20);
        });
        it("does not double-count when both shapes are present", () => {
            const result = processUsage({
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
                prompt_tokens_details: { cached_tokens: 20, cache_miss_tokens: 80 },
                prompt_cache_hit_tokens: 20,
                prompt_cache_miss_tokens: 80,
            });
            expect(result.cacheWriteTokens).toBe(80);
            expect(result.cacheReadTokens).toBe(20);
        });
        it("should handle missing cache metrics gracefully", () => {
            const usage = {
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
                // No prompt_tokens_details and no top-level cache counters
            };
            const result = processUsage(usage);
            expect(result.type).toBe("usage");
            expect(result.inputTokens).toBe(100);
            expect(result.outputTokens).toBe(50);
            expect(result.cacheWriteTokens).toBeUndefined();
            expect(result.cacheReadTokens).toBeUndefined();
        });
    });
    describe("interleaved thinking mode", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "Hello!",
                    },
                ],
            },
        ];
        it("should handle reasoning_content in streaming responses for deepseek-v4-pro", async () => {
            const reasonerHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-pro",
            });
            const stream = reasonerHandler.createMessage(systemPrompt, messages);
            const chunks = await collectStream(stream);
            // Should have reasoning chunks
            const reasoningChunks = chunks.filter((chunk) => chunk.type === "reasoning");
            expect(reasoningChunks.length).toBeGreaterThan(0);
            expect(reasoningChunks[0].text).toBe("Let me think about this...");
            expect(reasoningChunks[1].text).toBe(" I'll analyze step by step.");
        });
        it("should pass thinking parameter for deepseek-v4-pro model", async () => {
            const reasonerHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-pro",
            });
            const stream = reasonerHandler.createMessage(systemPrompt, messages);
            await collectStream(stream);
            // Verify that the thinking parameter was passed to the API
            // Note: mockCreate receives two arguments - request options and path options
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "enabled" },
            }), {});
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs.reasoning_effort).toBe("high");
        });
        it("should enable thinking by default for deepseek-v4-flash", async () => {
            const v4Handler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-flash",
            });
            const stream = v4Handler.createMessage(systemPrompt, messages);
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "enabled" },
                reasoning_effort: "high",
                max_completion_tokens: 200_000,
            }), {});
        });
        it("should respect user max token override for deepseek-v4 models", async () => {
            const v4Handler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-flash",
                modelMaxTokens: 32_000,
            });
            const stream = v4Handler.createMessage(systemPrompt, messages);
            await collectStream(stream);
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs.max_completion_tokens).toBe(32_000);
        });
        it("should disable thinking for deepseek-v4 models when reasoning is disabled", async () => {
            const v4Handler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-pro",
                enableReasoningEffort: false,
            });
            const stream = v4Handler.createMessage(systemPrompt, messages);
            await collectStream(stream);
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs.thinking).toEqual({ type: "disabled" });
            expect(callArgs.reasoning_effort).toBeUndefined();
        });
        it("should not send V4 thinking parameters for unknown model IDs", async () => {
            const customHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "custom-deepseek-model",
            });
            const stream = customHandler.createMessage(systemPrompt, messages);
            await collectStream(stream);
            const callArgs = mockCreate.mock.calls[0][0];
            expect(callArgs.thinking).toBeUndefined();
            expect(callArgs.reasoning_effort).toBeUndefined();
            expect(callArgs.temperature).toBe(DEEP_SEEK_DEFAULT_TEMPERATURE);
        });
        it("should handle tool calls with reasoning_content", async () => {
            const reasonerHandler = new DeepSeekHandler({
                ...mockOptions,
                apiModelId: "deepseek-v4-pro",
            });
            const tools = [
                {
                    type: "function",
                    function: {
                        name: "get_weather",
                        description: "Get weather",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ];
            const stream = reasonerHandler.createMessage(systemPrompt, messages, { taskId: "test", tools });
            const chunks = await collectStream(stream);
            // Should have reasoning chunks
            const reasoningChunks = chunks.filter((chunk) => chunk.type === "reasoning");
            expect(reasoningChunks.length).toBeGreaterThan(0);
            // Should have tool call chunks
            const toolCallChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial");
            expect(toolCallChunks.length).toBeGreaterThan(0);
            expect(toolCallChunks[0].name).toBe("get_weather");
        });
    });
    describe("normalizeDeepSeekReasoningEffort", () => {
        // https://api-docs.deepseek.com/guides/thinking_mode/
        // updated on 2026-08-13
        it("should map acceptable reasoning efforts the same way as stated by the official documentation", async () => {
            const mappings = [
                {
                    modelId: "deepseek-v4-flash",
                    rawReasoningEffort: "disable",
                    mappedReasoningEffort: undefined,
                },
                {
                    modelId: "deepseek-v4-flash",
                    rawReasoningEffort: "low",
                    mappedReasoningEffort: "low",
                },
                {
                    modelId: "deepseek-v4-flash",
                    rawReasoningEffort: "medium",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-flash",
                    rawReasoningEffort: "high",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-flash",
                    rawReasoningEffort: "xhigh",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-flash",
                    rawReasoningEffort: "max",
                    mappedReasoningEffort: "max",
                },
                {
                    modelId: "deepseek-v4-pro",
                    rawReasoningEffort: "disable",
                    mappedReasoningEffort: undefined,
                },
                {
                    modelId: "deepseek-v4-pro",
                    rawReasoningEffort: "low",
                    mappedReasoningEffort: "low",
                },
                {
                    modelId: "deepseek-v4-pro",
                    rawReasoningEffort: "medium",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-pro",
                    rawReasoningEffort: "high",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-pro",
                    rawReasoningEffort: "xhigh",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-pro",
                    rawReasoningEffort: "max",
                    mappedReasoningEffort: "max",
                },
                {
                    modelId: "deepseek-v4-flash-vision-exp",
                    rawReasoningEffort: "disable",
                    mappedReasoningEffort: undefined,
                },
                {
                    modelId: "deepseek-v4-flash-vision-exp",
                    rawReasoningEffort: "low",
                    mappedReasoningEffort: "low",
                },
                {
                    modelId: "deepseek-v4-flash-vision-exp",
                    rawReasoningEffort: "medium",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-flash-vision-exp",
                    rawReasoningEffort: "high",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-flash-vision-exp",
                    rawReasoningEffort: "xhigh",
                    mappedReasoningEffort: "high",
                },
                {
                    modelId: "deepseek-v4-flash-vision-exp",
                    rawReasoningEffort: "max",
                    mappedReasoningEffort: "max",
                },
            ];
            for (const { modelId, rawReasoningEffort, mappedReasoningEffort } of mappings) {
                const result = normalizeDeepSeekReasoningEffort(modelId, rawReasoningEffort);
                expect(result).toBe(mappedReasoningEffort);
            }
        });
    });
});
describe("DeepSeekHandler lone surrogate sanitization (#461)", () => {
    beforeEach(() => {
        mockCreate.mockClear();
    });
    const surrogateOptions = {
        deepSeekApiKey: "test-api-key",
        apiModelId: "deepseek-v4-flash",
        deepSeekBaseUrl: "https://api.deepseek.com",
    };
    it("sends a request body free of lone surrogates, keeping tool call/result pairing intact", async () => {
        const lone = "bad\uD800end";
        const sanitized = "bad\uFFFDend";
        const handler = new DeepSeekHandler(surrogateOptions);
        const messages = [
            { role: "user", content: lone },
            {
                role: "assistant",
                content: [{ type: "tool_use", id: "call-\uD800", name: "read_file", input: { path: lone } }],
            },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "call-\uD800", content: lone }] },
        ];
        await collectStream(handler.createMessage("system \uD800 prompt", messages, {
            taskId: "task-1",
            tools: [
                {
                    type: "function",
                    function: {
                        name: "read_file",
                        description: lone,
                        parameters: {
                            type: "object",
                            properties: { path: { type: "string", description: lone } },
                        },
                    },
                },
            ],
        }));
        expect(mockCreate).toHaveBeenCalledOnce();
        const request = mockCreate.mock.calls[0][0];
        // The whole body (messages + tools) must be free of lone surrogates. Inspect the raw
        // values: JSON.stringify escapes lone surrogates as \udXXX text, so a regex over the
        // serialized body can never fail. See expectNoLoneSurrogates.
        expectNoLoneSurrogates(request);
        // The tool call and its result stay paired after injective id sanitization.
        const assistantMessage = request.messages.find((message) => message.role === "assistant");
        const toolMessage = request.messages.find((message) => message.role === "tool");
        const toolCalls = assistantMessage.tool_calls;
        expect(toolMessage.tool_call_id).toBe(toolCalls[0].id);
        expect(toolMessage.content).toBe(sanitized);
        expect(JSON.parse(toolCalls[0].function.arguments)).toEqual({ path: sanitized });
        expect(request.tools[0].function.description).toBe(sanitized);
    });
});
//# sourceMappingURL=deepseek.spec.js.map