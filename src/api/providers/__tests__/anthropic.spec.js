// npx vitest run src/api/providers/__tests__/anthropic.spec.ts
import { AnthropicHandler } from "../anthropic";
import { MAX_TIMEOUT_MS } from "../utils/abort-signal";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { clearAllMocks } from "../../../test-utils/reset";
import { calculateApiCostAnthropic } from "../../../shared/cost";
// Mock TelemetryService
vitest.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: vitest.fn(),
        },
    },
}));
const mockCreate = vitest.fn();
vitest.mock("@anthropic-ai/sdk", () => {
    const mockAnthropicConstructor = vitest.fn().mockImplementation(function () {
        return {
            messages: {
                create: mockCreate.mockImplementation(async (options) => {
                    if (!options.stream) {
                        return {
                            id: "test-completion",
                            content: [{ type: "text", text: "Test response" }],
                            role: "assistant",
                            model: options.model,
                            usage: {
                                input_tokens: 10,
                                output_tokens: 5,
                            },
                        };
                    }
                    return asyncStreamFrom([
                        {
                            type: "message_start",
                            message: {
                                usage: {
                                    input_tokens: 100,
                                    output_tokens: 50,
                                    cache_creation_input_tokens: 20,
                                    cache_read_input_tokens: 10,
                                },
                            },
                        },
                        {
                            type: "content_block_start",
                            index: 0,
                            content_block: {
                                type: "text",
                                text: "Hello",
                            },
                        },
                        {
                            type: "content_block_delta",
                            delta: {
                                type: "text_delta",
                                text: " world",
                            },
                        },
                    ]);
                }),
            },
        };
    });
    return {
        Anthropic: mockAnthropicConstructor,
    };
});
// Import after mock
import { Anthropic } from "@anthropic-ai/sdk";
const mockAnthropicConstructor = vitest.mocked(Anthropic);
describe("AnthropicHandler", () => {
    let handler;
    let mockOptions;
    beforeEach(() => {
        mockOptions = {
            apiKey: "test-api-key",
            apiModelId: "claude-3-5-sonnet-20241022",
        };
        handler = new AnthropicHandler(mockOptions);
        clearAllMocks();
    });
    describe("constructor", () => {
        it("should initialize with provided options", () => {
            expect(handler).toBeInstanceOf(AnthropicHandler);
            expect(handler.getModel().id).toBe(mockOptions.apiModelId);
        });
        it("should initialize with undefined API key", () => {
            // The SDK will handle API key validation, so we just verify it initializes
            const handlerWithoutKey = new AnthropicHandler({
                ...mockOptions,
                apiKey: undefined,
            });
            expect(handlerWithoutKey).toBeInstanceOf(AnthropicHandler);
        });
        it("should use custom base URL if provided", () => {
            const customBaseUrl = "https://custom.anthropic.com";
            const handlerWithCustomUrl = new AnthropicHandler({
                ...mockOptions,
                anthropicBaseUrl: customBaseUrl,
            });
            expect(handlerWithCustomUrl).toBeInstanceOf(AnthropicHandler);
        });
        it("use apiKey for passing token if anthropicUseAuthToken is not set", () => {
            const handlerWithCustomUrl = new AnthropicHandler({
                ...mockOptions,
            });
            expect(handlerWithCustomUrl).toBeInstanceOf(AnthropicHandler);
            expect(mockAnthropicConstructor).toHaveBeenCalledTimes(1);
            expect(mockAnthropicConstructor.mock.calls[0][0].apiKey).toEqual("test-api-key");
            expect(mockAnthropicConstructor.mock.calls[0][0].authToken).toBeUndefined();
        });
        it("use apiKey for passing token if anthropicUseAuthToken is set but custom base URL is not given", () => {
            const handlerWithCustomUrl = new AnthropicHandler({
                ...mockOptions,
                anthropicUseAuthToken: true,
            });
            expect(handlerWithCustomUrl).toBeInstanceOf(AnthropicHandler);
            expect(mockAnthropicConstructor).toHaveBeenCalledTimes(1);
            expect(mockAnthropicConstructor.mock.calls[0][0].apiKey).toEqual("test-api-key");
            expect(mockAnthropicConstructor.mock.calls[0][0].authToken).toBeUndefined();
        });
        it("use authToken for passing token if both of anthropicBaseUrl and anthropicUseAuthToken are set", () => {
            const customBaseUrl = "https://custom.anthropic.com";
            const handlerWithCustomUrl = new AnthropicHandler({
                ...mockOptions,
                anthropicBaseUrl: customBaseUrl,
                anthropicUseAuthToken: true,
            });
            expect(handlerWithCustomUrl).toBeInstanceOf(AnthropicHandler);
            expect(mockAnthropicConstructor).toHaveBeenCalledTimes(1);
            expect(mockAnthropicConstructor.mock.calls[0][0].authToken).toEqual("test-api-key");
            expect(mockAnthropicConstructor.mock.calls[0][0].apiKey).toBeUndefined();
        });
    });
    describe("createMessage", () => {
        const systemPrompt = "You are a helpful assistant.";
        it("should handle prompt caching for supported models", async () => {
            const stream = handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "First message" }],
                },
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Response" }],
                },
                {
                    role: "user",
                    content: [{ type: "text", text: "Second message" }],
                },
            ]);
            const chunks = await collectStream(stream);
            // Verify usage information
            const usageChunk = chunks.find((chunk) => chunk.type === "usage");
            expect(usageChunk).toBeDefined();
            expect(usageChunk?.inputTokens).toBe(100);
            expect(usageChunk?.outputTokens).toBe(50);
            expect(usageChunk?.cacheWriteTokens).toBe(20);
            expect(usageChunk?.cacheReadTokens).toBe(10);
            // Verify text content
            const textChunks = chunks.filter((chunk) => chunk.type === "text");
            expect(textChunks).toHaveLength(2);
            expect(textChunks[0].text).toBe("Hello");
            expect(textChunks[1].text).toBe(" world");
            // Verify API
            expect(mockCreate).toHaveBeenCalled();
        });
        it("should adopt the cumulative message_delta output tokens for the final totalCost", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 1,
                        },
                    },
                },
                {
                    type: "message_delta",
                    delta: { type: "stop_reason", stop_reason: "end_turn" },
                    usage: { output_tokens: 500 },
                },
                {
                    // A delta without a usable count (e.g. 0) must keep the
                    // previously adopted cumulative value.
                    type: "message_delta",
                    delta: { type: "stop_reason", stop_reason: "end_turn" },
                    usage: { output_tokens: 0 },
                },
                {
                    type: "message_stop",
                },
            ]));
            const stream = handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            const chunks = await collectStream(stream);
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage" && chunk.totalCost !== undefined);
            expect(usageChunks).toHaveLength(1);
            const { info } = handler.getModel();
            expect(usageChunks[0]?.totalCost).toBe(calculateApiCostAnthropic(info, 100, 500).totalCost);
            expect(usageChunks[0]?.totalCost).not.toBe(calculateApiCostAnthropic(info, 100, 1).totalCost);
        });
        describe("prompt cache TTL", () => {
            const threeTurnMessages = () => [
                { role: "user", content: [{ type: "text", text: "First message" }] },
                { role: "assistant", content: [{ type: "text", text: "Response" }] },
                { role: "user", content: [{ type: "text", text: "Second message" }] },
            ];
            /** Every cache_control object in the serialized request body. */
            const requestCacheControls = () => {
                const body = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
                const serialized = JSON.parse(JSON.stringify(body));
                const found = [];
                const walk = (node) => {
                    if (Array.isArray(node)) {
                        node.forEach(walk);
                        return;
                    }
                    if (node && typeof node === "object") {
                        for (const [key, child] of Object.entries(node)) {
                            if (key === "cache_control" && child && typeof child === "object") {
                                found.push(child);
                            }
                            walk(child);
                        }
                    }
                };
                walk(serialized);
                return found;
            };
            it("emits no ttl key when the knob is unset", async () => {
                await collectStream(handler.createMessage(systemPrompt, threeTurnMessages()));
                const body = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
                expect(JSON.stringify(body)).not.toContain("ttl");
                const controls = requestCacheControls();
                expect(controls).toHaveLength(3);
                expect(controls.every((control) => control.ttl === undefined)).toBe(true);
            });
            it("carries ttl 1h on all three marker sites when the knob is 1h", async () => {
                const ttlHandler = new AnthropicHandler({
                    ...mockOptions,
                    promptCacheTtl: "1h",
                });
                await collectStream(ttlHandler.createMessage(systemPrompt, threeTurnMessages()));
                // System + last two user messages: a single missed site would show up
                // here as a mixed-TTL request (ADR-0006 I4).
                const controls = requestCacheControls();
                expect(controls).toHaveLength(3);
                expect(controls.every((control) => control.ttl === "1h")).toBe(true);
                expect(new Set(controls.map((control) => control.ttl))).toEqual(new Set(["1h"]));
            });
            it("emits no ttl key for an explicit 5m knob", async () => {
                const fiveMinuteHandler = new AnthropicHandler({
                    ...mockOptions,
                    promptCacheTtl: "5m",
                });
                await collectStream(fiveMinuteHandler.createMessage(systemPrompt, threeTurnMessages()));
                const body = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
                expect(JSON.stringify(body)).not.toContain("ttl");
            });
        });
        it("should include 1M context beta header for Claude Sonnet 4.6 when enabled", async () => {
            const sonnet46Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-6",
                anthropicBeta1MContext: true,
            });
            const stream = sonnet46Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("context-1m-2025-08-07");
        });
        it("should not require the 1M context beta header for Claude Opus 4.7", async () => {
            const opus47Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                anthropicBeta1MContext: true,
            });
            const stream = opus47Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
            expect(requestOptions?.headers?.["anthropic-beta"]).not.toContain("context-1m-2025-08-07");
        });
        it("should use adaptive thinking for Claude Opus 4.7 when reasoning is enabled", async () => {
            const opus47Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                enableReasoningEffort: true,
            });
            const stream = opus47Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.max_tokens).toBe(16384);
        });
        it("should omit thinking for Claude Opus 4.7 when reasoning is disabled", async () => {
            const opus47Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                enableReasoningEffort: false,
            });
            const stream = opus47Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.thinking).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(8192);
        });
        it("should preserve custom maxTokens for Claude Opus 4.7 when reasoning is enabled", async () => {
            const opus47Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = opus47Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.max_tokens).toBe(32768);
        });
        it("should not require the 1M context beta header for Claude Opus 4.8", async () => {
            const opus48Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-8",
                anthropicBeta1MContext: true,
            });
            const stream = opus48Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
            expect(requestOptions?.headers?.["anthropic-beta"]).not.toContain("context-1m-2025-08-07");
        });
        it("should use adaptive thinking for Claude Opus 4.8 when reasoning is enabled", async () => {
            const opus48Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-8",
                enableReasoningEffort: true,
            });
            const stream = opus48Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.max_tokens).toBe(16384);
        });
        it("should omit thinking for Claude Opus 4.8 when reasoning is disabled", async () => {
            const opus48Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-8",
                enableReasoningEffort: false,
            });
            const stream = opus48Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.thinking).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(8192);
        });
        it("should preserve custom maxTokens for Claude Opus 4.8 when reasoning is enabled", async () => {
            const opus48Handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-8",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = opus48Handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.max_tokens).toBe(32768);
        });
        it("should use adaptive thinking for Claude Fable 5 when reasoning is enabled", async () => {
            const fableHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = fableHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(32768);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it("should use adaptive thinking for Claude Fable 5.1 when reasoning is enabled", async () => {
            const fableHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5-1",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = fableHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(32768);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it("should use adaptive thinking for Claude Sonnet 5 when reasoning is enabled", async () => {
            const sonnetHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = sonnetHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(32768);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it.each([true, false, undefined])("maps Sonnet 5.5 reasoning selection %s", async (enableReasoningEffort) => {
            const sonnetHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-5",
                enableReasoningEffort,
            });
            const stream = sonnetHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual(enableReasoningEffort ? { type: "adaptive", display: "summarized" } : { type: "between_tools" });
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(128_000);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it("should use adaptive thinking for Claude Opus 5 when reasoning is enabled", async () => {
            const opusHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-5",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = opusHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(32768);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it("should use adaptive thinking for Claude Opus 5.5 when reasoning is enabled", async () => {
            const opusHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-5-5",
                enableReasoningEffort: true,
            });
            const stream = opusHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(128_000);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it("should use adaptive thinking for Claude Haiku 5.5 when reasoning is enabled", async () => {
            const haikuHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-haiku-5-5",
                enableReasoningEffort: true,
                modelMaxTokens: 32768,
            });
            const stream = haikuHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
            expect(requestBody?.thinking).not.toHaveProperty("budget_tokens");
            expect(requestBody?.temperature).toBeUndefined();
            expect(requestBody?.max_tokens).toBe(32768);
            expect(requestOptions?.headers?.["anthropic-beta"]).toContain("prompt-caching-2024-07-31");
        });
        it("should send the custom model ID as-is and use adaptive thinking for a custom Sonnet-5-family model", async () => {
            const customHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-bf",
                enableReasoningEffort: true,
            });
            const stream = customHandler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                },
            ]);
            await collectStream(stream);
            const requestBody = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            expect(requestBody?.model).toBe("claude-sonnet-5-bf");
            expect(requestBody?.thinking).toEqual({ type: "adaptive", display: "summarized" });
        });
        it("should surface thinking_tokens from output_tokens_details in usage chunks", async () => {
            // Adaptive models report reasoning tokens inside
            // `output_tokens_details.thinking_tokens` (message_start snapshot is
            // typically absent; message_delta carries the final decomposition).
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 50,
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "text",
                        text: "Hello",
                    },
                },
                {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                        type: "text_delta",
                        text: " world",
                    },
                },
                {
                    type: "message_delta",
                    usage: {
                        output_tokens: 200,
                        output_tokens_details: {
                            thinking_tokens: 150,
                        },
                    },
                    delta: {
                        stop_reason: "end_turn",
                        stop_sequence: null,
                    },
                },
            ]));
            const adaptiveHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                enableReasoningEffort: true,
            });
            const stream = adaptiveHandler.createMessage("prompt", [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hi" }],
                },
            ]);
            const chunks = await collectStream(stream);
            // message_start snapshot carries no thinking decomposition
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            const startUsage = usageChunks.find((chunk) => chunk.inputTokens > 0);
            expect(startUsage).toBeDefined();
            // Property absence, not just undefined: toEqual ignores own properties
            // whose value is undefined, so a regression that adds
            // `reasoningTokens: undefined` must fail this assertion.
            expect(startUsage).not.toHaveProperty("reasoningTokens");
            // message_delta surfaces the final reasoning token count
            const deltaUsage = usageChunks.find((chunk) => chunk.inputTokens === 0);
            expect(deltaUsage).toBeDefined();
            expect(deltaUsage?.outputTokens).toBe(200);
            expect(deltaUsage?.reasoningTokens).toBe(150);
        });
        it("should surface numeric thinking_tokens from the message_start usage snapshot", async () => {
            // Some surfaces report the thinking decomposition as early as the
            // message_start snapshot; assert the snapshot usage chunk surfaces
            // reasoningTokens, and that a message_delta without
            // output_tokens_details omits it.
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 10,
                            output_tokens_details: {
                                thinking_tokens: 5,
                            },
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "text",
                        text: "Hello",
                    },
                },
                {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                        type: "text_delta",
                        text: " world",
                    },
                },
                {
                    type: "message_delta",
                    usage: {
                        output_tokens: 200,
                    },
                    delta: {
                        stop_reason: "end_turn",
                        stop_sequence: null,
                    },
                },
            ]));
            const adaptiveHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                enableReasoningEffort: true,
            });
            const stream = adaptiveHandler.createMessage("prompt", [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hi" }],
                },
            ]);
            const chunks = await collectStream(stream);
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            // message_start snapshot surfaces the reported thinking decomposition
            const startUsage = usageChunks.find((chunk) => chunk.inputTokens > 0);
            expect(startUsage).toBeDefined();
            expect(startUsage?.reasoningTokens).toBe(5);
            // message_delta without output_tokens_details omits reasoningTokens
            const deltaUsage = usageChunks.find((chunk) => chunk.inputTokens === 0);
            expect(deltaUsage).toBeDefined();
            expect(deltaUsage?.outputTokens).toBe(200);
            // Property absence, not just undefined (toEqual ignores undefined values).
            expect(deltaUsage).not.toHaveProperty("reasoningTokens");
        });
        it("should preserve a zero-valued thinking_tokens in message_start and message_delta usage chunks", async () => {
            // A zero-valued `thinking_tokens` is a valid numeric boundary (the
            // model skipped thinking this turn); both usage chunks must preserve
            // it as 0 rather than dropping it via a truthiness check.
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 10,
                            output_tokens_details: {
                                thinking_tokens: 0,
                            },
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "text",
                        text: "Hello",
                    },
                },
                {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                        type: "text_delta",
                        text: " world",
                    },
                },
                {
                    type: "message_delta",
                    usage: {
                        output_tokens: 200,
                        output_tokens_details: {
                            thinking_tokens: 0,
                        },
                    },
                    delta: {
                        stop_reason: "end_turn",
                        stop_sequence: null,
                    },
                },
            ]));
            const adaptiveHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
                enableReasoningEffort: true,
            });
            const stream = adaptiveHandler.createMessage("prompt", [
                {
                    role: "user",
                    content: [{ type: "text", text: "Hi" }],
                },
            ]);
            const chunks = await collectStream(stream);
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            // message_start snapshot preserves the zero-valued decomposition
            const startUsage = usageChunks.find((chunk) => chunk.inputTokens > 0);
            expect(startUsage).toBeDefined();
            expect(startUsage?.reasoningTokens).toBe(0);
            // message_delta preserves the zero-valued final decomposition
            const deltaUsage = usageChunks.find((chunk) => chunk.inputTokens === 0);
            expect(deltaUsage).toBeDefined();
            expect(deltaUsage?.outputTokens).toBe(200);
            expect(deltaUsage?.reasoningTokens).toBe(0);
        });
        it("should reject with AbortError when createMessage is called with an already-aborted signal", async () => {
            const abortedController = new AbortController();
            abortedController.abort();
            mockCreate.mockImplementation(async (_params, options) => {
                if (options?.signal?.aborted) {
                    const error = new Error("The operation was aborted");
                    error.name = "AbortError";
                    throw error;
                }
                return asyncStreamFrom([]);
            });
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: abortedController.signal }));
            await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" });
        });
        it("should abort the request when the external signal aborts mid-flight", async () => {
            const controller = new AbortController();
            mockCreate.mockImplementation((_params, options) => {
                return new Promise((_resolve, reject) => {
                    const signal = options?.signal;
                    if (!signal) {
                        return;
                    }
                    if (signal.aborted) {
                        const error = new Error("The operation was aborted");
                        error.name = "AbortError";
                        reject(error);
                        return;
                    }
                    signal.addEventListener("abort", () => {
                        const error = new Error("The operation was aborted");
                        error.name = "AbortError";
                        reject(error);
                    }, { once: true });
                });
            });
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const promise = stream.next();
            controller.abort();
            await expect(promise).rejects.toMatchObject({ name: "AbortError" });
        });
        it("should not pre-abort the bridged signal for a pending external signal", async () => {
            const controller = new AbortController();
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([]));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await collectStream(stream);
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestOptions?.signal?.aborted).toBe(false);
        });
        it("should register the external abort listener with the once option", async () => {
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([]));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await collectStream(stream);
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            // The listener is registered once so it detaches itself when the signal aborts.
            expect(addEventListenerSpy.mock.calls[0][2]).toEqual({ once: true });
        });
        it("should remove the external abort listener when the stream completes", async () => {
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vitest.spyOn(controller.signal, "removeEventListener");
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([]));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await collectStream(stream);
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const [event, listener] = addEventListenerSpy.mock.calls[0];
            expect(event).toBe("abort");
            // The same retained callback must be detached once the stream is done.
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("should remove the external abort listener when message creation fails", async () => {
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vitest.spyOn(controller.signal, "removeEventListener");
            mockCreate.mockRejectedValueOnce(new Error("Anthropic createMessage error"));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await expect(collectStream(stream)).rejects.toThrow("Anthropic createMessage error");
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const [event, listener] = addEventListenerSpy.mock.calls[0];
            expect(event).toBe("abort");
            // The same retained callback must be detached when creation fails.
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("should propagate the creation error when no external abort signal is provided", async () => {
            mockCreate.mockRejectedValueOnce(new Error("Anthropic createMessage error"));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            await expect(collectStream(stream)).rejects.toThrow("Anthropic createMessage error");
        });
        it("should remove the external abort listener when message creation fails for a non-cached model", async () => {
            const customHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-bf",
            });
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vitest.spyOn(controller.signal, "removeEventListener");
            mockCreate.mockRejectedValueOnce(new Error("Anthropic createMessage error"));
            const stream = customHandler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await expect(collectStream(stream)).rejects.toThrow("Anthropic createMessage error");
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const [event, listener] = addEventListenerSpy.mock.calls[0];
            expect(event).toBe("abort");
            // The same retained callback must be detached when creation fails.
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("should reject with AbortError when the external signal aborts a non-cached model mid-flight", async () => {
            const customHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-bf",
            });
            const controller = new AbortController();
            mockCreate.mockImplementation((_params, options) => {
                return new Promise((_resolve, reject) => {
                    const signal = options?.signal;
                    if (!signal) {
                        return;
                    }
                    if (signal.aborted) {
                        const error = new Error("The operation was aborted");
                        error.name = "AbortError";
                        reject(error);
                        return;
                    }
                    signal.addEventListener("abort", () => {
                        const error = new Error("The operation was aborted");
                        error.name = "AbortError";
                        reject(error);
                    }, { once: true });
                });
            });
            const stream = customHandler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const promise = stream.next();
            controller.abort();
            await expect(promise).rejects.toMatchObject({ name: "AbortError" });
            // The non-cached path must hand the bridged signal to the SDK.
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestOptions?.signal).toBeDefined();
            expect(requestOptions?.signal?.aborted).toBe(true);
        });
        it("should propagate the creation error for a non-cached model when no external abort signal is provided", async () => {
            const customHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-bf",
            });
            mockCreate.mockRejectedValueOnce(new Error("Anthropic createMessage error"));
            const stream = customHandler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            await expect(collectStream(stream)).rejects.toThrow("Anthropic createMessage error");
        });
        it("should join beta headers with a comma for the default model", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([]));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            await collectStream(stream);
            const requestOptions = mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
            expect(requestOptions?.headers?.["anthropic-beta"]).toBe("fine-grained-tool-streaming-2025-05-14,prompt-caching-2024-07-31");
        });
        it("should surface the 1h cache-write split from cache_creation", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                            cache_creation_input_tokens: 100_000,
                            cache_creation: {
                                ephemeral_5m_input_tokens: 40_000,
                                ephemeral_1h_input_tokens: 60_000,
                            },
                            cache_read_input_tokens: 0,
                        },
                    },
                },
            ]));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            const chunks = await collectStream(stream);
            const usageChunk = chunks.find((chunk) => chunk.type === "usage" && chunk.cacheWriteTokens !== undefined);
            expect(usageChunk?.cacheWriteTokens).toBe(100_000);
            expect(usageChunk?.cacheWrite1hTokens).toBe(60_000);
        });
        it("should leave the 1h split undefined when cache_creation is absent", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                            cache_creation_input_tokens: 20,
                            cache_read_input_tokens: 0,
                        },
                    },
                },
            ]));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            const chunks = await collectStream(stream);
            const usageChunk = chunks.find((chunk) => chunk.type === "usage" && chunk.cacheWriteTokens !== undefined);
            expect(usageChunk?.cacheWriteTokens).toBe(20);
            expect(usageChunk?.cacheWrite1hTokens).toBeUndefined();
        });
        it("should price a 1h write at the 1h rate in the final cost chunk", async () => {
            // claude-sonnet-4-5: input 3.0, cacheWritesPrice 3.75, cacheWritesPrice1h 6.0.
            const sonnetHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
            });
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 0,
                            output_tokens: 0,
                            cache_creation_input_tokens: 100_000,
                            cache_creation: {
                                ephemeral_5m_input_tokens: 0,
                                ephemeral_1h_input_tokens: 100_000,
                            },
                            cache_read_input_tokens: 0,
                        },
                    },
                },
            ]));
            const stream = sonnetHandler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            const chunks = await collectStream(stream);
            const costChunk = chunks.find((chunk) => chunk.type === "usage" && chunk.totalCost !== undefined);
            // 1h writes: (6.0 / 1_000_000) * 100_000 = 0.6
            // The pre-split behaviour charged the 5m rate: 0.375 (37.5% low).
            expect(costChunk?.totalCost).toBeCloseTo(0.6, 9);
            expect(costChunk?.totalCost).not.toBeCloseTo(0.375, 9);
        });
    });
    describe("completePrompt", () => {
        it("should complete prompt successfully", async () => {
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("Test response");
            expect(mockCreate).toHaveBeenCalledWith({
                model: mockOptions.apiModelId,
                messages: [{ role: "user", content: "Test prompt" }],
                max_tokens: 8192,
                temperature: 0,
                thinking: undefined,
                stream: false,
            }, undefined);
        });
        it("should handle API errors", async () => {
            mockCreate.mockRejectedValueOnce(new Error("Anthropic completion error: API Error"));
            await expect(handler.completePrompt("Test prompt")).rejects.toThrow("Anthropic completion error: API Error");
        });
        it("should handle non-text content", async () => {
            mockCreate.mockImplementationOnce(async () => ({
                content: [{ type: "image" }],
            }));
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should handle empty response", async () => {
            mockCreate.mockImplementationOnce(async () => ({
                content: [{ type: "text", text: "" }],
            }));
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should pass abort signal through to client", async () => {
            const controller = new AbortController();
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            expect(mockCreate).toHaveBeenCalledWith({
                model: mockOptions.apiModelId,
                messages: [{ role: "user", content: "test prompt" }],
                max_tokens: 8192,
                temperature: 0,
                thinking: undefined,
                stream: false,
            }, { signal: controller.signal });
        });
        it("should work without options (backward compatible)", async () => {
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
            expect(mockCreate).toHaveBeenCalledWith({
                model: mockOptions.apiModelId,
                messages: [{ role: "user", content: "test prompt" }],
                max_tokens: 8192,
                temperature: 0,
                thinking: undefined,
                stream: false,
            }, undefined);
        });
        it("should merge signal and timeout together", async () => {
            const controller = new AbortController();
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 10000 });
            expect(mockCreate).toHaveBeenCalledWith({
                model: mockOptions.apiModelId,
                messages: [{ role: "user", content: "test prompt" }],
                max_tokens: 8192,
                temperature: 0,
                thinking: undefined,
                stream: false,
            }, expect.objectContaining({ signal: controller.signal, timeout: 10000 }));
        });
        it("should pass timeoutMs through to client alongside abortSignal", async () => {
            const controller = new AbortController();
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: mockOptions.apiModelId }), expect.objectContaining({ signal: controller.signal, timeout: 5000 }));
        });
        it("should pass the same signal instance", async () => {
            const controller = new AbortController();
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            expect(mockCreate).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ signal: controller.signal }));
            // Verify it's the exact same instance, not just equal
            const callOptions = mockCreate.mock.calls[0][1];
            expect(callOptions?.signal).toBe(controller.signal);
        });
        it("should not include signal-related options when not provided", async () => {
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt");
            expect(mockCreate).toHaveBeenCalledWith(expect.any(Object), undefined);
        });
        // The Anthropic SDK turns timeout: 0 into an immediate abort and throws
        // on negative/non-finite delays, so "no explicit timeout" must mean the
        // option is absent rather than 0.
        it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("should not forward an unusable timeoutMs (%s)", async (timeoutMs) => {
            mockCreate.mockClear();
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { timeoutMs });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: mockOptions.apiModelId }), undefined);
        });
        it.each([
            // Only a call through toSdkTimeoutMs rounds this up.
            { label: "a fractional", input: 12.5, forwarded: 13 },
            // Only a call through toSdkTimeoutMs caps at the Node timer maximum.
            { label: "an over-cap", input: MAX_TIMEOUT_MS + 1, forwarded: MAX_TIMEOUT_MS },
        ])("should forward $label timeoutMs as $forwarded", async ({ input, forwarded }) => {
            mockCreate.mockResolvedValueOnce({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { timeoutMs: input });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: mockOptions.apiModelId }), {
                timeout: forwarded,
            });
        });
    });
    describe("getModel", () => {
        it("should return default model if no model ID is provided", () => {
            const handlerWithoutModel = new AnthropicHandler({
                ...mockOptions,
                apiModelId: undefined,
            });
            const model = handlerWithoutModel.getModel();
            expect(model.id).toBeDefined();
            expect(model.info).toBeDefined();
        });
        it("should return specified model if valid model ID is provided", () => {
            const model = handler.getModel();
            expect(model.id).toBe(mockOptions.apiModelId);
            expect(model.info).toBeDefined();
            expect(model.info.maxTokens).toBe(8192);
            expect(model.info.contextWindow).toBe(200_000);
            expect(model.info.supportsImages).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
        });
        it("honors custom maxTokens for thinking models", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-3-7-sonnet-20250219:thinking",
                modelMaxTokens: 32_768,
                modelMaxThinkingTokens: 16_384,
            });
            const result = handler.getModel();
            expect(result.maxTokens).toBe(32_768);
            expect(result.reasoningBudget).toEqual(16_384);
            expect(result.temperature).toBe(1.0);
        });
        it("does not honor custom maxTokens for non-thinking models", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-3-7-sonnet-20250219",
                modelMaxTokens: 32_768,
                modelMaxThinkingTokens: 16_384,
            });
            const result = handler.getModel();
            expect(result.maxTokens).toBe(8192);
            expect(result.reasoningBudget).toBeUndefined();
            expect(result.temperature).toBe(0);
        });
        it("should handle Claude 4.5 Sonnet model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-4-5");
            expect(model.info.maxTokens).toBe(64000);
            expect(model.info.contextWindow).toBe(200000);
            expect(model.info.supportsReasoningBudget).toBe(true);
        });
        it("should handle Claude 4.6 Sonnet model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-6",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-4-6");
            expect(model.info.maxTokens).toBe(64000);
            expect(model.info.contextWindow).toBe(200000);
            expect(model.info.supportsReasoningBudget).toBe(true);
        });
        it("should handle Claude Opus 4.7 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-7",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-opus-4-7");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Opus 4.8 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-4-8",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-opus-4-8");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Fable 5 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-fable-5");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Fable 5.1 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5-1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-fable-5-1");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.inputPrice).toBe(10);
            expect(model.info.outputPrice).toBe(50);
            expect(model.info.cacheWritesPrice).toBe(12.5);
            expect(model.info.cacheReadsPrice).toBe(0.25);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Fable 5.2 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5-2",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-fable-5-2");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.inputPrice).toBe(8);
            expect(model.info.outputPrice).toBe(40);
            expect(model.info.cacheWritesPrice).toBe(10);
            expect(model.info.cacheWritesPrice1h).toBe(16);
            expect(model.info.cacheReadsPrice).toBe(0.2);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Sonnet 5 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-5");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Sonnet 5.5 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-5-5");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.info.inputPrice).toBe(2.0);
            expect(model.info.outputPrice).toBe(10.0);
            expect(model.info.cacheWritesPrice).toBe(2.5);
            expect(model.info.cacheWritesPrice1h).toBe(4.0);
            expect(model.info.cacheReadsPrice).toBe(0.1);
            expect(model.maxTokens).toBe(128000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBeUndefined();
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Opus 5 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-opus-5");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.maxTokens).toBe(8192);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Opus 5.5 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-opus-5-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-opus-5-5");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.info.inputPrice).toBe(4.0);
            expect(model.info.outputPrice).toBe(20.0);
            expect(model.info.cacheWritesPrice).toBe(5.0);
            expect(model.info.cacheReadsPrice).toBe(0.2);
            expect(model.maxTokens).toBe(128000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBeUndefined();
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should handle Claude Haiku 5.5 model correctly", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-haiku-5-5",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-haiku-5-5");
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.info.inputPrice).toBe(0.1);
            expect(model.info.outputPrice).toBe(0.5);
            expect(model.info.cacheWritesPrice).toBe(0.125);
            expect(model.info.cacheReadsPrice).toBe(0.01);
            // Hybrid reasoning model with the reasoning toggle off: the request
            // budget clamps to the Anthropic default, matching Sonnet 5 / Opus 5.
            expect(model.maxTokens).toBe(8192);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.reasoningBudget).toBeUndefined();
        });
        it("should enable 1M context for Claude 4.5 Sonnet when beta flag is set", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
                anthropicBeta1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.info.inputPrice).toBe(6.0);
            expect(model.info.outputPrice).toBe(22.5);
        });
        it("should enable 1M context for Claude 4.6 Sonnet when beta flag is set", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-6",
                anthropicBeta1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1000000);
            expect(model.info.inputPrice).toBe(6.0);
            expect(model.info.outputPrice).toBe(22.5);
        });
        it("carries the tier's own cacheWritesPrice1h when the 1M context tier applies", () => {
            // glm P2: the tier merge overrode inputPrice but not the TTL rate, so the
            // entry-level 1h rate (derived from the 200K input price) survived and a
            // 1M-context 1h write billed 6.0 instead of the tier's 12.0 (50% under).
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
                anthropicBeta1MContext: true,
            });
            const model = handler.getModel();
            // Tier input price 6.0 => 1h rate must be 2x that, not the 200K entry's 6.0.
            expect(model.info.cacheWritesPrice1h).toBe(12.0);
            expect(model.info.cacheWritesPrice1h).not.toBe(6.0);
        });
        it("bills a 1M-context 1h cache write at the tier rate, not the 200K rate", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
                anthropicBeta1MContext: true,
            });
            const model = handler.getModel();
            const { totalCost } = calculateApiCostAnthropic(model.info, 0, 0, 100_000, 0, 100_000);
            // Tier 1h rate 12.0: (12.0 / 1_000_000) * 100_000 = 1.2
            // The pre-fix behaviour billed the 200K 1h rate: 0.6 (50% under).
            expect(totalCost).toBeCloseTo(1.2, 9);
            expect(totalCost).not.toBeCloseTo(0.6, 9);
        });
        it("should honor a custom/unrecognized model ID instead of silently falling back to anthropicDefaultModelId", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-bf",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-5-bf");
        });
        it("should guess capabilities for a custom/unrecognized model ID from known model-family substrings", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-5-bf",
            });
            const model = handler.getModel();
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.maxTokens).toBe(128000);
            expect(model.info.contextWindow).toBe(1000000);
        });
        it("should fall back to anthropicDefaultModelId's info when a custom model ID matches no known family", () => {
            const handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "totally-unknown-custom-model",
            });
            const model = handler.getModel();
            expect(model.id).toBe("totally-unknown-custom-model");
            expect(model.info.maxTokens).toBe(64000);
            expect(model.info.contextWindow).toBe(200000);
            expect(model.info.supportsReasoningBinary).toBeUndefined();
        });
    });
    describe("reasoning block filtering", () => {
        const systemPrompt = "You are a helpful assistant.";
        it("should filter out internal reasoning blocks before sending to API", async () => {
            handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-3-5-sonnet-20241022",
            });
            // Messages with internal reasoning blocks (from stored conversation history)
            const messagesWithReasoning = [
                {
                    role: "user",
                    content: "Hello",
                },
                {
                    role: "assistant",
                    content: [
                        {
                            type: "reasoning",
                            text: "This is internal reasoning that should be filtered",
                        },
                        {
                            type: "text",
                            text: "This is the response",
                        },
                    ],
                },
                {
                    role: "user",
                    content: "Continue",
                },
            ];
            const stream = handler.createMessage(systemPrompt, messagesWithReasoning);
            await collectStream(stream);
            // Verify the API was called with filtered messages (no reasoning blocks)
            const calledMessages = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][0].messages;
            expect(calledMessages).toHaveLength(3);
            // Check assistant message - should have reasoning block filtered out
            const assistantMessage = calledMessages.find((m) => m.role === "assistant");
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.content).toEqual([{ type: "text", text: "This is the response" }]);
            // Verify reasoning blocks were NOT sent to the API
            expect(assistantMessage.content).not.toContainEqual(expect.objectContaining({ type: "reasoning" }));
        });
        it("should filter empty messages after removing all reasoning blocks", async () => {
            handler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-3-5-sonnet-20241022",
            });
            // Message with only reasoning content (should be completely filtered)
            const messagesWithOnlyReasoning = [
                {
                    role: "user",
                    content: "Hello",
                },
                {
                    role: "assistant",
                    content: [
                        {
                            type: "reasoning",
                            text: "Only reasoning, no actual text",
                        },
                    ],
                },
                {
                    role: "user",
                    content: "Continue",
                },
            ];
            const stream = handler.createMessage(systemPrompt, messagesWithOnlyReasoning);
            await collectStream(stream);
            // Verify empty message was filtered out
            const calledMessages = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][0].messages;
            expect(calledMessages.length).toBe(2); // Only the two user messages
            expect(calledMessages.every((m) => m.role === "user")).toBe(true);
        });
    });
    describe("native tool calling", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [{ type: "text", text: "What's the weather in London?" }],
            },
        ];
        const mockTools = [
            {
                type: "function",
                function: {
                    name: "get_weather",
                    description: "Get the current weather",
                    parameters: {
                        type: "object",
                        properties: {
                            location: { type: "string" },
                        },
                        required: ["location"],
                    },
                },
            },
        ];
        it("should include tools in request when tools are provided", async () => {
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tools: expect.arrayContaining([
                    expect.objectContaining({
                        name: "get_weather",
                        description: "Get the current weather",
                        input_schema: expect.objectContaining({
                            type: "object",
                            properties: expect.objectContaining({
                                location: { type: "string" },
                            }),
                        }),
                    }),
                ]),
            }), expect.anything());
        });
        it("should include tools when tools are provided", async () => {
            const xmlHandler = new AnthropicHandler({
                ...mockOptions,
            });
            const stream = xmlHandler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            // Tool calling is request-driven: if tools are provided, we should include them.
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tools: expect.arrayContaining([
                    expect.objectContaining({
                        name: "get_weather",
                    }),
                ]),
            }), expect.anything());
        });
        it("should always include tools in request (tools are always present after PR #10841)", async () => {
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            // Tools are now always present (minimum 6 from ALWAYS_AVAILABLE_TOOLS)
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tools: expect.any(Array),
                tool_choice: expect.any(Object),
            }), expect.anything());
        });
        it("should convert tool_choice 'auto' to Anthropic format", async () => {
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: "auto",
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tool_choice: { type: "auto", disable_parallel_tool_use: false },
            }), expect.anything());
        });
        it("should convert tool_choice 'required' to Anthropic 'any' format", async () => {
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: "required",
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tool_choice: { type: "any", disable_parallel_tool_use: false },
            }), expect.anything());
        });
        it("should set tool_choice to 'none' when tool_choice is 'none' (tools are still passed)", async () => {
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: "none",
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            // Tools are now always present (minimum 6 from ALWAYS_AVAILABLE_TOOLS)
            // Explicitly disable tool use while preserving the available tool definitions.
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tools: [
                    {
                        name: "get_weather",
                        description: "Get the current weather",
                        input_schema: {
                            type: "object",
                            properties: { location: { type: "string" } },
                            required: ["location"],
                        },
                    },
                ],
                tool_choice: { type: "none" },
            }), expect.anything());
        });
        it("should convert specific tool_choice to Anthropic 'tool' format", async () => {
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: { type: "function", function: { name: "get_weather" } },
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tool_choice: { type: "tool", name: "get_weather", disable_parallel_tool_use: false },
            }), expect.anything());
        });
        describe.each(["claude-fable-5-1", "claude-fable-5-2"])("%s tool choice", (apiModelId) => {
            it.each([
                ["required with default parallel calls", "required", undefined, false],
                [
                    "named with default parallel calls",
                    { type: "function", function: { name: "get_weather" } },
                    undefined,
                    false,
                ],
                ["required with parallel calls", "required", true, false],
                [
                    "named with parallel calls",
                    { type: "function", function: { name: "get_weather" } },
                    true,
                    false,
                ],
                ["required without parallel calls", "required", false, true],
                [
                    "named without parallel calls",
                    { type: "function", function: { name: "get_weather" } },
                    false,
                    true,
                ],
            ])("should normalize %s tool_choice to auto for Fable", async (_, toolChoice, parallelToolCalls, disableParallelToolUse) => {
                const fableHandler = new AnthropicHandler({
                    apiKey: "test-api-key",
                    apiModelId,
                });
                const stream = fableHandler.createMessage(systemPrompt, messages, {
                    taskId: "test-task",
                    tools: mockTools,
                    tool_choice: toolChoice,
                    parallelToolCalls,
                });
                await collectStream(stream);
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    tool_choice: { type: "auto", disable_parallel_tool_use: disableParallelToolUse },
                }), expect.anything());
            });
            it("should preserve an omitted tool_choice for Fable", async () => {
                const fableHandler = new AnthropicHandler({
                    apiKey: "test-api-key",
                    apiModelId,
                });
                const stream = fableHandler.createMessage(systemPrompt, messages, {
                    taskId: "test-task",
                    tools: mockTools,
                });
                await collectStream(stream);
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ tool_choice: undefined }), expect.anything());
            });
            it("should disable parallel tool calls when tool_choice is omitted for Fable", async () => {
                const fableHandler = new AnthropicHandler({
                    apiKey: "test-api-key",
                    apiModelId,
                });
                const stream = fableHandler.createMessage(systemPrompt, messages, {
                    taskId: "test-task",
                    tools: mockTools,
                    parallelToolCalls: false,
                });
                await collectStream(stream);
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                    tool_choice: { type: "auto", disable_parallel_tool_use: true },
                }), expect.anything());
            });
            it("should preserve an explicit none tool_choice for Fable", async () => {
                const fableHandler = new AnthropicHandler({
                    apiKey: "test-api-key",
                    apiModelId,
                });
                const stream = fableHandler.createMessage(systemPrompt, messages, {
                    taskId: "test-task",
                    tools: mockTools,
                    tool_choice: "none",
                });
                await collectStream(stream);
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ tool_choice: { type: "none" } }), expect.anything());
            });
        });
        it.each([
            ["required", "required", { type: "any", disable_parallel_tool_use: false }],
            [
                "named",
                { type: "function", function: { name: "get_weather" } },
                { type: "tool", name: "get_weather", disable_parallel_tool_use: false },
            ],
        ])("should preserve %s tool_choice for non-Fable models", async (_, toolChoice, expectedToolChoice) => {
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: toolChoice,
            });
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ tool_choice: expectedToolChoice }), expect.anything());
        });
        it("should enable parallel tool calls when parallelToolCalls is true", async () => {
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: "auto",
                parallelToolCalls: true,
            });
            // Consume the stream to trigger the API call
            await collectStream(stream);
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tool_choice: { type: "auto", disable_parallel_tool_use: false },
            }), expect.anything());
        });
        it("should handle tool_use blocks in stream and emit tool_call_partial", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 50,
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "tool_use",
                        id: "toolu_123",
                        name: "get_weather",
                    },
                },
            ]));
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
            });
            const chunks = await collectStream(stream);
            // Find the tool_call_partial chunk
            const toolCallChunk = chunks.find((chunk) => chunk.type === "tool_call_partial");
            expect(toolCallChunk).toBeDefined();
            expect(toolCallChunk).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: "toolu_123",
                name: "get_weather",
                arguments: undefined,
            });
        });
        it("should handle input_json_delta in stream and emit tool_call_partial arguments", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 50,
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "tool_use",
                        id: "toolu_123",
                        name: "get_weather",
                    },
                },
                {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                        type: "input_json_delta",
                        partial_json: '{"location":',
                    },
                },
                {
                    type: "content_block_delta",
                    index: 0,
                    delta: {
                        type: "input_json_delta",
                        partial_json: '"London"}',
                    },
                },
                {
                    type: "content_block_stop",
                    index: 0,
                },
            ]));
            // Handler uses native protocol by default
            const stream = handler.createMessage(systemPrompt, messages, {
                taskId: "test-task",
                tools: mockTools,
            });
            const chunks = await collectStream(stream);
            // Find the tool_call_partial chunks
            const toolCallChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial");
            expect(toolCallChunks).toHaveLength(3);
            // First chunk has id and name
            expect(toolCallChunks[0]).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: "toolu_123",
                name: "get_weather",
                arguments: undefined,
            });
            // Subsequent chunks have arguments
            expect(toolCallChunks[1]).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: undefined,
                name: undefined,
                arguments: '{"location":',
            });
            expect(toolCallChunks[2]).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: undefined,
                name: undefined,
                arguments: '"London"}',
            });
        });
    });
    describe("Fable 5.2 adaptive thinking and prefix binding", () => {
        const systemPrompt = "You are a helpful assistant.";
        const thinkingBlock = {
            type: "thinking",
            thinking: "The user asks about the weather in London.",
            signature: "sig-abc123",
        };
        const toolUseBlock = {
            type: "tool_use",
            id: "toolu_weather_1",
            name: "get_weather",
            input: { location: "London" },
        };
        // History of a tool-call continuation: the assistant turn carries the
        // thinking block beside its tool_use, and the user turn returns the
        // tool_result.
        const continuationHistory = [
            { role: "user", content: [{ type: "text", text: "What's the weather in London?" }] },
            { role: "assistant", content: [thinkingBlock, toolUseBlock] },
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "toolu_weather_1",
                        content: [{ type: "text", text: "18 degrees" }],
                    },
                ],
            },
        ];
        const mockTools = [
            {
                type: "function",
                function: {
                    name: "get_weather",
                    description: "Get the current weather",
                    parameters: {
                        type: "object",
                        properties: {
                            location: { type: "string" },
                        },
                        required: ["location"],
                    },
                },
            },
        ];
        // Cache-control markers move between requests by design; strip them so
        // prefix comparisons cover binding-relevant message content.
        const withoutCacheMarkers = (value) => {
            if (Array.isArray(value)) {
                return value.map(withoutCacheMarkers);
            }
            if (value && typeof value === "object") {
                return Object.fromEntries(Object.entries(value)
                    .filter(([key]) => key !== "cache_control")
                    .map(([key, child]) => [key, withoutCacheMarkers(child)]));
            }
            return value;
        };
        async function callFable52(messages, system, metadata) {
            const fableHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5-2",
                enableReasoningEffort: true,
            });
            const stream = fableHandler.createMessage(system, messages, { taskId: "test-task", ...metadata });
            await collectStream(stream);
            return fableHandler;
        }
        const lastRequestBody = () => mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
        const lastRequestOptions = () => mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[1];
        it.each([true, false, undefined])("sends valid thinking params for Claude Fable 5.2 with enableReasoningEffort=%s", async (enableReasoningEffort) => {
            const fableHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-fable-5-2",
                enableReasoningEffort,
            });
            const stream = fableHandler.createMessage(systemPrompt, [
                { role: "user", content: [{ type: "text", text: "Hello" }] },
            ]);
            await collectStream(stream);
            const requestBody = lastRequestBody();
            // Adaptive thinking is always on: budget_tokens and disabled are
            // invalid for this model, and the prefix-binding stopgap is always set.
            expect(requestBody?.thinking).toEqual(enableReasoningEffort
                ? {
                    type: "adaptive",
                    display: "summarized",
                    block_binding: { prefix_mismatch_behavior: "drop_block" },
                }
                : { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
            expect(requestBody?.thinking).not.toHaveProperty("budget_tokens");
            // Fable models reject non-default sampling parameters.
            expect(requestBody?.temperature).toBeUndefined();
            // No effort level is forwarded: the API default (high) applies, as on
            // Fable 5.1.
            expect(requestBody?.effort).toBeUndefined();
            const betas = String(lastRequestOptions()?.headers?.["anthropic-beta"]).split(",");
            expect(betas).toContain("thinking-binding-controls-2026-08-01");
            expect(betas).toContain("prompt-caching-2024-07-31");
        });
        it.each(["claude-fable-5-1", "claude-opus-5", "claude-sonnet-4-5"])("omits the thinking binding beta header for %s", async (apiModelId) => {
            const modelHandler = new AnthropicHandler({ apiKey: "test-api-key", apiModelId });
            await collectStream(modelHandler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]));
            const betas = String(lastRequestOptions()?.headers?.["anthropic-beta"]).split(",");
            expect(betas).not.toContain("thinking-binding-controls-2026-08-01");
        });
        it("preserves assistant thinking blocks across tool-call continuation", async () => {
            await callFable52(continuationHistory, systemPrompt, { tools: mockTools });
            const requestBody = lastRequestBody();
            // The assistant turn is sent back exactly as returned: thinking block
            // first, then tool_use, both unmodified.
            expect(requestBody?.messages[1]?.content[0]).toEqual(thinkingBlock);
            expect(requestBody?.messages[1]?.content[1]).toEqual(toolUseBlock);
            expect(requestBody?.thinking).toEqual({
                type: "adaptive",
                display: "summarized",
                block_binding: { prefix_mismatch_behavior: "drop_block" },
            });
            // Fable models reject forced tool use; omitted metadata keeps the field
            // unset so the API default (auto) applies.
            expect(requestBody?.tool_choice).toBeUndefined();
        });
        it("keeps the system prompt, tools, and earlier messages identical across append-only requests", async () => {
            await callFable52(continuationHistory, systemPrompt, { tools: mockTools });
            const firstRequest = lastRequestBody();
            const nextTurn = [
                ...continuationHistory,
                { role: "assistant", content: [{ type: "text", text: "It is 18 degrees." }] },
                { role: "user", content: [{ type: "text", text: "Thanks!" }] },
            ];
            await callFable52(nextTurn, systemPrompt, { tools: mockTools });
            const secondRequest = lastRequestBody();
            // The binding-relevant prefix is unchanged: same system prompt, same
            // tool definitions, and every earlier message is sent back identically.
            expect(withoutCacheMarkers(secondRequest?.system)).toEqual(withoutCacheMarkers(firstRequest?.system));
            expect(secondRequest?.tools).toEqual(firstRequest?.tools);
            const firstPrefix = withoutCacheMarkers(firstRequest?.messages);
            const secondPrefix = withoutCacheMarkers(secondRequest?.messages).slice(0, firstPrefix.length);
            expect(secondPrefix).toEqual(firstPrefix);
        });
        it("forwards a changed system prompt verbatim with prefix binding configured", async () => {
            await callFable52([
                { role: "user", content: [{ type: "text", text: "Hello" }] },
                { role: "assistant", content: [thinkingBlock, { type: "text", text: "Hi" }] },
                { role: "user", content: [{ type: "text", text: "Continue" }] },
            ], "You are a debugging assistant.");
            const requestBody = lastRequestBody();
            // The provider does not hide the edit: the API prefix check sees the
            // real prompt, and drop_block is configured so the documented block
            // drop happens instead of a 400 error.
            expect(requestBody?.system[0]?.text).toBe("You are a debugging assistant.");
            expect(requestBody?.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
        });
        it("forwards changed tool definitions verbatim with prefix binding configured", async () => {
            const extendedTools = [
                ...mockTools,
                {
                    type: "function",
                    function: {
                        name: "get_time",
                        description: "Get the current time",
                        parameters: { type: "object", properties: {} },
                    },
                },
            ];
            await callFable52(continuationHistory, systemPrompt, { tools: extendedTools });
            const requestBody = lastRequestBody();
            expect(requestBody?.tools?.some((tool) => tool.name === "get_time")).toBe(true);
            expect(requestBody?.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
        });
        it("forwards a post-truncation history with the retained thinking block intact", async () => {
            // After sliding-window truncation the earlier turns are gone from the
            // request. The retained assistant thinking block stays unmodified, and
            // drop_block is configured so the documented block drop replaces the
            // prefix-mismatch 400 error.
            const truncatedHistory = [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "[Sliding window truncation: 2 messages hidden to reduce context]",
                        },
                    ],
                },
                { role: "assistant", content: [thinkingBlock, toolUseBlock] },
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "toolu_weather_1",
                            content: [{ type: "text", text: "18 degrees" }],
                        },
                    ],
                },
            ];
            await callFable52(truncatedHistory, systemPrompt, { tools: mockTools });
            const requestBody = lastRequestBody();
            expect(requestBody?.messages[1]?.content[0]).toEqual(thinkingBlock);
            expect(requestBody?.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
        });
    });
    describe("adaptive Auto thinking budget", () => {
        it("scales thinking budget_tokens from metadata.reasoningEffort when modelMaxThinkingTokens is unset", async () => {
            mockCreate.mockImplementationOnce(() => ({
                async *[Symbol.asyncIterator]() {
                    yield {
                        type: "message_start",
                        message: { usage: { input_tokens: 10, output_tokens: 5 } },
                    };
                },
            }));
            const thinkingHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
                enableReasoningEffort: true,
            });
            await collectStream(thinkingHandler.createMessage("You are a helpful assistant.", [{ role: "user", content: [{ type: "text", text: "Hi" }] }], { taskId: "t1", reasoningEffort: "low" }));
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "enabled", budget_tokens: 2048 },
            }), expect.anything());
        });
        it("preserves explicit modelMaxThinkingTokens when metadata.reasoningEffort is provided", async () => {
            mockCreate.mockImplementationOnce(() => ({
                async *[Symbol.asyncIterator]() {
                    yield {
                        type: "message_start",
                        message: { usage: { input_tokens: 10, output_tokens: 5 } },
                    };
                },
            }));
            const thinkingHandler = new AnthropicHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-sonnet-4-5",
                enableReasoningEffort: true,
                modelMaxThinkingTokens: 6000,
            });
            await collectStream(thinkingHandler.createMessage("You are a helpful assistant.", [{ role: "user", content: [{ type: "text", text: "Hi" }] }], { taskId: "t2", reasoningEffort: "low" }));
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "enabled", budget_tokens: 6000 },
            }), expect.anything());
        });
    });
});
//# sourceMappingURL=anthropic.spec.js.map