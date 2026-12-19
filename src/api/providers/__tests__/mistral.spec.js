// Mock TelemetryService - must come before other imports
const mockCaptureException = vi.hoisted(() => vi.fn());
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: mockCaptureException,
        },
    },
}));
// Mock Mistral client - must come before other imports
const mockCreate = vi.fn();
const mockComplete = vi.fn();
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
vi.mock("@mistralai/mistralai", () => {
    return {
        Mistral: vi.fn().mockImplementation(function () {
            return {
                chat: {
                    stream: mockCreate.mockImplementation(async (_options) => asyncStreamFrom([
                        {
                            data: {
                                choices: [
                                    {
                                        delta: { content: "Test response" },
                                        index: 0,
                                    },
                                ],
                            },
                        },
                    ])),
                    complete: mockComplete.mockImplementation(async (_options) => {
                        return {
                            choices: [
                                {
                                    message: {
                                        content: "Test response",
                                    },
                                },
                            ],
                        };
                    }),
                },
            };
        }),
    };
});
import { MistralHandler } from "../mistral";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { mistralModels } from "@roo-code/types";
import { calculateApiCostOpenAI } from "../../../shared/cost";
import { flushMacrotasks } from "../../../test-utils/timers";
import { withSettleGuard } from "../../../test-utils/settle-guard";
describe("MistralHandler", () => {
    let handler;
    let mockOptions;
    beforeEach(() => {
        mockOptions = {
            apiModelId: "codestral-latest", // Update to match the actual model ID
            mistralApiKey: "test-api-key",
            includeMaxTokens: true,
            modelTemperature: 0,
        };
        handler = new MistralHandler(mockOptions);
        mockCreate.mockClear();
        mockComplete.mockClear();
        mockCaptureException.mockClear();
    });
    describe("constructor", () => {
        it("should initialize with provided options", () => {
            expect(handler).toBeInstanceOf(MistralHandler);
            expect(handler.getModel().id).toBe(mockOptions.apiModelId);
        });
        it("should throw error if API key is missing", () => {
            expect(() => {
                new MistralHandler({
                    ...mockOptions,
                    mistralApiKey: undefined,
                });
            }).toThrow("Mistral API key is required");
        });
        it("should use custom base URL if provided", () => {
            const customBaseUrl = "https://custom.mistral.ai/v1";
            const handlerWithCustomUrl = new MistralHandler({
                ...mockOptions,
                mistralCodestralUrl: customBaseUrl,
            });
            expect(handlerWithCustomUrl).toBeInstanceOf(MistralHandler);
        });
    });
    describe("getModel", () => {
        it("should return correct model info", () => {
            const model = handler.getModel();
            expect(model.id).toBe(mockOptions.apiModelId);
            expect(model.info).toBeDefined();
            expect(model.info.supportsPromptCache).toBe(false);
        });
    });
    describe("createMessage", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [{ type: "text", text: "Hello!" }],
            },
        ];
        it("should create message successfully", async () => {
            const iterator = handler.createMessage(systemPrompt, messages);
            const result = await iterator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                model: mockOptions.apiModelId,
                messages: expect.any(Array),
                maxTokens: expect.any(Number),
                temperature: 0,
                // Tools are now always present (minimum 6 from ALWAYS_AVAILABLE_TOOLS)
                tools: expect.any(Array),
                toolChoice: "any",
            }), expect.objectContaining({ fetchOptions: { signal: expect.any(AbortSignal) } }));
            expect(result.value).toBeDefined();
            expect(result.done).toBe(false);
        });
        it("should handle streaming response correctly", async () => {
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                if ("text" in chunk) {
                    results.push(chunk);
                }
            }
            expect(results.length).toBeGreaterThan(0);
            expect(results[0].text).toBe("Test response");
        });
        it("should handle errors gracefully", async () => {
            mockCreate.mockRejectedValueOnce(new Error("API Error"));
            await expect(handler.createMessage(systemPrompt, messages).next()).rejects.toThrow("API Error");
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "API Error",
                provider: "Mistral",
                operation: "createMessage",
            }));
        });
        it("should handle thinking content as reasoning chunks", async () => {
            // Mock stream with thinking content matching new SDK structure
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    content: [
                                        {
                                            type: "thinking",
                                            thinking: [{ type: "text", text: "Let me think about this..." }],
                                        },
                                        { type: "text", text: "Here's the answer" },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                if ("text" in chunk) {
                    results.push(chunk);
                }
            }
            expect(results).toHaveLength(2);
            expect(results[0]).toEqual({ type: "reasoning", text: "Let me think about this..." });
            expect(results[1]).toEqual({ type: "text", text: "Here's the answer" });
        });
        it("should handle mixed content arrays correctly", async () => {
            // Mock stream with mixed content matching new SDK structure
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    content: [
                                        { type: "text", text: "First text" },
                                        {
                                            type: "thinking",
                                            thinking: [{ type: "text", text: "Some reasoning" }],
                                        },
                                        { type: "text", text: "Second text" },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                if ("text" in chunk) {
                    results.push(chunk);
                }
            }
            expect(results).toHaveLength(3);
            expect(results[0]).toEqual({ type: "text", text: "First text" });
            expect(results[1]).toEqual({ type: "reasoning", text: "Some reasoning" });
            expect(results[2]).toEqual({ type: "text", text: "Second text" });
        });
        it("should ignore non-string, non-array delta content", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([{ data: { choices: [{ delta: { content: 42 }, index: 0 }] } }]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(0);
        });
        it("should ignore a thinking chunk with no thinking payload", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    data: {
                        choices: [{ delta: { content: [{ type: "thinking", thinking: undefined }] }, index: 0 }],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(0);
        });
        it("should ignore non-text thinking parts", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    content: [
                                        {
                                            type: "thinking",
                                            thinking: [{ type: "reference", text: "A reference" }],
                                        },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(0);
        });
        it("should yield text for a text chunk that also carries a stray thinking payload", async () => {
            // Dispatch is on chunk.type, not on payload presence: a text chunk with a
            // stray thinking array must be emitted as text, never as reasoning.
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    content: [
                                        {
                                            type: "text",
                                            text: "hello",
                                            thinking: [{ type: "text", text: "reason" }],
                                        },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(1);
            expect(results[0]).toEqual({ type: "text", text: "hello" });
        });
        it("should ignore a non-text chunk that carries a text payload", async () => {
            // Dispatch is on chunk.type, not on payload presence: an unknown chunk
            // type with a truthy text payload must not be emitted as text.
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                { data: { choices: [{ delta: { content: [{ type: "other", text: "leak" }] }, index: 0 }] } },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(0);
        });
        it("should ignore empty text chunks and unknown chunk types", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    content: [{ type: "text", text: "" }, { type: "other" }],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(0);
        });
        it("should yield a tool call partial without function details when only an id is provided", async () => {
            mockCreate.mockImplementationOnce(async () => asyncStreamFrom([
                {
                    data: {
                        choices: [{ delta: { toolCalls: [{ id: "t1" }] }, index: 0 }],
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(1);
            expect(results[0]).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: "t1",
                name: undefined,
                arguments: undefined,
            });
        });
        it("should yield a usage chunk when the stream event carries usage data", async () => {
            // The final event carries usage without any delta content; the handler
            // must translate it into a usage chunk with the reported token counts.
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: { content: "Test response" },
                                index: 0,
                            },
                        ],
                    },
                },
                {
                    data: {
                        choices: [],
                        usage: { promptTokens: 12, completionTokens: 34 },
                    },
                },
            ]));
            const iterator = handler.createMessage(systemPrompt, messages);
            const results = [];
            for await (const chunk of iterator) {
                results.push(chunk);
            }
            expect(results).toHaveLength(2);
            expect(results[0]).toEqual({ type: "text", text: "Test response" });
            expect(results[1]).toEqual({ type: "usage", inputTokens: 12, outputTokens: 34 });
        });
        it("reports cache reads from prompt_tokens_details.cached_tokens without inflating input tokens", async () => {
            // Mistral's documented wire shape: prompt_tokens is the TOTAL input
            // count and cached_tokens is the cached subset. The pinned SDK has no
            // typed field for the details object, so it arrives under
            // additionalProperties after the SDK parse.
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [{ delta: { content: "Test response" }, index: 0 }],
                    },
                },
                {
                    data: {
                        choices: [],
                        usage: {
                            promptTokens: 1013,
                            completionTokens: 30,
                            additionalProperties: { prompt_tokens_details: { cached_tokens: 1008 } },
                        },
                    },
                },
            ]));
            const results = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(results[1]).toEqual({
                type: "usage",
                inputTokens: 1013,
                outputTokens: 30,
                cacheReadTokens: 1008,
            });
        });
        it("omits cacheReadTokens when the usage carries no cached_tokens detail", async () => {
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [],
                        usage: { promptTokens: 12, completionTokens: 34 },
                    },
                },
            ]));
            const results = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(results[0]).toEqual({ type: "usage", inputTokens: 12, outputTokens: 34 });
        });
        it("omits cacheReadTokens when cached_tokens is zero", async () => {
            // Mistral reports 0 (or omits the field) when nothing was served from
            // cache; a zero read must not become a reported cache-read chunk field.
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [],
                        usage: {
                            promptTokens: 1013,
                            completionTokens: 30,
                            additionalProperties: { prompt_tokens_details: { cached_tokens: 0 } },
                        },
                    },
                },
            ]));
            const results = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(results[0]).toEqual({ type: "usage", inputTokens: 1013, outputTokens: 30 });
        });
        it("ignores a non-integer cached_tokens value", async () => {
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [],
                        usage: {
                            promptTokens: 1013,
                            completionTokens: 30,
                            additionalProperties: { prompt_tokens_details: { cached_tokens: 100.5 } },
                        },
                    },
                },
            ]));
            const results = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(results[0]).toEqual({ type: "usage", inputTokens: 1013, outputTokens: 30 });
        });
        it("drops cached_tokens that exceed prompt_tokens instead of billing an impossible read", async () => {
            // Subset guard, mirroring the OpenAI sibling that reads the same nested
            // field (openai.ts:304-313): a malformed upstream count larger than the
            // prompt total must not bill reads at 0.1x or surface cacheReads > tokensIn.
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [],
                        usage: {
                            promptTokens: 100,
                            completionTokens: 30,
                            additionalProperties: { prompt_tokens_details: { cached_tokens: 1008 } },
                        },
                    },
                },
            ]));
            const results = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(results[0]).toEqual({ type: "usage", inputTokens: 100, outputTokens: 30 });
        });
        it("keeps a cached_tokens value equal to prompt_tokens (inclusive subset bound)", async () => {
            // The sibling guard is `<=`, not `<`: a fully cached prompt is valid.
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [],
                        usage: {
                            promptTokens: 1008,
                            completionTokens: 30,
                            additionalProperties: { prompt_tokens_details: { cached_tokens: 1008 } },
                        },
                    },
                },
            ]));
            const results = await collectStream(handler.createMessage(systemPrompt, messages));
            expect(results[0]).toEqual({
                type: "usage",
                inputTokens: 1008,
                outputTokens: 30,
                cacheReadTokens: 1008,
            });
        });
        it("bills a cached read at 0.1x and the uncached remainder at full input price", async () => {
            // End-to-end cost proof for the coupled change: the reported usage
            // chunk from the handler feeds calculateApiCostOpenAI, which subtracts
            // the reported reads from prompt_tokens and bills them at cacheReadsPrice.
            const info = mistralModels["mistral-large-latest"];
            const inputTokens = 1013;
            const cachedTokens = 1008;
            const outputTokens = 30;
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [],
                        usage: {
                            promptTokens: inputTokens,
                            completionTokens: outputTokens,
                            additionalProperties: { prompt_tokens_details: { cached_tokens: cachedTokens } },
                        },
                    },
                },
            ]));
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            const usage = chunks.find((chunk) => chunk.type === "usage");
            expect(usage).toMatchObject({ type: "usage", inputTokens, outputTokens, cacheReadTokens: cachedTokens });
            const { totalCost } = calculateApiCostOpenAI(info, inputTokens, outputTokens, 0, usage?.type === "usage" ? usage.cacheReadTokens : undefined);
            const uncachedCost = ((inputTokens - cachedTokens) / 1_000_000) * info.inputPrice;
            const cachedCost = (cachedTokens / 1_000_000) * info.cacheReadsPrice;
            const outputCost = (outputTokens / 1_000_000) * info.outputPrice;
            expect(totalCost).toBeCloseTo(uncachedCost + cachedCost + outputCost, 12);
            // Pin the two wrong variants this PR pairs together, so neither can
            // regress alone: reporting reads with no price bills them at $0, and
            // billing the full prompt at inputPrice over-reports by 9x on the
            // cached fraction.
            const mappingWithoutPrice = calculateApiCostOpenAI({ ...info, cacheReadsPrice: undefined }, inputTokens, outputTokens, 0, cachedTokens);
            expect(mappingWithoutPrice.totalCost).toBeLessThan(totalCost);
            const noMapping = calculateApiCostOpenAI(info, inputTokens, outputTokens, 0, undefined);
            expect(noMapping.totalCost).toBeGreaterThan(totalCost);
            expect(noMapping.totalCost - totalCost).toBeCloseTo((cachedTokens / 1_000_000) * (info.inputPrice - info.cacheReadsPrice), 12);
        });
    });
    it("wraps an Error raised by the stream iterator during for await", async () => {
        mockCreate.mockImplementationOnce(async () => (async function* () {
            yield { data: { choices: [{ delta: { content: "partial" }, index: 0 }] } };
            throw new Error("stream exploded");
        })());
        await expect(collectStream(handler.createMessage("system", [{ role: "user", content: "hello" }]))).rejects.toThrow("Mistral completion error: stream exploded");
        // The provider reports the failure once through telemetry, with the original message.
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
        expect(mockCaptureException.mock.calls[0][0].message).toContain("stream exploded");
    });
    it("wraps a non-Error value raised by the stream iterator during for await", async () => {
        mockCreate.mockImplementationOnce(async () => (async function* () {
            yield { data: { choices: [{ delta: { content: "partial" }, index: 0 }] } };
            throw 42;
        })());
        await expect(collectStream(handler.createMessage("system", [{ role: "user", content: "hello" }]))).rejects.toThrow("Mistral completion error: 42");
        expect(mockCaptureException).toHaveBeenCalledTimes(1);
        expect(mockCaptureException.mock.calls[0][0].message).toContain("42");
    });
    describe("native tool calling", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [{ type: "text", text: "What's the weather?" }],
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
        it("should include tools in request by default (native is default)", async () => {
            const metadata = {
                taskId: "test-task",
                tools: mockTools,
            };
            const iterator = handler.createMessage(systemPrompt, messages, metadata);
            await iterator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tools: expect.arrayContaining([
                    expect.objectContaining({
                        type: "function",
                        function: expect.objectContaining({
                            name: "get_weather",
                            description: "Get the current weather",
                            parameters: expect.any(Object),
                        }),
                    }),
                ]),
                toolChoice: "any",
            }), expect.objectContaining({ fetchOptions: { signal: expect.any(AbortSignal) } }));
        });
        it("should always include tools in request (tools are always present after PR #10841)", async () => {
            const metadata = {
                taskId: "test-task",
            };
            const iterator = handler.createMessage(systemPrompt, messages, metadata);
            await iterator.next();
            // Tools are now always present (minimum 6 from ALWAYS_AVAILABLE_TOOLS)
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                tools: expect.any(Array),
                toolChoice: "any",
            }), expect.objectContaining({ fetchOptions: { signal: expect.any(AbortSignal) } }));
        });
        it("should handle tool calls in streaming response", async () => {
            // Mock stream with tool calls
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    toolCalls: [
                                        {
                                            id: "call_123",
                                            type: "function",
                                            function: {
                                                name: "get_weather",
                                                arguments: '{"location":"New York"}',
                                            },
                                        },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const metadata = {
                taskId: "test-task",
                tools: mockTools,
            };
            const iterator = handler.createMessage(systemPrompt, messages, metadata);
            const results = [];
            for await (const chunk of iterator) {
                if (chunk.type === "tool_call_partial") {
                    results.push(chunk);
                }
            }
            expect(results).toHaveLength(1);
            expect(results[0]).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: "call_123",
                name: "get_weather",
                arguments: '{"location":"New York"}',
            });
        });
        it("should handle multiple tool calls in a single response", async () => {
            // Mock stream with multiple tool calls
            mockCreate.mockImplementationOnce(async (_options) => asyncStreamFrom([
                {
                    data: {
                        choices: [
                            {
                                delta: {
                                    toolCalls: [
                                        {
                                            id: "call_1",
                                            type: "function",
                                            function: {
                                                name: "get_weather",
                                                arguments: '{"location":"NYC"}',
                                            },
                                        },
                                        {
                                            id: "call_2",
                                            type: "function",
                                            function: {
                                                name: "get_weather",
                                                arguments: '{"location":"LA"}',
                                            },
                                        },
                                    ],
                                },
                                index: 0,
                            },
                        ],
                    },
                },
            ]));
            const metadata = {
                taskId: "test-task",
                tools: mockTools,
            };
            const iterator = handler.createMessage(systemPrompt, messages, metadata);
            const results = [];
            for await (const chunk of iterator) {
                if (chunk.type === "tool_call_partial") {
                    results.push(chunk);
                }
            }
            expect(results).toHaveLength(2);
            expect(results[0]).toEqual({
                type: "tool_call_partial",
                index: 0,
                id: "call_1",
                name: "get_weather",
                arguments: '{"location":"NYC"}',
            });
            expect(results[1]).toEqual({
                type: "tool_call_partial",
                index: 1,
                id: "call_2",
                name: "get_weather",
                arguments: '{"location":"LA"}',
            });
        });
        it("should always set toolChoice to 'any' when tools are provided", async () => {
            // Even if tool_choice is provided in metadata, we override it to "any"
            const metadata = {
                taskId: "test-task",
                tools: mockTools,
                tool_choice: "auto", // This should be ignored
            };
            const iterator = handler.createMessage(systemPrompt, messages, metadata);
            await iterator.next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                toolChoice: "any",
            }), expect.objectContaining({ fetchOptions: { signal: expect.any(AbortSignal) } }));
        });
    });
    describe("completePrompt", () => {
        it("should complete prompt successfully", async () => {
            const prompt = "Test prompt";
            const result = await handler.completePrompt(prompt);
            expect(mockComplete).toHaveBeenCalledWith({
                model: mockOptions.apiModelId,
                messages: [{ role: "user", content: prompt }],
                temperature: 0,
            }, undefined);
            expect(result).toBe("Test response");
        });
        it("should filter out thinking content in completePrompt", async () => {
            mockComplete.mockImplementationOnce(async (_options) => {
                return {
                    choices: [
                        {
                            message: {
                                content: [
                                    { type: "thinking", text: "Let me think..." },
                                    { type: "text", text: "Answer part 1" },
                                    { type: "text", text: "Answer part 2" },
                                ],
                            },
                        },
                    ],
                };
            });
            const prompt = "Test prompt";
            const result = await handler.completePrompt(prompt);
            expect(result).toBe("Answer part 1Answer part 2");
        });
        it("should handle errors in completePrompt", async () => {
            mockComplete.mockRejectedValueOnce(new Error("API Error"));
            await expect(handler.completePrompt("Test prompt")).rejects.toThrow("Mistral completion error: API Error");
        });
        it("should wrap a non-abort error when options are provided without an abort signal", async () => {
            // options is a defined object lacking abortSignal: the optional-chaining
            // guard must not crash reading a missing abortSignal before wrapping the
            // provider error.
            mockComplete.mockRejectedValueOnce(new Error("boom"));
            await expect(handler.completePrompt("Test prompt", { timeoutMs: 5000 })).rejects.toThrow("Mistral completion error: boom");
        });
        it("should pass abort signal through to client", async () => {
            const controller = new AbortController();
            mockComplete.mockResolvedValueOnce({
                choices: [{ message: { content: "response" } }],
            });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            expect(mockComplete).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), {
                fetchOptions: { signal: controller.signal },
            });
        });
        it("should reject immediately with AbortError when the external signal is pre-aborted, before the request is built", async () => {
            const controller = new AbortController();
            controller.abort();
            const error = await handler
                .completePrompt("Test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("This operation was aborted");
            // The fast-fail must run before the client is touched.
            expect(mockComplete).not.toHaveBeenCalled();
        });
        it("should work without options (backward compatible)", async () => {
            mockComplete.mockResolvedValueOnce({
                choices: [{ message: { content: "response" } }],
            });
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
            expect(mockComplete).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), undefined);
        });
        it("should pass a composite abort+timeout signal through to client", async () => {
            const controller = new AbortController();
            mockComplete.mockResolvedValueOnce({
                choices: [{ message: { content: "response" } }],
            });
            await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 5000 });
            const callArgs = mockComplete.mock.calls[0][1];
            expect(callArgs).toBeDefined();
            expect(callArgs?.fetchOptions?.signal).toBeInstanceOf(AbortSignal);
            // A fresh composite signal — not the external signal forwarded by reference.
            expect(callArgs?.fetchOptions?.signal).not.toBe(controller.signal);
            expect(callArgs).not.toHaveProperty("timeoutMs");
            // The external side is bridged into the composite.
            controller.abort();
            expect(callArgs?.fetchOptions?.signal?.aborted).toBe(true);
        });
        it("should pass a timeout signal through to client when no external signal is provided", async () => {
            mockComplete.mockResolvedValueOnce({
                choices: [{ message: { content: "response" } }],
            });
            await handler.completePrompt("test prompt", { timeoutMs: 3000 });
            const callArgs = mockComplete.mock.calls[0][1];
            expect(callArgs).toBeDefined();
            expect(callArgs?.fetchOptions?.signal).toBeInstanceOf(AbortSignal);
            expect(callArgs).not.toHaveProperty("timeoutMs");
        });
        it("should bridge the per-request timeout into the composite signal", async () => {
            let capturedSignal;
            mockComplete.mockImplementationOnce((_options, requestOptions) => {
                capturedSignal = requestOptions?.fetchOptions?.signal;
                return Promise.resolve({
                    choices: [{ message: { content: "response" } }],
                });
            });
            await handler.completePrompt("test prompt", { timeoutMs: 200 });
            expect(capturedSignal).toBeInstanceOf(AbortSignal);
            // The timeout side fires on its own: the self-managed AbortSignal.timeout
            // aborts the captured signal after the 200ms per-request deadline.
            await vi.waitFor(() => {
                expect(capturedSignal?.aborted).toBe(true);
            });
        });
        it("should omit the timeout option for timeoutMs=0 (0 disables the timeout)", async () => {
            mockComplete.mockResolvedValueOnce({
                choices: [{ message: { content: "response" } }],
            });
            await handler.completePrompt("test prompt", { timeoutMs: 0 });
            expect(mockComplete).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), undefined);
        });
        it("should surface a standard AbortError when the signal is aborted while the request is in flight", async () => {
            const controller = new AbortController();
            // The request stays pending until the external signal aborts it; the
            // mock rejects with a plain (non-abort) error once the signal has
            // aborted, so the catch block must classify it via signal.aborted.
            mockComplete.mockImplementationOnce(() => {
                return new Promise((_resolve, reject) => {
                    const fail = () => reject(new Error("API Error"));
                    if (controller.signal.aborted) {
                        fail();
                        return;
                    }
                    controller.signal.addEventListener("abort", fail, { once: true });
                });
            });
            const promise = handler.completePrompt("Test prompt", { abortSignal: controller.signal });
            // Abort after entry — the pre-abort fast-fail must not apply, and the
            // catch block handles the failure.
            controller.abort();
            const error = await promise.catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
        });
        it("should surface a TimeoutError when the per-request timeout fires", async () => {
            vi.useFakeTimers();
            // The merged deadline uses native AbortSignal.timeout; drive it with fake
            // timers so the test is deterministic and does not wait in real time.
            const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms = 0) => {
                const controller = new AbortController();
                // eslint-disable-next-line no-restricted-globals -- vi.useFakeTimers drives this timer
                setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
                return controller.signal;
            });
            try {
                mockComplete.mockImplementation((_options, requestOptions) => new Promise((_resolve, reject) => {
                    // The SDK rejects with its own RequestTimeoutError when the
                    // fetch signal aborts, which does not match the abort-name checks.
                    const fail = () => reject(Object.assign(new Error("Request timed out"), { name: "RequestTimeoutError" }));
                    const signal = requestOptions?.fetchOptions?.signal;
                    if (signal?.aborted) {
                        fail();
                        return;
                    }
                    signal?.addEventListener("abort", fail, { once: true });
                }));
                const promise = handler.completePrompt("Test prompt", { timeoutMs: 100 });
                const assertion = expect(promise).rejects.toMatchObject({
                    name: "TimeoutError",
                    message: "The Mistral completion request timed out",
                });
                await vi.advanceTimersByTimeAsync(150);
                await assertion;
                // A timeout is not a user cancellation but still not a provider failure.
                expect(mockCaptureException).not.toHaveBeenCalled();
            }
            finally {
                timeoutSpy.mockRestore();
                vi.useRealTimers();
            }
        });
        it("keeps TimeoutError when the timeout fires before a later caller abort", async () => {
            vi.useFakeTimers();
            const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms = 0) => {
                const controller = new AbortController();
                // eslint-disable-next-line no-restricted-globals -- vi.useFakeTimers drives this timer
                setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
                return controller.signal;
            });
            const caller = new AbortController();
            let rejectRequest;
            try {
                // Control rejection explicitly: advance the timeout, abort the caller, then reject
                // the request. Both signals are already aborted when completePrompt's catch runs,
                // so the test really pins the first-cause classification.
                mockComplete.mockImplementation((_options, requestOptions) => new Promise((_resolve, reject) => {
                    // Attach a listener the way a real fetch does: Node's composite
                    // AbortSignal.any materializes its first-cause reason at abort time
                    // only when something is listening, and reads the live source
                    // signals otherwise.
                    requestOptions?.fetchOptions?.signal?.addEventListener("abort", () => { }, { once: true });
                    rejectRequest = reject;
                }));
                const promise = handler.completePrompt("Test prompt", { abortSignal: caller.signal, timeoutMs: 100 });
                const assertion = expect(promise).rejects.toMatchObject({ name: "TimeoutError" });
                await vi.advanceTimersByTimeAsync(120);
                caller.abort();
                expect(caller.signal.aborted).toBe(true);
                rejectRequest?.(Object.assign(new Error("Request timed out"), { name: "RequestTimeoutError" }));
                await assertion;
            }
            finally {
                timeoutSpy.mockRestore();
                vi.useRealTimers();
            }
        });
        it("keeps AbortError when the caller aborts before the timeout fires", async () => {
            vi.useFakeTimers();
            const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms = 0) => {
                const controller = new AbortController();
                // eslint-disable-next-line no-restricted-globals -- vi.useFakeTimers drives this timer
                setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
                return controller.signal;
            });
            const caller = new AbortController();
            try {
                mockComplete.mockImplementation((_options, requestOptions) => new Promise((_resolve, reject) => {
                    const signal = requestOptions?.fetchOptions?.signal;
                    const fail = () => reject(new Error("socket closed"));
                    caller.signal.addEventListener("abort", () => {
                        // Caller aborts first; the mock then rejects a plain error.
                        fail();
                    }, { once: true });
                    if (signal?.aborted)
                        fail();
                }));
                const promise = handler.completePrompt("Test prompt", { abortSignal: caller.signal, timeoutMs: 100 });
                const assertion = expect(promise).rejects.toMatchObject({ name: "AbortError" });
                caller.abort();
                await assertion;
                expect(caller.signal.aborted).toBe(true);
            }
            finally {
                timeoutSpy.mockRestore();
                vi.useRealTimers();
            }
        });
        it("should surface a standard AbortError when the SDK throws an abort error before the signal flag propagates", async () => {
            // The signal flag has not propagated yet, but the SDK rejects with its
            // own abort error: isRequestAborted must catch the error-name branch.
            mockComplete.mockRejectedValueOnce(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
            const controller = new AbortController();
            const error = await handler
                .completePrompt("Test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
        });
    });
    describe("createMessage abort signal bridging", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [{ type: "text", text: "Hello!" }],
            },
        ];
        it("should surface an AbortError when a plain SDK error arrives after the external signal aborts", async () => {
            const controller = new AbortController();
            // The SDK rejects with a plain, non-abort error after the caller
            // cancelled: the merged-signal check must still classify it as AbortError.
            mockCreate.mockImplementationOnce(async () => {
                controller.abort();
                throw new Error("socket closed");
            });
            const error = await collectStream(handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata({ abortSignal: controller.signal }))).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
            expect(mockCaptureException).not.toHaveBeenCalled();
        });
        it("should reject immediately with AbortError when the external signal is pre-aborted", async () => {
            const controller = new AbortController();
            controller.abort();
            const stream = handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("This operation was aborted");
            expect(mockCreate).not.toHaveBeenCalled();
        });
        it("should abort the in-flight stream when the external signal is triggered", async () => {
            const controller = new AbortController();
            const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
            let capturedSignal;
            mockCreate.mockImplementationOnce(async (_options, requestOptions) => {
                capturedSignal = requestOptions?.fetchOptions?.signal;
                return asyncStreamFrom([
                    {
                        data: {
                            choices: [
                                {
                                    delta: { content: "partial" },
                                    index: 0,
                                },
                            ],
                        },
                    },
                    new Promise((_resolve, reject) => {
                        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
                        if (capturedSignal?.aborted) {
                            onAbort();
                            return;
                        }
                        capturedSignal?.addEventListener("abort", onAbort, { once: true });
                    }),
                ]);
            });
            const stream = handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const collector = collectStream(stream).catch((e) => e);
            await flushMacrotasks();
            controller.abort();
            // Bound the wait so a broken abort bridge fails this test fast (and fails
            // the Stryker mutant) instead of hanging until the runner timeout.
            const error = await withSettleGuard(collector, 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
            expect(capturedSignal).toBeDefined();
            // The in-flight stream must run against a request-local merged signal, not
            // the external one forwarded by reference.
            expect(capturedSignal).not.toBe(controller.signal);
            expect(capturedSignal?.aborted).toBe(true);
            // The bridge (RequestConfigBuilder.addMergedSignal) uses AbortSignal.any,
            // so the external signal must never be managed with manual listeners.
            expect(addEventListenerSpy).not.toHaveBeenCalled();
            expect(removeEventListenerSpy).not.toHaveBeenCalled();
        });
        it("should wrap a non-abort stream failure when metadata is provided without a signal", async () => {
            mockCreate.mockRejectedValueOnce(new Error("boom"));
            const error = await collectStream(handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata())).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.message).toBe("Mistral completion error: boom");
        });
        it("should pass a live request-local signal to the stream call when no external signal is provided", async () => {
            const stream = handler.createMessage(systemPrompt, messages);
            await collectStream(stream);
            const streamOptions = mockCreate.mock.calls[0][1];
            // The request-local controller signal is always present so the provider
            // keeps its own abort handle; with no external signal it never aborts.
            expect(streamOptions?.fetchOptions?.signal).toBeInstanceOf(AbortSignal);
            expect(streamOptions?.fetchOptions?.signal?.aborted).toBe(false);
        });
    });
    describe("createMessage streaming loop abort defense", () => {
        const systemPrompt = "You are a helpful assistant.";
        const messages = [
            {
                role: "user",
                content: [{ type: "text", text: "Hello!" }],
            },
        ];
        const thinkingChunk = { type: "thinking", thinking: [{ type: "text", text: "reasoning" }] };
        const textChunk = { type: "text", text: "content" };
        function eventOf(delta, usage) {
            return {
                data: {
                    choices: [
                        {
                            delta,
                            index: 0,
                        },
                    ],
                    ...(usage ? { usage } : {}),
                },
            };
        }
        function startStream(signal, generator) {
            mockCreate.mockImplementationOnce(async () => generator);
            return handler.createMessage(systemPrompt, messages, makeCreateMessageMetadata({ abortSignal: signal }));
        }
        it("rejects with AbortError instead of yielding text content after a mid-event abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([eventOf({ content: [thinkingChunk, textChunk] })]));
            const first = await stream.next();
            expect(first.value?.type).toBe("reasoning");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
        });
        it("rejects with AbortError instead of yielding reasoning after a mid-event abort (text-first event)", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([eventOf({ content: [textChunk, thinkingChunk] })]));
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
        });
        it("rejects with AbortError instead of yielding a tool call after a mid-event abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([
                eventOf({
                    content: [thinkingChunk],
                    toolCalls: [{ id: "1", function: { name: "f", arguments: "{}" } }],
                }),
            ]));
            const first = await stream.next();
            expect(first.value?.type).toBe("reasoning");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
        });
        it("rejects with AbortError instead of yielding usage after a mid-event abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([eventOf({ content: [thinkingChunk] }, { promptTokens: 1, completionTokens: 2 })]));
            const first = await stream.next();
            expect(first.value?.type).toBe("reasoning");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
        });
        it("does not process or pull events beyond the aborted point and surfaces AbortError instead of completing the stream", async () => {
            const controller = new AbortController();
            let pulls = 0;
            const generator = (async function* () {
                pulls++;
                yield eventOf({ content: [textChunk] });
                pulls++;
                // String-content shape: its text yield is the first yield of the
                // iteration and carries no pre-yield guard, so only the top-of-loop
                // break prevents it from leaking.
                yield eventOf({ content: "buffered" });
                pulls++;
                yield eventOf({ content: [textChunk] });
            })();
            const stream = startStream(controller.signal, generator);
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The Mistral request was aborted");
            // The for-await mechanism pulls the already-buffered event before the
            // top-of-loop check runs; the break must ensure it is not processed and
            // that no event beyond it is pulled.
            expect(pulls).toBe(2);
        });
    });
});
//# sourceMappingURL=mistral.spec.js.map