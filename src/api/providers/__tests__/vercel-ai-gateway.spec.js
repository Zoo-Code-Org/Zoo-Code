// npx vitest run src/api/providers/__tests__/vercel-ai-gateway.spec.ts
// Mock vscode first to avoid import errors
vitest.mock("vscode", () => ({
    workspace: {
        getConfiguration: () => ({
            get: (_key, defaultValue) => defaultValue,
        }),
    },
}));
import OpenAI from "openai";
import { VercelAiGatewayHandler } from "../vercel-ai-gateway";
import { makeApiHandlerOptions } from "../../../test-utils/api";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { clearAllMocks } from "../../../test-utils/reset";
import { vercelAiGatewayDefaultModelId, VERCEL_AI_GATEWAY_DEFAULT_TEMPERATURE } from "@roo-code/types";
// Mock dependencies
vitest.mock("openai");
vitest.mock("delay", () => ({
    default: vitest.fn(function () {
        return Promise.resolve();
    }),
}));
vitest.mock("../fetchers/modelCache", () => ({
    getModels: vitest.fn().mockImplementation(function () {
        return Promise.resolve({
            "anthropic/claude-sonnet-4": {
                maxTokens: 64000,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: "Claude Sonnet 4",
            },
            "anthropic/claude-fable-5": {
                maxTokens: 128000,
                contextWindow: 1000000,
                supportsImages: true,
                supportsPromptCache: true,
                supportsTemperature: false,
                inputPrice: 10,
                outputPrice: 50,
                cacheWritesPrice: 12.5,
                cacheReadsPrice: 1,
                description: "Claude Fable 5",
            },
            "anthropic/claude-fable-5.1": {
                maxTokens: 128000,
                contextWindow: 1000000,
                supportsImages: true,
                supportsPromptCache: true,
                supportsTemperature: false,
                inputPrice: 10,
                outputPrice: 50,
                cacheWritesPrice: 12.5,
                cacheReadsPrice: 0.25,
                description: "Claude Fable 5.1",
            },
            "anthropic/claude-sonnet-5": {
                maxTokens: 128000,
                contextWindow: 1000000,
                supportsImages: true,
                supportsPromptCache: true,
                supportsTemperature: false,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: "Claude Sonnet 5",
            },
            "anthropic/claude-opus-5": {
                maxTokens: 128000,
                contextWindow: 1000000,
                supportsImages: true,
                supportsPromptCache: true,
                supportsTemperature: false,
                inputPrice: 5,
                outputPrice: 25,
                cacheWritesPrice: 6.25,
                cacheReadsPrice: 0.5,
                description: "Claude Opus 5",
            },
            "anthropic/claude-3.5-haiku": {
                maxTokens: 32000,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 1,
                outputPrice: 5,
                cacheWritesPrice: 1.25,
                cacheReadsPrice: 0.1,
                description: "Claude 3.5 Haiku",
            },
            // The real gateway catalog never sets `promptCacheTtlSupport`, so this row
            // exists only to inject the capability the accept path needs. It is kept
            // separate from the shared haiku row so the reject-path test keeps a model
            // with no TTL capability.
            "anthropic/claude-3.5-sonnet": {
                maxTokens: 8192,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                promptCacheTtlSupport: ["1h"],
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: "Claude 3.5 Sonnet",
            },
            "openai/gpt-4o": {
                maxTokens: 16000,
                contextWindow: 128000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 2.5,
                outputPrice: 10,
                cacheWritesPrice: 3.125,
                cacheReadsPrice: 0.25,
                description: "GPT-4o",
            },
            "openai/gpt-6-astra": {
                maxTokens: 128000,
                contextWindow: 1050000,
                supportsImages: true,
                supportsPromptCache: true,
                supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "medium",
                supportsTemperature: false,
            },
        });
    }),
    refreshModels: vitest.fn(async (options, handler) => {
        const { getModels } = await import("../fetchers/modelCache");
        return getModels(options, handler);
    }),
    getModelsFromCache: vitest.fn().mockReturnValue(undefined),
}));
vitest.mock("../../transform/caching/vercel-ai-gateway", () => ({
    addCacheBreakpoints: vitest.fn(),
}));
const mockCreate = vitest.fn();
const mockConstructor = vitest.fn();
OpenAI.mockImplementation(function () {
    return {
        chat: {
            completions: {
                create: mockCreate,
            },
        },
    };
});
OpenAI.mockImplementation = mockConstructor.mockReturnValue({
    chat: {
        completions: {
            create: mockCreate,
        },
    },
});
describe("VercelAiGatewayHandler", () => {
    const mockOptions = makeApiHandlerOptions({
        vercelAiGatewayApiKey: "test-key",
        vercelAiGatewayModelId: "anthropic/claude-sonnet-4",
    });
    beforeEach(() => {
        clearAllMocks();
        mockCreate.mockClear();
        mockConstructor.mockClear();
    });
    it("initializes with correct options", () => {
        const handler = new VercelAiGatewayHandler(mockOptions);
        expect(handler).toBeInstanceOf(VercelAiGatewayHandler);
        expect(OpenAI).toHaveBeenCalledWith({
            baseURL: "https://ai-gateway.vercel.sh/v1",
            apiKey: mockOptions.vercelAiGatewayApiKey,
            defaultHeaders: expect.objectContaining({
                "HTTP-Referer": "https://github.com/Zoo-Code-Org/Zoo-Code",
                "X-Title": "Zoo Code",
                "User-Agent": expect.stringContaining("ZooCode/"),
            }),
            timeout: expect.any(Number),
        });
    });
    describe("fetchModel", () => {
        it("returns correct model info when options are provided", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const result = await handler.fetchModel();
            expect(result.id).toBe(mockOptions.vercelAiGatewayModelId);
            expect(result.info.maxTokens).toBe(64000);
            expect(result.info.contextWindow).toBe(200000);
            expect(result.info.supportsImages).toBe(true);
            expect(result.info.supportsPromptCache).toBe(true);
        });
        it("returns default model info when options are not provided", async () => {
            const handler = new VercelAiGatewayHandler({});
            const result = await handler.fetchModel();
            expect(result.id).toBe(vercelAiGatewayDefaultModelId);
            expect(result.info.supportsPromptCache).toBe(true);
        });
        it("uses vercel ai gateway default model when no model specified", async () => {
            const handler = new VercelAiGatewayHandler({ vercelAiGatewayApiKey: "test-key" });
            const result = await handler.fetchModel();
            expect(result.id).toBe("anthropic/claude-sonnet-4");
        });
    });
    describe("createMessage", () => {
        beforeEach(() => {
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
                        cache_creation_input_tokens: 2,
                        prompt_tokens_details: {
                            cached_tokens: 3,
                        },
                        cost: 0.005,
                    },
                },
            ]));
        });
        it("streams text content correctly", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const systemPrompt = "You are a helpful assistant.";
            const messages = [{ role: "user", content: "Hello" }];
            const stream = handler.createMessage(systemPrompt, messages);
            const chunks = await collectStream(stream);
            expect(chunks).toHaveLength(2);
            expect(chunks[0]).toEqual({
                type: "text",
                text: "Test response",
            });
            expect(chunks[1]).toEqual({
                type: "usage",
                inputTokens: 10,
                outputTokens: 5,
                cacheWriteTokens: 2,
                cacheReadTokens: 3,
                totalCost: 0.005,
            });
        });
        it("throws the upstream reason when an in-stream error chunk is received", async () => {
            mockCreate.mockImplementation(async () => asyncStreamFrom([
                {
                    error: {
                        message: "Too many requests, please wait before trying again",
                        code: 429,
                    },
                },
            ]));
            const handler = new VercelAiGatewayHandler(mockOptions);
            const stream = handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]);
            await expect(async () => {
                await collectStream(stream);
            }).rejects.toThrow("Too many requests, please wait before trying again");
        });
        it("throws a default message when an in-stream error chunk has no message", async () => {
            mockCreate.mockImplementation(async () => asyncStreamFrom([{ error: {} }]));
            const handler = new VercelAiGatewayHandler(mockOptions);
            const stream = handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]);
            await expect(async () => {
                await collectStream(stream);
            }).rejects.toThrow("Vercel AI Gateway stream error");
        });
        it("uses correct temperature from options", async () => {
            const customTemp = 0.5;
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                modelTemperature: customTemp,
            }));
            const systemPrompt = "You are a helpful assistant.";
            const messages = [{ role: "user", content: "Hello" }];
            await handler.createMessage(systemPrompt, messages).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                temperature: customTemp,
            }));
        });
        it("uses default temperature when none provided", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const systemPrompt = "You are a helpful assistant.";
            const messages = [{ role: "user", content: "Hello" }];
            await handler.createMessage(systemPrompt, messages).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                temperature: VERCEL_AI_GATEWAY_DEFAULT_TEMPERATURE,
            }));
        });
        it("omits temperature for Claude Fable 5", async () => {
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-fable-5",
            }));
            await handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "anthropic/claude-fable-5",
                temperature: undefined,
                max_completion_tokens: 128000,
            }));
        });
        it("omits temperature for Claude Fable 5.1", async () => {
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-fable-5.1",
            }));
            await collectStream(handler.createMessage("system prompt", [{ role: "user", content: "test" }]));
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "anthropic/claude-fable-5.1",
                temperature: undefined,
            }));
        });
        it("omits temperature for Claude Sonnet 5", async () => {
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-sonnet-5",
            }));
            await handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]).next();
            // Assert directly on the extracted call arg. `objectContaining({
            // temperature: undefined })` passes whether temperature is explicitly
            // undefined or simply absent, so it wouldn't catch a regression where the
            // handler stops consulting supportsTemperature.
            const call = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][0];
            expect(call.model).toBe("anthropic/claude-sonnet-5");
            expect(call.temperature).toBeUndefined();
            expect(call.max_completion_tokens).toBe(128000);
        });
        it("omits temperature for Claude Opus 5", async () => {
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-opus-5",
            }));
            await handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]).next();
            // Assert directly on the extracted call arg. `objectContaining({
            // temperature: undefined })` passes whether temperature is explicitly
            // undefined or simply absent, so it wouldn't catch a regression where the
            // handler stops consulting supportsTemperature.
            const call = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][0];
            expect(call.model).toBe("anthropic/claude-opus-5");
            expect(call.temperature).toBeUndefined();
            expect(call.max_completion_tokens).toBe(128000);
        });
        it.each([
            ["max", "max"],
            ["none", "medium"],
        ])("uses safe Astra request parameters for %s reasoning", async (reasoningEffort, expectedEffort) => {
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "openai/gpt-6-astra",
                modelTemperature: 0.7,
                reasoningEffort,
            }));
            await handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]).next();
            const call = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][0];
            expect(call).toMatchObject({
                model: "openai/gpt-6-astra",
                max_completion_tokens: 128000,
                reasoning_effort: expectedEffort,
            });
            expect(call.temperature).toBeUndefined();
        });
        it("adds cache breakpoints for supported models", async () => {
            const { addCacheBreakpoints } = await import("../../transform/caching/vercel-ai-gateway");
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-3.5-haiku",
            }));
            const systemPrompt = "You are a helpful assistant.";
            const messages = [{ role: "user", content: "Hello" }];
            await handler.createMessage(systemPrompt, messages).next();
            expect(addCacheBreakpoints).toHaveBeenCalled();
        });
        it("does not emit a ttl for a gateway model with no TTL capability", async () => {
            // The gateway catalog is fetched at runtime and carries no TTL capability,
            // so a 1h knob must fail closed (ADR-0006 I2).
            const { addCacheBreakpoints } = await import("../../transform/caching/vercel-ai-gateway");
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-3.5-haiku",
                promptCacheTtl: "1h",
            }));
            await handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]).next();
            // `addCacheBreakpoints` is file-mocked, so the request body never receives
            // `cache_control` and `JSON.stringify(mockCreate...)` cannot see the TTL.
            // The TTL only exists as the third argument to the mocked call.
            expect(addCacheBreakpoints).toHaveBeenCalled();
            const lastCall = vitest.mocked(addCacheBreakpoints).mock.calls.at(-1);
            expect(lastCall).toBeDefined();
            expect(lastCall[2]).toBeUndefined();
        });
        it("passes the resolved ttl for a gateway model with 1h TTL capability", async () => {
            // The runtime catalog never sets `promptCacheTtlSupport`, so the accept path is
            // only reachable with an injected capability. The dedicated catalog row keeps
            // the reject-path model capability-free.
            const { addCacheBreakpoints } = await import("../../transform/caching/vercel-ai-gateway");
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-3.5-sonnet",
                promptCacheTtl: "1h",
            }));
            await handler.createMessage("You are a helpful assistant.", [{ role: "user", content: "Hello" }]).next();
            expect(vitest.mocked(addCacheBreakpoints).mock.calls.at(-1)[2]).toBe("1h");
        });
        it("sets correct max_completion_tokens", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const systemPrompt = "You are a helpful assistant.";
            const messages = [{ role: "user", content: "Hello" }];
            await handler.createMessage(systemPrompt, messages).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                max_completion_tokens: 64000, // max tokens for sonnet 4
            }));
        });
        it("handles usage info correctly with all Vercel AI Gateway specific fields", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const systemPrompt = "You are a helpful assistant.";
            const messages = [{ role: "user", content: "Hello" }];
            const stream = handler.createMessage(systemPrompt, messages);
            const chunks = await collectStream(stream);
            const usageChunk = chunks.find((chunk) => chunk.type === "usage");
            expect(usageChunk).toEqual({
                type: "usage",
                inputTokens: 10,
                outputTokens: 5,
                cacheWriteTokens: 2,
                cacheReadTokens: 3,
                totalCost: 0.005,
            });
        });
        describe("native tool calling", () => {
            const testTools = [
                {
                    type: "function",
                    function: {
                        name: "test_tool",
                        description: "A test tool",
                        parameters: {
                            type: "object",
                            properties: {
                                arg1: { type: "string" },
                            },
                            required: ["arg1"],
                        },
                    },
                },
            ];
            beforeEach(() => {
                mockCreate.mockImplementation(async () => asyncStreamFrom([
                    {
                        choices: [
                            {
                                delta: {},
                                index: 0,
                            },
                        ],
                    },
                ]));
            });
            it("should include tools when provided", async () => {
                const handler = new VercelAiGatewayHandler(mockOptions);
                const messageGenerator = handler.createMessage("test prompt", [], {
                    taskId: "test-task-id",
                    tools: testTools,
                });
                await messageGenerator.next();
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    tools: expect.arrayContaining([
                        expect.objectContaining({
                            type: "function",
                            function: expect.objectContaining({
                                name: "test_tool",
                            }),
                        }),
                    ]),
                }));
            });
            it("should include tool_choice when provided", async () => {
                const handler = new VercelAiGatewayHandler(mockOptions);
                const messageGenerator = handler.createMessage("test prompt", [], {
                    taskId: "test-task-id",
                    tools: testTools,
                    tool_choice: "auto",
                });
                await messageGenerator.next();
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    tool_choice: "auto",
                }));
            });
            it("should set parallel_tool_calls when parallelToolCalls is enabled", async () => {
                const handler = new VercelAiGatewayHandler(mockOptions);
                const messageGenerator = handler.createMessage("test prompt", [], {
                    taskId: "test-task-id",
                    tools: testTools,
                    parallelToolCalls: true,
                });
                await messageGenerator.next();
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    parallel_tool_calls: true,
                }));
            });
            it("should include parallel_tool_calls: true by default", async () => {
                const handler = new VercelAiGatewayHandler(mockOptions);
                const messageGenerator = handler.createMessage("test prompt", [], {
                    taskId: "test-task-id",
                    tools: testTools,
                });
                await messageGenerator.next();
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    tools: expect.any(Array),
                    parallel_tool_calls: true,
                }));
            });
            it("should yield tool_call_partial chunks when streaming tool calls", async () => {
                mockCreate.mockImplementation(async () => asyncStreamFrom([
                    {
                        choices: [
                            {
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: "call_123",
                                            function: {
                                                name: "test_tool",
                                                arguments: '{"arg1":',
                                            },
                                        },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                    {
                        choices: [
                            {
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            function: {
                                                arguments: '"value"}',
                                            },
                                        },
                                    ],
                                },
                                index: 0,
                            },
                        ],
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
                        },
                    },
                ]));
                const handler = new VercelAiGatewayHandler(mockOptions);
                const stream = handler.createMessage("test prompt", [], {
                    taskId: "test-task-id",
                    tools: testTools,
                });
                const chunks = await collectStream(stream);
                const toolCallChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial");
                expect(toolCallChunks).toHaveLength(2);
                expect(toolCallChunks[0]).toEqual({
                    type: "tool_call_partial",
                    index: 0,
                    id: "call_123",
                    name: "test_tool",
                    arguments: '{"arg1":',
                });
                expect(toolCallChunks[1]).toEqual({
                    type: "tool_call_partial",
                    index: 0,
                    id: undefined,
                    name: undefined,
                    arguments: '"value"}',
                });
            });
            it("should include stream_options with include_usage", async () => {
                const handler = new VercelAiGatewayHandler(mockOptions);
                const messageGenerator = handler.createMessage("test prompt", [], {
                    taskId: "test-task-id",
                });
                await messageGenerator.next();
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    stream_options: { include_usage: true },
                }));
            });
        });
    });
    describe("completePrompt", () => {
        beforeEach(() => {
            mockCreate.mockImplementation(async () => ({
                choices: [
                    {
                        message: { role: "assistant", content: "Test completion response" },
                        finish_reason: "stop",
                        index: 0,
                    },
                ],
                usage: {
                    prompt_tokens: 8,
                    completion_tokens: 4,
                    total_tokens: 12,
                },
            }));
        });
        it("completes prompt correctly", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const prompt = "Complete this: Hello";
            const result = await handler.completePrompt(prompt);
            expect(result).toBe("Test completion response");
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "anthropic/claude-sonnet-4",
                messages: [{ role: "user", content: prompt }],
                stream: false,
                temperature: VERCEL_AI_GATEWAY_DEFAULT_TEMPERATURE,
                max_completion_tokens: 64000,
            }));
        });
        it("uses custom temperature for completion", async () => {
            const customTemp = 0.8;
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                modelTemperature: customTemp,
            }));
            await handler.completePrompt("Test prompt");
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                temperature: customTemp,
            }));
        });
        it("handles completion errors correctly", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            const errorMessage = "API error";
            mockCreate.mockImplementation(function () {
                throw new Error(errorMessage);
            });
            await expect(handler.completePrompt("Test")).rejects.toThrow(`Vercel AI Gateway completion error: ${errorMessage}`);
        });
        it("returns empty string when no content in response", async () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            mockCreate.mockImplementation(async () => ({
                choices: [
                    {
                        message: { role: "assistant", content: null },
                        finish_reason: "stop",
                        index: 0,
                    },
                ],
            }));
            const result = await handler.completePrompt("Test");
            expect(result).toBe("");
        });
    });
    describe("temperature support", () => {
        it("applies temperature for supported models", async () => {
            const handler = new VercelAiGatewayHandler(makeApiHandlerOptions({
                ...mockOptions,
                vercelAiGatewayModelId: "anthropic/claude-sonnet-4",
                modelTemperature: 0.9,
            }));
            await handler.completePrompt("Test");
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                temperature: 0.9,
            }));
        });
    });
    describe("model catalog", () => {
        it("reports its cache scope", () => {
            const handler = new VercelAiGatewayHandler(mockOptions);
            expect(handler.getModelCacheScope()).toEqual({ urlScoped: false, keyScoped: false, authScoped: false });
        });
    });
});
//# sourceMappingURL=vercel-ai-gateway.spec.js.map