// npx vitest run src/api/providers/__tests__/anthropic-vertex.spec.ts
import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { GoogleAuth } from "google-auth-library";
import { VERTEX_1M_CONTEXT_MODEL_IDS } from "@roo-code/types";
import { AnthropicVertexHandler } from "../anthropic-vertex";
import { MAX_TIMEOUT_MS } from "../utils/abort-signal";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
vitest.mock("../utils/timeout-config", () => ({
    getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}));
const MOCK_TIMEOUT_MS = 300_000;
vitest.mock("google-auth-library", () => ({
    GoogleAuth: vitest.fn().mockImplementation(function (opts) {
        return { __googleAuthOptions: opts };
    }),
}));
vitest.mock("@anthropic-ai/vertex-sdk", () => ({
    AnthropicVertex: vitest.fn().mockImplementation(function () {
        return {
            messages: {
                create: vitest.fn().mockImplementation(async (options) => {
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
                                    input_tokens: 10,
                                    output_tokens: 5,
                                },
                            },
                        },
                        {
                            type: "content_block_start",
                            content_block: {
                                type: "text",
                                text: "Test response",
                            },
                        },
                    ]);
                }),
            },
        };
    }),
}));
describe("VertexHandler", () => {
    let handler;
    describe("constructor", () => {
        beforeEach(() => {
            ;
            AnthropicVertex.mockClear();
            GoogleAuth.mockClear();
        });
        it("should initialize with provided config for Claude", () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            expect(AnthropicVertex).toHaveBeenCalledWith({
                projectId: "test-project",
                region: "us-central1",
                timeout: MOCK_TIMEOUT_MS,
            });
        });
        it("should pass timeout when initializing with vertexJsonCredentials", () => {
            const credentials = {
                type: "service_account",
                client_email: "test@test-project.iam.gserviceaccount.com",
                private_key: "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n",
            };
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertexJsonCredentials: JSON.stringify(credentials),
            });
            expect(GoogleAuth).toHaveBeenCalledWith({
                scopes: ["https://www.googleapis.com/auth/cloud-platform"],
                credentials,
            });
            expect(AnthropicVertex).toHaveBeenCalledWith(expect.objectContaining({
                projectId: "test-project",
                region: "us-central1",
                googleAuth: expect.any(Object),
                timeout: MOCK_TIMEOUT_MS,
            }));
        });
        it("should pass timeout when initializing with vertexKeyFile", () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertexKeyFile: "/tmp/sa-key.json",
            });
            expect(GoogleAuth).toHaveBeenCalledWith({
                scopes: ["https://www.googleapis.com/auth/cloud-platform"],
                keyFile: "/tmp/sa-key.json",
            });
            expect(AnthropicVertex).toHaveBeenCalledWith(expect.objectContaining({
                projectId: "test-project",
                region: "us-central1",
                googleAuth: expect.any(Object),
                timeout: MOCK_TIMEOUT_MS,
            }));
        });
    });
    describe("createMessage", () => {
        const mockMessages = [
            {
                role: "user",
                content: "Hello",
            },
            {
                role: "assistant",
                content: "Hi there!",
            },
        ];
        const systemPrompt = "You are a helpful assistant";
        it("should handle streaming responses correctly for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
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
                        text: " world!",
                    },
                },
                {
                    type: "message_delta",
                    usage: {
                        output_tokens: 5,
                    },
                },
            ];
            // Setup async iterator for mock stream
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            const chunks = await collectStream(stream);
            expect(chunks.length).toBe(4);
            expect(chunks[0]).toEqual({
                type: "usage",
                inputTokens: 10,
                outputTokens: 0,
            });
            expect(chunks[1]).toEqual({
                type: "text",
                text: "Hello",
            });
            expect(chunks[2]).toEqual({
                type: "text",
                text: " world!",
            });
            expect(chunks[3]).toEqual({
                type: "usage",
                inputTokens: 0,
                outputTokens: 5,
            });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: "claude-3-5-sonnet-v2@20241022",
                max_tokens: 8192,
                temperature: 0,
                thinking: undefined,
                system: [
                    {
                        type: "text",
                        text: "You are a helpful assistant",
                        cache_control: { type: "ephemeral" },
                    },
                ],
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: "Hello",
                                cache_control: { type: "ephemeral" },
                            },
                        ],
                    },
                    {
                        role: "assistant",
                        content: "Hi there!",
                    },
                ],
                stream: true,
                // Tools are now always present (minimum 6 from ALWAYS_AVAILABLE_TOOLS)
                tools: expect.any(Array),
                tool_choice: expect.any(Object),
            }), undefined);
        });
        describe("prompt cache TTL", () => {
            const minimalStream = asyncStreamFrom([
                {
                    type: "message_start",
                    message: { usage: { input_tokens: 10, output_tokens: 0 } },
                },
            ]);
            const requestBody = (mockCreate) => mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            // The handler's client is private; reach it once here rather than casting at
            // each call site. `messages.create` is replaced with a plain vitest mock.
            const stubCreate = (mockCreate) => {
                const client = handler["client"];
                client.messages.create = mockCreate;
            };
            const cacheControlsIn = (body) => {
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
                walk(JSON.parse(JSON.stringify(body)));
                return found;
            };
            it("emits no ttl key when the knob is unset", async () => {
                handler = new AnthropicVertexHandler({
                    apiModelId: "claude-3-5-sonnet-v2@20241022",
                    vertexProjectId: "test-project",
                    vertexRegion: "us-central1",
                });
                const mockCreate = vitest.fn().mockResolvedValue(minimalStream);
                stubCreate(mockCreate);
                await collectStream(handler.createMessage(systemPrompt, mockMessages));
                const body = requestBody(mockCreate);
                expect(JSON.stringify(body)).not.toContain("ttl");
                expect(cacheControlsIn(body).every((control) => control.ttl === undefined)).toBe(true);
            });
            it("carries ttl 1h on the system prompt and every user marker when the model is capable", async () => {
                handler = new AnthropicVertexHandler({
                    apiModelId: "claude-3-5-sonnet-v2@20241022",
                    vertexProjectId: "test-project",
                    vertexRegion: "us-central1",
                    promptCacheTtl: "1h",
                });
                // The Vertex catalog carries no TTL capability yet, so inject one to
                // exercise the emission path this PR adds.
                const model = handler.getModel();
                vitest.spyOn(handler, "getModel").mockReturnValue({
                    ...model,
                    info: { ...model.info, promptCacheTtlSupport: ["5m", "1h"] },
                });
                const mockCreate = vitest.fn().mockResolvedValue(minimalStream);
                stubCreate(mockCreate);
                await collectStream(handler.createMessage(systemPrompt, mockMessages));
                // System + the user marker the vertex transform emits.
                const controls = cacheControlsIn(requestBody(mockCreate));
                expect(controls.length).toBeGreaterThanOrEqual(2);
                expect(controls.every((control) => control.ttl === "1h")).toBe(true);
            });
            it("fails closed when the Vertex catalog advertises no TTL capability", async () => {
                handler = new AnthropicVertexHandler({
                    apiModelId: "claude-3-5-sonnet-v2@20241022",
                    vertexProjectId: "test-project",
                    vertexRegion: "us-central1",
                    promptCacheTtl: "1h",
                });
                expect(handler.getModel().info.promptCacheTtlSupport).toBeUndefined();
                const mockCreate = vitest.fn().mockResolvedValue(minimalStream);
                stubCreate(mockCreate);
                await collectStream(handler.createMessage(systemPrompt, mockMessages));
                const body = requestBody(mockCreate);
                expect(JSON.stringify(body)).not.toContain("ttl");
            });
        });
        it("should handle multiple content blocks with line breaks for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "text",
                        text: "First line",
                    },
                },
                {
                    type: "content_block_start",
                    index: 1,
                    content_block: {
                        type: "text",
                        text: "Second line",
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            const chunks = await collectStream(stream);
            expect(chunks.length).toBe(3);
            expect(chunks[0]).toEqual({
                type: "text",
                text: "First line",
            });
            expect(chunks[1]).toEqual({
                type: "text",
                text: "\n",
            });
            expect(chunks[2]).toEqual({
                type: "text",
                text: "Second line",
            });
        });
        it("should handle API errors for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockError = new Error("Vertex API error");
            const mockCreate = vitest.fn().mockRejectedValue(mockError);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            await expect(async () => {
                await collectStream(stream);
            }).rejects.toThrow("Vertex API error");
        });
        it("should handle prompt caching for supported models for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                            cache_creation_input_tokens: 3,
                            cache_read_input_tokens: 2,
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
                        text: " world!",
                    },
                },
                {
                    type: "message_delta",
                    usage: {
                        output_tokens: 5,
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, [
                {
                    role: "user",
                    content: "First message",
                },
                {
                    role: "assistant",
                    content: "Response",
                },
                {
                    role: "user",
                    content: "Second message",
                },
            ]);
            const chunks = await collectStream(stream);
            // Verify usage information
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            expect(usageChunks).toHaveLength(2);
            expect(usageChunks[0]).toEqual({
                type: "usage",
                inputTokens: 10,
                outputTokens: 0,
                cacheWriteTokens: 3,
                cacheReadTokens: 2,
            });
            expect(usageChunks[1]).toEqual({
                type: "usage",
                inputTokens: 0,
                outputTokens: 5,
            });
            // Verify text content
            const textChunks = chunks.filter((chunk) => chunk.type === "text");
            expect(textChunks).toHaveLength(2);
            expect(textChunks[0].text).toBe("Hello");
            expect(textChunks[1].text).toBe(" world!");
            // Verify cache control was added correctly
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                system: [
                    {
                        type: "text",
                        text: "You are a helpful assistant",
                        cache_control: { type: "ephemeral" },
                    },
                ],
                messages: [
                    expect.objectContaining({
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: "First message",
                                cache_control: { type: "ephemeral" },
                            },
                        ],
                    }),
                    expect.objectContaining({
                        role: "assistant",
                        content: "Response",
                    }),
                    expect.objectContaining({
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: "Second message",
                                cache_control: { type: "ephemeral" },
                            },
                        ],
                    }),
                ],
            }), undefined);
        });
        it("should surface the 1h cache-write split from cache_creation", async () => {
            const mockStream = [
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
            ];
            const mockCreate = vitest.fn().mockResolvedValue(asyncStreamFrom(mockStream));
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            const chunks = await collectStream(stream);
            const usageChunk = chunks.find((chunk) => chunk.type === "usage" && chunk.cacheWriteTokens !== undefined);
            expect(usageChunk?.cacheWriteTokens).toBe(100_000);
            expect(usageChunk?.cacheWrite1hTokens).toBe(60_000);
        });
        it("should handle cache-related usage metrics for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                            cache_creation_input_tokens: 5,
                            cache_read_input_tokens: 3,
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
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            const chunks = await collectStream(stream);
            // Check for cache-related metrics in usage chunk
            const usageChunks = chunks.filter((chunk) => chunk.type === "usage");
            expect(usageChunks.length).toBeGreaterThan(0);
            expect(usageChunks[0]).toHaveProperty("cacheWriteTokens", 5);
            expect(usageChunks[0]).toHaveProperty("cacheReadTokens", 3);
        });
    });
    describe("thinking functionality", () => {
        const mockMessages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        const systemPrompt = "You are a helpful assistant";
        it("should handle thinking content blocks and deltas for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "thinking",
                        thinking: "Let me think about this...",
                    },
                },
                {
                    type: "content_block_delta",
                    delta: {
                        type: "thinking_delta",
                        thinking: " I need to consider all options.",
                    },
                },
                {
                    type: "content_block_start",
                    index: 1,
                    content_block: {
                        type: "text",
                        text: "Here's my answer:",
                    },
                },
            ];
            // Setup async iterator for mock stream
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            const chunks = await collectStream(stream);
            // Verify thinking content is processed correctly
            const reasoningChunks = chunks.filter((chunk) => chunk.type === "reasoning");
            expect(reasoningChunks).toHaveLength(2);
            expect(reasoningChunks[0].text).toBe("Let me think about this...");
            expect(reasoningChunks[1].text).toBe(" I need to consider all options.");
            // Verify text content is processed correctly
            const textChunks = chunks.filter((chunk) => chunk.type === "text");
            expect(textChunks).toHaveLength(2); // One for the text block, one for the newline
            expect(textChunks[0].text).toBe("\n");
            expect(textChunks[1].text).toBe("Here's my answer:");
        });
        it("should handle multiple thinking blocks with line breaks for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "thinking",
                        thinking: "First thinking block",
                    },
                },
                {
                    type: "content_block_start",
                    index: 1,
                    content_block: {
                        type: "thinking",
                        thinking: "Second thinking block",
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            const chunks = await collectStream(stream);
            expect(chunks.length).toBe(3);
            expect(chunks[0]).toEqual({
                type: "reasoning",
                text: "First thinking block",
            });
            expect(chunks[1]).toEqual({
                type: "reasoning",
                text: "\n",
            });
            expect(chunks[2]).toEqual({
                type: "reasoning",
                text: "Second thinking block",
            });
        });
        it("should filter out internal reasoning blocks before sending to API", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockImplementation(async (_options) => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
                {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                        type: "text",
                        text: "Response",
                    },
                },
            ]));
            handler["client"].messages.create = mockCreate;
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
            const calledMessages = mockCreate.mock.calls[0][0].messages;
            expect(calledMessages).toHaveLength(3);
            // Check user message 1
            expect(calledMessages[0]).toMatchObject({
                role: "user",
            });
            // Check assistant message - should have reasoning block filtered out
            const assistantMessage = calledMessages.find((m) => m.role === "assistant");
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.content).toEqual([{ type: "text", text: "This is the response" }]);
            // Verify reasoning blocks were NOT sent to the API
            expect(assistantMessage.content).not.toContainEqual(expect.objectContaining({ type: "reasoning" }));
        });
        it("should filter empty messages after removing all reasoning blocks", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockImplementation(async (_options) => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
            ]));
            handler["client"].messages.create = mockCreate;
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
            const calledMessages = mockCreate.mock.calls[0][0].messages;
            expect(calledMessages).toHaveLength(2); // Only the two user messages
            expect(calledMessages.every((m) => m.role === "user")).toBe(true);
        });
        it("should reject with AbortError when createMessage is called with an already-aborted signal", async () => {
            const abortedController = new AbortController();
            abortedController.abort();
            vitest
                .spyOn(handler["client"].messages, "create")
                .mockImplementation((_params, options) => {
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
            vitest.spyOn(handler["client"].messages, "create").mockImplementation((_params, options) => new Promise((_resolve, reject) => {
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
            }));
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const promise = stream.next();
            controller.abort();
            await expect(promise).rejects.toMatchObject({ name: "AbortError" });
        });
        it("should remove the external abort listener when the stream completes", async () => {
            const handlerWithSignal = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vitest.spyOn(controller.signal, "removeEventListener");
            const stream = handlerWithSignal.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await collectStream(stream);
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const [event, listener] = addEventListenerSpy.mock.calls[0];
            expect(event).toBe("abort");
            // The same retained callback must be detached once the stream is done.
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("should remove the external abort listener when message creation fails", async () => {
            const handlerWithSignal = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vitest.spyOn(controller.signal, "removeEventListener");
            handlerWithSignal["client"].messages.create = vitest
                .fn()
                .mockRejectedValue(new Error("vertex create error"));
            const stream = handlerWithSignal.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            await expect(collectStream(stream)).rejects.toThrow("vertex create error");
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const [event, listener] = addEventListenerSpy.mock.calls[0];
            expect(event).toBe("abort");
            // The inline finally must detach the listener on the failure path too,
            // not only on normal completion.
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("should remove the external abort listener when the consumer returns early", async () => {
            const handlerWithSignal = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const controller = new AbortController();
            const addEventListenerSpy = vitest.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vitest.spyOn(controller.signal, "removeEventListener");
            handlerWithSignal["client"].messages.create = vitest.fn().mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } },
                { type: "content_block_delta", delta: { type: "text_delta", text: "first" } },
                { type: "content_block_delta", delta: { type: "text_delta", text: "second" } },
            ]));
            const stream = handlerWithSignal.createMessage(systemPrompt, [{ role: "user", content: "Hello" }], makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const iterator = stream[Symbol.asyncIterator]();
            await iterator.next();
            await iterator.return(undefined);
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const [event, listener] = addEventListenerSpy.mock.calls[0];
            expect(event).toBe("abort");
            // Abandoning the generator mid-stream runs the finally block too.
            expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", listener);
        });
        it("should default message_start outputTokens to zero when output_tokens is omitted", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockImplementation(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                        },
                    },
                },
            ]));
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, [{ role: "user", content: "Hello" }]);
            const chunks = await collectStream(stream);
            expect(chunks[0]).toEqual({
                type: "usage",
                inputTokens: 10,
                outputTokens: 0,
                cacheWriteTokens: undefined,
                cacheReadTokens: undefined,
            });
        });
    });
    describe("completePrompt", () => {
        it("should complete prompt successfully for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("Test response");
            expect(handler["client"].messages.create).toHaveBeenCalledWith({
                model: "claude-3-5-sonnet-v2@20241022",
                max_tokens: 8192,
                temperature: 0,
                messages: [
                    {
                        role: "user",
                        content: [{ type: "text", text: "Test prompt", cache_control: { type: "ephemeral" } }],
                    },
                ],
                stream: false,
                thinking: undefined,
            }, undefined);
        });
        it("should handle API errors for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockError = new Error("Vertex API error");
            const mockCreate = vitest.fn().mockRejectedValue(mockError);
            handler["client"].messages.create = mockCreate;
            await expect(handler.completePrompt("Test prompt")).rejects.toThrow("Vertex completion error: Vertex API error");
        });
        it("should handle non-text content for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockResolvedValue({
                content: [{ type: "image" }],
            });
            handler["client"].messages.create = mockCreate;
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should handle empty response for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockResolvedValue({
                content: [{ type: "text", text: "" }],
            });
            handler["client"].messages.create = mockCreate;
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should pass abort signal through to client", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const controller = new AbortController();
            const mockCreate = vitest
                .spyOn(handler["client"].messages, "create")
                .mockResolvedValue({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            const [, requestOptions] = mockCreate.mock.calls[0];
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), expect.any(Object));
            expect(requestOptions?.signal).toBe(controller.signal);
        });
        it("should work without options (backward compatible)", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest
                .spyOn(handler["client"].messages, "create")
                .mockResolvedValue({ content: [{ type: "text", text: "response" }] });
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), undefined);
        });
        it("completePrompt should pass signal through to client", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const controller = new AbortController();
            const mockCreate = vitest
                .spyOn(handler["client"].messages, "create")
                .mockResolvedValue({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
            const [, requestOptions] = mockCreate.mock.calls[0];
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), expect.objectContaining({ timeout: 5000 }));
            expect(requestOptions?.signal).toBe(controller.signal);
        });
        it.each([
            { label: "a whole-number", input: 3000, forwarded: 3000 },
            // Only a call through toSdkTimeoutMs rounds this up.
            { label: "a fractional", input: 12.5, forwarded: 13 },
            // Only a call through toSdkTimeoutMs caps at the Node timer maximum.
            { label: "an over-cap", input: MAX_TIMEOUT_MS + 1, forwarded: MAX_TIMEOUT_MS },
        ])("completePrompt should forward $label timeoutMs as $forwarded", async ({ input, forwarded }) => {
            const mockCreate = vitest
                .spyOn(handler["client"].messages, "create")
                .mockResolvedValue({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { timeoutMs: input });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), expect.objectContaining({ timeout: forwarded }));
        });
        // The SDK turns timeout: 0 into an immediate abort and rejects
        // negative/non-finite delays, so "no explicit timeout" means no option.
        it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("completePrompt should not forward an unusable timeoutMs (%s)", async (timeoutMs) => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest
                .spyOn(handler["client"].messages, "create")
                .mockResolvedValue({ content: [{ type: "text", text: "response" }] });
            await handler.completePrompt("test prompt", { timeoutMs });
            expect(mockCreate).toHaveBeenCalledWith(expect.any(Object), undefined);
        });
        it("should handle empty content array for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockResolvedValue({
                content: [],
            });
            handler["client"].messages.create = mockCreate;
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("");
        });
        it("should return text from first text block when mixed content for Claude", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockCreate = vitest.fn().mockResolvedValue({
                content: [
                    { type: "thinking", thinking: "internal reasoning" },
                    { type: "text", text: "visible response" },
                ],
            });
            handler["client"].messages.create = mockCreate;
            const result = await handler.completePrompt("Test prompt");
            expect(result).toBe("visible response");
        });
    });
    describe("getModel", () => {
        it("should return correct model info for Claude", () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const modelInfo = handler.getModel();
            expect(modelInfo.id).toBe("claude-3-5-sonnet-v2@20241022");
            expect(modelInfo.info).toBeDefined();
            expect(modelInfo.info.maxTokens).toBe(8192);
            expect(modelInfo.info.contextWindow).toBe(200_000);
        });
        it("honors custom maxTokens for thinking models", () => {
            const handler = new AnthropicVertexHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-3-7-sonnet@20250219:thinking",
                modelMaxTokens: 32_768,
                modelMaxThinkingTokens: 16_384,
            });
            const result = handler.getModel();
            expect(result.maxTokens).toBe(32_768);
            expect(result.reasoningBudget).toEqual(16_384);
            expect(result.temperature).toBe(1.0);
        });
        it("does not honor custom maxTokens for non-thinking models", () => {
            const handler = new AnthropicVertexHandler({
                apiKey: "test-api-key",
                apiModelId: "claude-3-7-sonnet@20250219",
                modelMaxTokens: 32_768,
                modelMaxThinkingTokens: 16_384,
            });
            const result = handler.getModel();
            expect(result.maxTokens).toBe(8192);
            expect(result.reasoningBudget).toBeUndefined();
            expect(result.temperature).toBe(0);
        });
        it("should enable 1M context for Claude Sonnet 4 when beta flag is set", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: VERTEX_1M_CONTEXT_MODEL_IDS[0],
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(6.0);
            expect(model.info.outputPrice).toBe(22.5);
            expect(model.betas).toContain("context-1m-2025-08-07");
        });
        it("should enable 1M context for Claude Sonnet 4.5 when beta flag is set", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: VERTEX_1M_CONTEXT_MODEL_IDS[1],
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(6.0);
            expect(model.info.outputPrice).toBe(22.5);
            expect(model.betas).toContain("context-1m-2025-08-07");
        });
        it("should enable 1M context for Claude Sonnet 4.6 when beta flag is set", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-sonnet-4-6",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(6.0);
            expect(model.info.outputPrice).toBe(22.5);
            expect(model.betas).toContain("context-1m-2025-08-07");
        });
        it("should enable 1M context for Claude Opus 4.7 when beta flag is set", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-4-7",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(10.0);
            expect(model.info.outputPrice).toBe(37.5);
            expect(model.betas).toContain("context-1m-2025-08-07");
        });
        it("should enable 1M context for Claude Opus 4.8 when beta flag is set", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-4-8",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(10.0);
            expect(model.info.outputPrice).toBe(37.5);
            expect(model.info.supportsTemperature).toBe(false);
            expect(model.betas).toContain("context-1m-2025-08-07");
        });
        it("should return Claude Fable 5 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-fable-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-fable-5");
            expect(model.info.maxTokens).toBe(8192);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should return Claude Fable 5.1 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-fable-5-1",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-fable-5-1");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.cacheReadsPrice).toBe(0.25);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should return Claude Sonnet 5 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-sonnet-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-5");
            expect(model.info.maxTokens).toBe(8192);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should return Claude Sonnet 5.5 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-sonnet-5-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-sonnet-5-5");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(2.0);
            expect(model.info.outputPrice).toBe(10.0);
            expect(model.info.cacheWritesPrice).toBe(2.5);
            expect(model.info.cacheReadsPrice).toBe(0.1);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should return Claude Opus 5 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-opus-5");
            expect(model.info.maxTokens).toBe(8192);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should return Claude Opus 5.5 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-5-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-opus-5-5");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(4.0);
            expect(model.info.outputPrice).toBe(20.0);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should return Claude Haiku 5.5 model info", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-haiku-5-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const model = handler.getModel();
            expect(model.id).toBe("claude-haiku-5-5");
            expect(model.info.maxTokens).toBe(128_000);
            expect(model.info.contextWindow).toBe(1_000_000);
            expect(model.info.inputPrice).toBe(0.1);
            expect(model.info.outputPrice).toBe(0.5);
            expect(model.info.supportsReasoningBinary).toBe(true);
            expect(model.info.supportsReasoningBudget).toBe(true);
            expect(model.info.supportsPromptCache).toBe(true);
            expect(model.info.supportsTemperature).toBe(false);
        });
        it("should not enable 1M context when flag is disabled", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: VERTEX_1M_CONTEXT_MODEL_IDS[0],
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: false,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(200_000);
            expect(model.info.inputPrice).toBe(3.0);
            expect(model.info.outputPrice).toBe(15.0);
            expect(model.betas).toBeUndefined();
        });
        it("should not enable 1M context for non-supported models even with flag", () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const model = handler.getModel();
            expect(model.info.contextWindow).toBe(200_000);
            expect(model.betas).toBeUndefined();
        });
    });
    describe("1M context beta header", () => {
        const mockMessages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        const systemPrompt = "You are a helpful assistant";
        it("should include anthropic-beta header when 1M context is enabled", async () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: VERTEX_1M_CONTEXT_MODEL_IDS[0],
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: true,
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            await collectStream(stream);
            // Verify the API was called with the beta header
            expect(mockCreate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
                headers: { "anthropic-beta": "context-1m-2025-08-07" },
            }));
        });
        it("should not include anthropic-beta header when 1M context is disabled", async () => {
            const handler = new AnthropicVertexHandler({
                apiModelId: VERTEX_1M_CONTEXT_MODEL_IDS[0],
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                vertex1MContext: false,
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, mockMessages);
            await collectStream(stream);
            // Verify the API was called without the beta header
            expect(mockCreate).toHaveBeenCalledWith(expect.anything(), undefined);
        });
    });
    describe("thinking model configuration", () => {
        it("should configure thinking for models with :thinking suffix", () => {
            const thinkingHandler = new AnthropicVertexHandler({
                apiModelId: "claude-3-7-sonnet@20250219:thinking",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                modelMaxTokens: 16384,
                modelMaxThinkingTokens: 4096,
            });
            const modelInfo = thinkingHandler.getModel();
            expect(modelInfo.id).toBe("claude-3-7-sonnet@20250219");
            expect(modelInfo.reasoningBudget).toBe(4096);
            expect(modelInfo.temperature).toBe(1.0); // Thinking requires temperature 1.0.
        });
        it("should calculate thinking budget correctly", () => {
            // Test with explicit thinking budget
            const handlerWithBudget = new AnthropicVertexHandler({
                apiModelId: "claude-3-7-sonnet@20250219:thinking",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                modelMaxTokens: 16384,
                modelMaxThinkingTokens: 5000,
            });
            expect(handlerWithBudget.getModel().reasoningBudget).toBe(5000);
            // Test with default thinking budget (80% of max tokens)
            const handlerWithDefaultBudget = new AnthropicVertexHandler({
                apiModelId: "claude-3-7-sonnet@20250219:thinking",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                modelMaxTokens: 10000,
            });
            expect(handlerWithDefaultBudget.getModel().reasoningBudget).toBe(8000); // 80% of 10000
            // Test with minimum thinking budget (should be at least 1024)
            const handlerWithSmallMaxTokens = new AnthropicVertexHandler({
                apiModelId: "claude-3-7-sonnet@20250219:thinking",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                modelMaxTokens: 1000, // This would result in 800 tokens for thinking, but minimum is 1024
            });
            expect(handlerWithSmallMaxTokens.getModel().reasoningBudget).toBe(1024);
        });
        it("should pass thinking configuration to API", async () => {
            const thinkingHandler = new AnthropicVertexHandler({
                apiModelId: "claude-3-7-sonnet@20250219:thinking",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                modelMaxTokens: 16384,
                modelMaxThinkingTokens: 4096,
            });
            const mockCreate = vitest.fn().mockImplementation(async (options) => {
                if (!options.stream) {
                    return {
                        id: "test-completion",
                        content: [{ type: "text", text: "Test response" }],
                        role: "assistant",
                        model: options.model,
                        usage: { input_tokens: 10, output_tokens: 5 },
                    };
                }
                return asyncStreamFrom([
                    { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
                ]);
            });
            thinkingHandler["client"].messages.create = mockCreate;
            await thinkingHandler
                .createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }])
                .next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "enabled", budget_tokens: 4096 },
                temperature: 1.0, // Thinking requires temperature 1.0
            }), undefined);
        });
        it("should use adaptive thinking for Claude Opus 4.8", async () => {
            const opus48Handler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-4-8",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            opus48Handler["client"].messages.create = mockCreate;
            await opus48Handler
                .createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }])
                .next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Fable 5", async () => {
            const fableHandler = new AnthropicVertexHandler({
                apiModelId: "claude-fable-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            fableHandler["client"].messages.create = mockCreate;
            await fableHandler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }]).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Fable 5.1", async () => {
            const fableHandler = new AnthropicVertexHandler({
                apiModelId: "claude-fable-5-1",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            fableHandler["client"].messages.create = mockCreate;
            await fableHandler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }]).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Sonnet 5", async () => {
            const sonnetHandler = new AnthropicVertexHandler({
                apiModelId: "claude-sonnet-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            sonnetHandler["client"].messages.create = mockCreate;
            await sonnetHandler
                .createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }])
                .next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it.each([true, false, undefined])("maps Sonnet 5.5 reasoning selection %s", async (enableReasoningEffort) => {
            const sonnetHandler = new AnthropicVertexHandler({
                apiModelId: "claude-sonnet-5-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            sonnetHandler["client"].messages.create = mockCreate;
            await sonnetHandler
                .createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }])
                .next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: enableReasoningEffort
                    ? { type: "adaptive", display: "summarized" }
                    : { type: "between_tools" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Opus 5", async () => {
            const opusHandler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            opusHandler["client"].messages.create = mockCreate;
            await opusHandler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }]).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Haiku 5.5", async () => {
            const haikuHandler = new AnthropicVertexHandler({
                apiModelId: "claude-haiku-5-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest.fn().mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 50 } } },
                { type: "text_delta", delta: { type: "text_delta", text: "Hello" } },
            ]));
            haikuHandler["client"].messages.create = mockCreate;
            await haikuHandler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }]).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should use adaptive thinking for Claude Opus 5.5", async () => {
            const opusHandler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-5-5",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest
                .fn()
                .mockImplementation(async () => asyncStreamFrom([
                { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } },
            ]));
            opusHandler["client"].messages.create = mockCreate;
            await opusHandler.createMessage("You are a helpful assistant", [{ role: "user", content: "Hello" }]).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                thinking: { type: "adaptive", display: "summarized" },
            }), undefined);
            const request = mockCreate.mock.calls[0][0];
            expect(request.thinking).not.toHaveProperty("budget_tokens");
            expect(request.temperature).toBeUndefined();
        });
        it("should surface thinking_tokens from output_tokens_details in usage chunks", async () => {
            const thinkingTokensHandler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-4-8",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest.fn().mockImplementation(async () => asyncStreamFrom([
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
                    type: "message_delta",
                    usage: {
                        output_tokens: 200,
                        output_tokens_details: {
                            thinking_tokens: 150,
                        },
                    },
                },
            ]));
            // Object.assign avoids the SDK's streaming-overload cast that a direct property assignment would require
            Object.assign(thinkingTokensHandler["client"].messages, { create: mockCreate });
            const stream = thinkingTokensHandler.createMessage("You are a helpful assistant", [
                { role: "user", content: "Hello" },
            ]);
            const chunks = await collectStream(stream);
            expect(chunks).toEqual([
                {
                    type: "usage",
                    inputTokens: 100,
                    outputTokens: 10,
                    reasoningTokens: 5,
                },
                {
                    type: "usage",
                    inputTokens: 0,
                    outputTokens: 200,
                    reasoningTokens: 150,
                },
            ]);
        });
        it("should omit reasoningTokens when output_tokens_details.thinking_tokens is unset", async () => {
            const noThinkingDetailsHandler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-4-8",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest.fn().mockImplementation(async () => asyncStreamFrom([
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 100,
                            output_tokens: 10,
                        },
                    },
                },
                {
                    type: "message_delta",
                    usage: {
                        output_tokens: 200,
                    },
                },
            ]));
            // Object.assign avoids the SDK's streaming-overload cast that a direct property assignment would require
            Object.assign(noThinkingDetailsHandler["client"].messages, { create: mockCreate });
            const stream = noThinkingDetailsHandler.createMessage("You are a helpful assistant", [
                { role: "user", content: "Hello" },
            ]);
            const chunks = await collectStream(stream);
            expect(chunks).toEqual([
                {
                    type: "usage",
                    inputTokens: 100,
                    outputTokens: 10,
                },
                {
                    type: "usage",
                    inputTokens: 0,
                    outputTokens: 200,
                },
            ]);
            // Property absence, not just undefined: toEqual ignores own properties whose
            // value is undefined, so a regression that adds `reasoningTokens: undefined`
            // to either chunk must fail these assertions.
            expect(chunks[0]).not.toHaveProperty("reasoningTokens");
            expect(chunks[1]).not.toHaveProperty("reasoningTokens");
        });
        it("should preserve a zero-valued thinking_tokens in message_start and message_delta usage chunks", async () => {
            const zeroThinkingHandler = new AnthropicVertexHandler({
                apiModelId: "claude-opus-4-8",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
                enableReasoningEffort: true,
            });
            const mockCreate = vitest.fn().mockImplementation(async () => asyncStreamFrom([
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
                    type: "message_delta",
                    usage: {
                        output_tokens: 200,
                        output_tokens_details: {
                            thinking_tokens: 0,
                        },
                    },
                },
            ]));
            // Object.assign avoids the SDK's streaming-overload cast that a direct property assignment would require
            Object.assign(zeroThinkingHandler["client"].messages, { create: mockCreate });
            const stream = zeroThinkingHandler.createMessage("You are a helpful assistant", [
                { role: "user", content: "Hello" },
            ]);
            const chunks = await collectStream(stream);
            // A zero-valued `thinking_tokens` is valid numeric telemetry (the
            // model skipped thinking this turn); both usage chunks must preserve
            // it as 0 rather than dropping it via a truthiness check.
            expect(chunks).toEqual([
                {
                    type: "usage",
                    inputTokens: 100,
                    outputTokens: 10,
                    reasoningTokens: 0,
                },
                {
                    type: "usage",
                    inputTokens: 0,
                    outputTokens: 200,
                    reasoningTokens: 0,
                },
            ]);
        });
    });
    describe("native tool calling", () => {
        const systemPrompt = "You are a helpful assistant";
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
        it("should include tools in request when native protocol is used", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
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
                tool_choice: { type: "auto", disable_parallel_tool_use: false },
            }), undefined);
        });
        it("should include tools when tools are provided", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
                {
                    type: "message_start",
                    message: {
                        usage: {
                            input_tokens: 10,
                            output_tokens: 0,
                        },
                    },
                },
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
            const stream = handler.createMessage(systemPrompt, messages, {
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
            }), undefined);
        });
        it("should handle tool_use blocks in stream and emit tool_call_partial", async () => {
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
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
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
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
            handler = new AnthropicVertexHandler({
                apiModelId: "claude-3-5-sonnet-v2@20241022",
                vertexProjectId: "test-project",
                vertexRegion: "us-central1",
            });
            const mockStream = [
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
            ];
            const asyncIterator = asyncStreamFrom(mockStream);
            const mockCreate = vitest.fn().mockResolvedValue(asyncIterator);
            handler["client"].messages.create = mockCreate;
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
});
//# sourceMappingURL=anthropic-vertex.spec.js.map