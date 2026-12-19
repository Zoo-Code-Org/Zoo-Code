// pnpm --filter roo-cline test api/providers/__tests__/openrouter.spec.ts
vitest.mock("vscode", () => ({
    workspace: {
        getConfiguration: () => ({
            get: (_key, defaultValue) => defaultValue,
        }),
    },
}));
vitest.mock("../utils/timeout-config", () => ({
    getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}));
const MOCK_TIMEOUT_MS = 300_000;
import OpenAI from "openai";
import { OPENROUTER_DEFAULT_PROVIDER_NAME, openRouterDefaultModelInfo, providerIdentifiers } from "@roo-code/types";
import { ApiProviderError, extractApiProviderErrorProperties, getErrorMessage } from "@roo-code/types";
import { applyOpenRouterMoonshotK3Profile } from "../fetchers/openrouter";
import { OpenRouterHandler } from "../openrouter";
import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling";
import { Package } from "../../../shared/package";
import { makeApiHandlerOptions } from "../../../test-utils/api";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { collectStreamAndParseToolCalls } from "../../../test-utils/native-tool-call-stream";
import { clearAllMocks } from "../../../test-utils/reset";
vitest.mock("openai");
vitest.mock("delay", () => ({
    default: vitest.fn(function () {
        return Promise.resolve();
    }),
}));
const mockCaptureException = vitest.fn();
vitest.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureException: (...args) => mockCaptureException(...args),
        },
    },
}));
const { mockGetModelEndpoints } = vitest.hoisted(() => ({
    mockGetModelEndpoints: vitest.fn(),
}));
vitest.mock("../fetchers/modelEndpointCache", () => ({
    getModelEndpoints: mockGetModelEndpoints,
}));
vitest.mock("../fetchers/modelCache", () => ({
    getModels: vitest.fn().mockImplementation(function () {
        return Promise.resolve({
            "anthropic/claude-sonnet-4": {
                maxTokens: 8192,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: "Claude 3.7 Sonnet",
                thinking: false,
            },
            "anthropic/claude-sonnet-4.5": {
                maxTokens: 8192,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: "Claude 4.5 Sonnet",
                thinking: false,
            },
            "anthropic/claude-3.7-sonnet:thinking": {
                maxTokens: 128000,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 3,
                outputPrice: 15,
                cacheWritesPrice: 3.75,
                cacheReadsPrice: 0.3,
                description: "Claude 3.7 Sonnet with thinking",
            },
            "openai/gpt-4o": {
                maxTokens: 16384,
                contextWindow: 128000,
                supportsImages: true,
                supportsPromptCache: false,
                inputPrice: 2.5,
                outputPrice: 10,
                description: "GPT-4o",
            },
            "openai/o1": {
                maxTokens: 100000,
                contextWindow: 200000,
                supportsImages: true,
                supportsPromptCache: false,
                inputPrice: 15,
                outputPrice: 60,
                description: "OpenAI o1",
                excludedTools: ["existing_excluded"],
                includedTools: ["existing_included"],
            },
            // Stale cache record simulating what users cached before the Moonshot K3
            // profile existed: the fabricated 0.2 context-window max_tokens and a
            // boolean supportsReasoningEffort with no default effort.
            "moonshotai/kimi-k3": {
                maxTokens: 209716,
                contextWindow: 1000000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 0.6,
                outputPrice: 3,
                description: "Kimi K3",
                supportsReasoningEffort: true,
            },
        });
    }),
    refreshModels: vitest.fn(async (options, handler) => {
        const { getModels } = await import("../fetchers/modelCache");
        return getModels(options, handler);
    }),
}));
describe("OpenRouterHandler", () => {
    const mockOptions = makeApiHandlerOptions({
        openRouterApiKey: "test-key",
        openRouterModelId: "anthropic/claude-sonnet-4",
    });
    beforeEach(() => {
        clearAllMocks();
        // Endpoint records default to "not fetched" (same as the real guard for
        // missing options); tests that exercise the specific-provider branch
        // override this per test.
        mockGetModelEndpoints.mockResolvedValue({});
    });
    it("initializes with correct options", () => {
        const handler = new OpenRouterHandler(mockOptions);
        expect(handler).toBeInstanceOf(OpenRouterHandler);
        expect(OpenAI).toHaveBeenCalledWith({
            baseURL: "https://openrouter.ai/api/v1",
            apiKey: mockOptions.openRouterApiKey,
            defaultHeaders: {
                "HTTP-Referer": "https://github.com/Zoo-Code-Org/Zoo-Code",
                "X-Title": "Zoo Code",
                "User-Agent": `ZooCode/${Package.version}`,
            },
            timeout: MOCK_TIMEOUT_MS,
        });
    });
    describe("fetchModel", () => {
        it("returns correct model info when options are provided", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const result = await handler.fetchModel();
            expect(result).toMatchObject({
                id: mockOptions.openRouterModelId,
                maxTokens: 8192,
                temperature: 0,
                reasoningEffort: undefined,
                topP: undefined,
            });
        });
        it("returns default model info when options are not provided", async () => {
            const handler = new OpenRouterHandler({});
            const result = await handler.fetchModel();
            expect(result.id).toBe("anthropic/claude-sonnet-4.5");
            expect(result.info.supportsPromptCache).toBe(true);
        });
        it("honors custom maxTokens for thinking models", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "anthropic/claude-3.7-sonnet:thinking",
                modelMaxTokens: 32_768,
                modelMaxThinkingTokens: 16_384,
            }));
            const result = await handler.fetchModel();
            // With the new clamping logic, 128000 tokens (64% of 200000 context window)
            // gets clamped to 20% of context window: 200000 * 0.2 = 40000
            expect(result.maxTokens).toBe(40000);
            expect(result.reasoningBudget).toBeUndefined();
            expect(result.temperature).toBe(0);
        });
        it("does not honor custom maxTokens for non-thinking models", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                ...mockOptions,
                modelMaxTokens: 32_768,
                modelMaxThinkingTokens: 16_384,
            }));
            const result = await handler.fetchModel();
            expect(result.maxTokens).toBe(8192);
            expect(result.reasoningBudget).toBeUndefined();
            expect(result.temperature).toBe(0);
        });
        it("adds excludedTools and includedTools for OpenAI models", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "openai/gpt-4o",
            }));
            const result = await handler.fetchModel();
            expect(result.id).toBe("openai/gpt-4o");
            expect(result.info.excludedTools).toContain("apply_diff");
            expect(result.info.excludedTools).toContain("write_to_file");
            expect(result.info.includedTools).toContain("apply_patch");
        });
        it("merges excludedTools and includedTools with existing values for OpenAI models", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "openai/o1",
            }));
            const result = await handler.fetchModel();
            expect(result.id).toBe("openai/o1");
            // Should have the new exclusions
            expect(result.info.excludedTools).toContain("apply_diff");
            expect(result.info.excludedTools).toContain("write_to_file");
            // Should preserve existing exclusions
            expect(result.info.excludedTools).toContain("existing_excluded");
            // Should have the new inclusions
            expect(result.info.includedTools).toContain("apply_patch");
            // Should preserve existing inclusions
            expect(result.info.includedTools).toContain("existing_included");
        });
        it("does not add excludedTools or includedTools for non-OpenAI models", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "anthropic/claude-sonnet-4",
            }));
            const result = await handler.fetchModel();
            expect(result.id).toBe("anthropic/claude-sonnet-4");
            // Should NOT have the tool exclusions/inclusions
            expect(result.info.excludedTools).toBeUndefined();
            expect(result.info.includedTools).toBeUndefined();
        });
        it("applies the Moonshot K3 profile to stale cached model info", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "moonshotai/kimi-k3",
            }));
            const result = await handler.fetchModel();
            // The stale cache record carried a fabricated max_tokens (209716) and a
            // boolean supportsReasoningEffort with no default effort; the profile must
            // correct all of that before any request parameters are derived.
            expect(result.id).toBe("moonshotai/kimi-k3");
            expect(result.maxTokens).toBe(32768);
            expect(result.temperature).toBe(1);
            expect(result.reasoningEffort).toBe("high");
            expect(result.reasoning).toEqual({ effort: "high" });
            expect(result.info.maxTokens).toBe(32768);
            expect(result.info.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.info.reasoningEffort).toBe("high");
            expect(result.info.supportsTemperature).toBe(true);
            expect(result.info.defaultTemperature).toBe(1);
        });
        it("applies the Moonshot K3 profile to a stale specific-provider endpoint record", async () => {
            // Endpoint records are cached separately from the parent model cache and
            // are selected before the profile is applied. A stale endpoint record
            // (fabricated max_tokens, boolean supportsReasoningEffort, no reasoning
            // default, no temperature default) must be corrected for the selected
            // endpoint.
            mockGetModelEndpoints.mockResolvedValue({
                moonshotai: {
                    maxTokens: 209716,
                    contextWindow: 1000000,
                    supportsImages: true,
                    supportsPromptCache: true,
                    inputPrice: 0.6,
                    outputPrice: 3,
                    description: "Kimi K3 (Moonshot endpoint)",
                    supportsReasoningEffort: true,
                },
            });
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "moonshotai/kimi-k3",
                openRouterSpecificProvider: "moonshotai",
            }));
            const result = await handler.fetchModel();
            // The selected endpoint record (not the parent model cache entry) must be
            // profiled: a regression that applied the profile before endpoint
            // selection would send the stale endpoint values.
            expect(result.id).toBe("moonshotai/kimi-k3");
            expect(result.info.maxTokens).toBe(32768);
            expect(result.info.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.info.reasoningEffort).toBe("high");
            expect(result.info.supportsTemperature).toBe(true);
            expect(result.info.defaultTemperature).toBe(1);
            expect(result.maxTokens).toBe(32768);
            expect(result.temperature).toBe(1);
            expect(result.reasoningEffort).toBe("high");
            expect(result.reasoning).toEqual({ effort: "high" });
        });
    });
    describe("applyOpenRouterMoonshotK3Profile", () => {
        // Stale cache record shape: fabricated 0.2 context-window max_tokens and a
        // boolean supportsReasoningEffort with no default effort (pre-profile).
        const staleK3Record = {
            maxTokens: 209_716,
            contextWindow: 1_000_000,
            supportsImages: true,
            supportsPromptCache: true,
            inputPrice: 0.6,
            outputPrice: 3,
            description: "Kimi K3 (stale cache)",
            supportsReasoningEffort: true,
        };
        it("applies the profile to the exact moonshotai/kimi-k3 id", () => {
            const result = applyOpenRouterMoonshotK3Profile("moonshotai/kimi-k3", { ...staleK3Record });
            expect(result.maxTokens).toBe(32_768);
            expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.reasoningEffort).toBe("high");
            expect(result.supportsTemperature).toBe(true);
            expect(result.defaultTemperature).toBe(1.0);
            // Unprofiled fields pass through from the (stale) record
            expect(result.contextWindow).toBe(1_000_000);
            expect(result.description).toBe("Kimi K3 (stale cache)");
        });
        it("applies the profile to the tilde-prefixed rolling alias", () => {
            const result = applyOpenRouterMoonshotK3Profile("~moonshotai/kimi-latest", { ...staleK3Record });
            // The catalogue keeps the ~ prefix on the rolling alias id, so the profile
            // must recognize the exact string rather than a stripped or bare alias
            expect(result.maxTokens).toBe(32_768);
            expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"]);
            expect(result.reasoningEffort).toBe("high");
            expect(result.supportsTemperature).toBe(true);
            expect(result.defaultTemperature).toBe(1.0);
        });
        it("leaves non-K3 model records untouched", () => {
            const record = { ...staleK3Record };
            expect(applyOpenRouterMoonshotK3Profile("moonshotai/kimi-k2-thinking", record)).toBe(record);
        });
    });
    describe("createMessage", () => {
        it("generates correct stream chunks", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockStream = asyncStreamFrom([
                {
                    id: mockOptions.openRouterModelId,
                    choices: [{ delta: { content: "test response" } }],
                },
                {
                    id: "test-id",
                    choices: [{ delta: {} }],
                    usage: { prompt_tokens: 10, completion_tokens: 20, cost: 0.001 },
                },
            ]);
            // Mock OpenAI chat.completions.create
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const systemPrompt = "test system prompt";
            const messages = [{ role: "user", content: "test message" }];
            const chunks = await collectStream(handler.createMessage(systemPrompt, messages));
            // Verify stream chunks
            expect(chunks).toHaveLength(2); // One text chunk and one usage chunk
            expect(chunks[0]).toEqual({ type: "text", text: "test response" });
            expect(chunks[1]).toEqual({ type: "usage", inputTokens: 10, outputTokens: 20, totalCost: 0.001 });
            // Verify OpenAI client was called with correct parameters.
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                max_tokens: 8192,
                messages: [
                    {
                        content: [
                            { cache_control: { type: "ephemeral" }, text: "test system prompt", type: "text" },
                        ],
                        role: "system",
                    },
                    {
                        content: [{ cache_control: { type: "ephemeral" }, text: "test message", type: "text" }],
                        role: "user",
                    },
                ],
                model: "anthropic/claude-sonnet-4",
                stream: true,
                temperature: 0,
                top_p: undefined,
            }), { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } });
        });
        it("adds cache control for supported models", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                ...mockOptions,
                openRouterModelId: "anthropic/claude-3.5-sonnet",
            }));
            const mockStream = asyncStreamFrom([
                {
                    id: "test-id",
                    choices: [{ delta: { content: "test response" } }],
                },
            ]);
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const messages = [
                { role: "user", content: "message 1" },
                { role: "assistant", content: "response 1" },
                { role: "user", content: "message 2" },
            ];
            await handler.createMessage("test system", messages).next();
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
                messages: expect.arrayContaining([
                    expect.objectContaining({
                        role: "system",
                        content: expect.arrayContaining([
                            expect.objectContaining({ cache_control: { type: "ephemeral" } }),
                        ]),
                    }),
                ]),
            }), { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } });
        });
        describe("prompt cache TTL", () => {
            const mockStreamWithUsage = () => asyncStreamFrom([
                { id: "test-id", choices: [{ delta: { content: "test response" } }] },
                { id: "test-id", choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 20 } },
            ]);
            const requestBody = (mockCreate) => mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0];
            // `openai` is mocked for this file, so the prototype is a plain object here.
            // Reaching it once keeps the casts out of each test body.
            const stubChatCreate = (mockCreate) => {
                const proto = OpenAI.prototype;
                proto.chat = { completions: { create: mockCreate } };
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
                const handler = new OpenRouterHandler(makeApiHandlerOptions({ ...mockOptions, openRouterModelId: "anthropic/claude-sonnet-4" }));
                const mockCreate = vitest.fn().mockResolvedValue(mockStreamWithUsage());
                stubChatCreate(mockCreate);
                await collectStream(handler.createMessage("test system prompt", [{ role: "user", content: "test message" }]));
                const body = requestBody(mockCreate);
                expect(JSON.stringify(body)).not.toContain("ttl");
                expect(cacheControlsIn(body).every((control) => control.ttl === undefined)).toBe(true);
            });
            it("fails closed when the resolved model advertises no TTL capability", async () => {
                // OpenRouter models come from a dynamic catalog that carries no TTL
                // capability data, so a 1h knob must not reach the wire (ADR-0006 I2,
                // and the ADR's stated risk for dynamic catalogs).
                const handler = new OpenRouterHandler(makeApiHandlerOptions({
                    ...mockOptions,
                    openRouterModelId: "anthropic/claude-sonnet-4",
                    promptCacheTtl: "1h",
                }));
                expect(handler.getModel().info.promptCacheTtlSupport).toBeUndefined();
                const mockCreate = vitest.fn().mockResolvedValue(mockStreamWithUsage());
                stubChatCreate(mockCreate);
                await collectStream(handler.createMessage("test system prompt", [{ role: "user", content: "test message" }]));
                const body = requestBody(mockCreate);
                expect(JSON.stringify(body)).not.toContain("ttl");
                expect(cacheControlsIn(body).every((control) => control.ttl === undefined)).toBe(true);
            });
            it("carries ttl 1h on every marker when the resolved model advertises it", async () => {
                const handler = new OpenRouterHandler(makeApiHandlerOptions({
                    ...mockOptions,
                    openRouterModelId: "anthropic/claude-sonnet-4",
                    promptCacheTtl: "1h",
                }));
                // Simulate a catalog that does carry capability data.
                const model = handler.getModel();
                vitest.spyOn(handler, "getModel").mockReturnValue({
                    ...model,
                    info: { ...model.info, promptCacheTtlSupport: ["5m", "1h"] },
                });
                const mockCreate = vitest.fn().mockResolvedValue(mockStreamWithUsage());
                stubChatCreate(mockCreate);
                await collectStream(handler.createMessage("test system prompt", [{ role: "user", content: "test message" }]));
                const controls = cacheControlsIn(requestBody(mockCreate));
                expect(controls).toHaveLength(2);
                expect(controls.every((control) => control.ttl === "1h")).toBe(true);
            });
        });
        async function thrownStreamError(error) {
            const handler = new OpenRouterHandler(mockOptions);
            const mockCreate = vitest.fn().mockResolvedValue(asyncStreamFrom([{ error }]));
            // The SDK double supplies only chat.completions.create.
            const prototype = OpenAI.prototype;
            prototype.chat = { completions: { create: mockCreate } };
            let thrown;
            try {
                await handler.createMessage("test", []).next();
            }
            catch (error) {
                thrown = error;
            }
            return thrown;
        }
        it.each([
            { code: 500, message: "failure", expected: "openrouter API Error 500: failure" },
            { code: 429, message: "quota exceeded", expected: "openrouter API Error 429: quota exceeded" },
            { code: undefined, message: "429 quota exceeded", expected: "429 quota exceeded" },
            { code: undefined, message: "failure", expected: "failure" },
        ])("throws the captured instance for $code and $message", async ({ code, message, expected }) => {
            const chunkError = { code, message };
            const thrown = await thrownStreamError(chunkError);
            expect(thrown).toBeInstanceOf(ApiProviderError);
            expect(thrown).toMatchObject({ name: "ApiProviderError", message: expected, status: code });
            expect(thrown).toHaveProperty("error", chunkError);
            expect(getErrorMessage(thrown)).toBe(message);
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(thrown).toBe(mockCaptureException.mock.calls[0]?.[0]);
        });
        it.each([
            { code: 500, expected: "openrouter API Error 500: upstream detail" },
            { code: 429, expected: "openrouter API Error 429: upstream detail" },
            { code: undefined, expected: "upstream detail" },
        ])("prefers metadata.raw over the outer message for code $code", async ({ code, expected }) => {
            const raw = "upstream detail";
            const chunkError = { code, message: "outer failure", metadata: { raw } };
            const thrown = await thrownStreamError(chunkError);
            expect(thrown).toMatchObject({ message: expected, status: code });
            expect(thrown).toHaveProperty("error", chunkError);
            expect(getErrorMessage(thrown)).toBe(raw);
            expect(mockCaptureException).toHaveBeenCalledTimes(1);
            expect(thrown).toBe(mockCaptureException.mock.calls[0]?.[0]);
        });
        it.each([
            { code: 400, message: "maximum context length exceeded", condense: true },
            { code: 400, message: "invalid request", condense: false },
            { code: 500, message: "maximum context length exceeded", condense: false },
        ])("routes stream error $code $message with condense=$condense", async ({ code, message, condense }) => {
            const thrown = await thrownStreamError({ code, message });
            expect(thrown).toBeInstanceOf(ApiProviderError);
            expect(thrown).toBe(mockCaptureException.mock.calls[0]?.[0]);
            expect(checkContextWindowExceededError(thrown)).toBe(condense);
        });
        it("handles API errors and captures telemetry", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockStream = asyncStreamFrom([{ error: { message: "API Error", code: 500 } }]);
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow("openrouter API Error 500: API Error");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                // handleStreamingError throws the instance it captured, so the
                // payload carries the same caller-facing message.
                message: "openrouter API Error 500: API Error",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "createMessage",
                errorCode: 500,
                status: 500,
            }));
        });
        it("emits the canonical error event for a null error-value chunk (#1302)", async () => {
            // The '"error" in chunk' guard admits a null error value (PR 2645
            // mutation report): the handler must emit the canonical error event, not a TypeError.
            const handler = new OpenRouterHandler(mockOptions);
            const mockStream = asyncStreamFrom([{ error: null }]);
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            const proto = OpenAI.prototype;
            proto.chat = { completions: { create: mockCreate } };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow("Unknown error");
            expect(mockCaptureException.mock.calls.length).toBe(1);
            const captured = mockCaptureException.mock.calls[0]?.[0];
            expect(captured).toBeInstanceOf(ApiProviderError);
            expect(extractApiProviderErrorProperties(captured).provider).toBe("openrouter");
        });
        it("captures telemetry when createMessage throws an exception", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockCreate = vitest.fn().mockRejectedValue(new Error("Connection failed"));
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow();
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Connection failed",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "createMessage",
            }));
        });
        it("passes SDK exceptions with status 429 to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("Rate limit exceeded: free-models-per-day");
            error.status = 429;
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow("Rate limit exceeded");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Rate limit exceeded: free-models-per-day",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "createMessage",
            }));
        });
        it("passes SDK exceptions with 429 in message to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("429 Rate limit exceeded: free-models-per-day");
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow("429 Rate limit exceeded");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "429 Rate limit exceeded: free-models-per-day",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "createMessage",
            }));
        });
        it("passes SDK exceptions containing 'rate limit' to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("Request failed due to rate limit");
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow("rate limit");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Request failed due to rate limit",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "createMessage",
            }));
        });
        it("passes 429 rate limit errors from stream to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockStream = asyncStreamFrom([{ error: { message: "Rate limit exceeded", code: 429 } }]);
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            await expect(generator.next()).rejects.toThrow("openrouter API Error 429: Rate limit exceeded");
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "openrouter API Error 429: Rate limit exceeded",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "createMessage",
                errorCode: 429,
                status: 429,
            }));
        });
        it("pins error casing at both sinks for every createMessage failure path (#1302)", async () => {
            const cases = [
                {
                    name: "streaming error chunk",
                    setup: () => ({
                        mockCreate: vitest
                            .fn()
                            .mockResolvedValue(asyncStreamFrom([{ error: { message: "API Error", code: 500 } }])),
                        expectedMessage: "openrouter API Error 500: API Error",
                    }),
                },
                {
                    name: "parsed OpenRouter error body",
                    setup: () => {
                        const sdkError = new Error("sdk failure");
                        sdkError.error = { message: "Upstream failed", code: 502 };
                        return {
                            mockCreate: vitest.fn().mockRejectedValue(sdkError),
                            expectedMessage: "openrouter completion error: sdk failure",
                        };
                    },
                },
                {
                    name: "fallback error",
                    setup: () => ({
                        mockCreate: vitest.fn().mockRejectedValue(new Error("Connection failed")),
                        expectedMessage: "openrouter completion error: Connection failed",
                    }),
                },
            ];
            for (const { name, setup } of cases) {
                const handler = new OpenRouterHandler(mockOptions);
                const { mockCreate, expectedMessage } = setup();
                // Structural double: the handler only calls chat.completions.create.
                const openAIPrototype = OpenAI;
                openAIPrototype.prototype.chat = { completions: { create: mockCreate } };
                // Each case must emit its own telemetry capture.
                mockCaptureException.mockClear();
                let thrown;
                try {
                    const generator = handler.createMessage("test", []);
                    await generator.next();
                }
                catch (error) {
                    thrown = error;
                }
                // The literals are pinned on purpose: an assertion through
                // providerIdentifiers.openrouter on both sides cannot catch drift.
                expect(thrown, `${name}: expected the handler to throw`).toBeInstanceOf(Error);
                expect(thrown.message, name).toBe(expectedMessage);
                expect(mockCaptureException.mock.calls.length, name).toBe(1);
                const captured = mockCaptureException.mock.calls[0]?.[0];
                expect(captured, name).toBeInstanceOf(ApiProviderError);
                const properties = extractApiProviderErrorProperties(captured);
                expect(properties.provider, name).toBe("openrouter");
                // Sinks agree: the message label uses the telemetry spelling.
                expect(thrown.message.startsWith("openrouter"), name).toBe(true);
                expect(thrown.message, name).not.toContain("OpenRouter");
            }
        });
        it("yields tool_call_end events when finish_reason is tool_calls", async () => {
            // Import NativeToolCallParser to set up state
            const { NativeToolCallParser } = await import("../../../core/assistant-message/NativeToolCallParser");
            const handler = new OpenRouterHandler(mockOptions);
            const mockStream = asyncStreamFrom([
                {
                    id: "test-id",
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: "call_openrouter_test",
                                        function: { name: "read_file", arguments: '{"path":"test.ts"}' },
                                    },
                                ],
                            },
                            index: 0,
                        },
                    ],
                },
                {
                    id: "test-id",
                    choices: [
                        {
                            delta: {},
                            finish_reason: "tool_calls",
                            index: 0,
                        },
                    ],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                },
            ]);
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const generator = handler.createMessage("test", []);
            const parserScope = NativeToolCallParser.createScope();
            const chunks = [];
            for await (const chunk of generator) {
                // Simulate what Task.ts does: when we receive tool_call_partial,
                // process it through NativeToolCallParser to populate rawChunkTracker
                if (chunk.type === "tool_call_partial") {
                    NativeToolCallParser.processRawChunk({
                        index: chunk.index,
                        id: chunk.id,
                        name: chunk.name,
                        arguments: chunk.arguments,
                    }, parserScope);
                }
                chunks.push(chunk);
            }
            // Should have tool_call_partial and tool_call_end
            const partialChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial");
            const endChunks = chunks.filter((chunk) => chunk.type === "tool_call_end");
            expect(partialChunks).toHaveLength(1);
            expect(endChunks).toHaveLength(1);
            expect(endChunks[0].id).toBe("call_openrouter_test");
        });
        it("sends profiled max_tokens, explicit temperature 1.0, and reasoning effort for moonshotai/kimi-k3", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                openRouterApiKey: "test-key",
                openRouterModelId: "moonshotai/kimi-k3",
            }));
            const mockStream = asyncStreamFrom([{ id: "test-id", choices: [{ delta: { content: "ok" } }] }]);
            const mockCreate = vitest.fn().mockResolvedValue(mockStream);
            const chatStub = { completions: { create: mockCreate } };
            // The vitest-mocked OpenAI class is structurally incompatible with the narrow
            // chat stub; the double assertion routes through unknown (instead of any) to
            // keep this file's no-explicit-any budget flat.
            const openAiPrototype = OpenAI;
            const originalChat = openAiPrototype.prototype.chat;
            openAiPrototype.prototype.chat = chatStub;
            try {
                const messages = [{ role: "user", content: "test message" }];
                await collectStream(handler.createMessage("test system prompt", messages));
                const [requestParams] = mockCreate.mock.calls[0];
                expect(requestParams).toMatchObject({
                    model: "moonshotai/kimi-k3",
                    max_tokens: 32768,
                    temperature: 1,
                    reasoning: { effort: "high" },
                });
                // K3 is fixed at temperature 1.0 upstream (issue #1316); the request
                // must carry it explicitly.
            }
            finally {
                // Restore the original prototype property so this stub cannot leak
                // into later tests; clearAllMocks does not undo prototype assignment.
                openAiPrototype.prototype.chat = originalChat;
            }
        });
        it("emits completion only for identified calls and clears completed IDs", async () => {
            const toolCall = (id) => ({
                id: "stream",
                choices: [
                    {
                        delta: {
                            tool_calls: [
                                { index: 0, id, function: { name: "read_file", arguments: '{"path":"test.ts"}' } },
                            ],
                        },
                        index: 0,
                    },
                ],
            });
            const mockCreate = vitest
                .fn()
                .mockResolvedValueOnce(asyncStreamFrom([
                toolCall(),
                { id: "stream", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
            ]))
                .mockResolvedValueOnce(asyncStreamFrom([
                toolCall("call_openrouter_stop"),
                { id: "stream", choices: [{ delta: {}, finish_reason: "stop", index: 0 }] },
            ]))
                .mockResolvedValueOnce(asyncStreamFrom([
                toolCall("call_openrouter_once"),
                { id: "stream", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
                { id: "stream", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
            ]));
            Object.defineProperty(OpenAI.prototype, "chat", {
                configurable: true,
                value: { completions: { create: mockCreate } },
            });
            const handler = new OpenRouterHandler(mockOptions);
            const idlessChunks = await collectStream(handler.createMessage("idless", []));
            const stoppedChunks = await collectStream(handler.createMessage("stopped", []));
            const completedChunks = await collectStream(handler.createMessage("completed", []));
            expect(idlessChunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([]);
            expect(stoppedChunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([]);
            expect(completedChunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
                { type: "tool_call_end", id: "call_openrouter_once" },
            ]);
        });
        it("isolates overlapping tool-call finalization between provider streams", async () => {
            let releaseFirstStream;
            let markFirstStreamPaused;
            const firstStreamRelease = new Promise((resolve) => {
                releaseFirstStream = resolve;
            });
            const firstStreamPaused = new Promise((resolve) => {
                markFirstStreamPaused = resolve;
            });
            const firstStream = async function* () {
                yield {
                    id: "stream-a",
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: "call_openrouter_a",
                                        function: { name: "read_file", arguments: '{"path":"a' },
                                    },
                                ],
                            },
                            index: 0,
                        },
                    ],
                };
                markFirstStreamPaused?.();
                await firstStreamRelease;
                yield {
                    id: "stream-a",
                    choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }],
                };
            };
            const secondStream = asyncStreamFrom([
                {
                    id: "stream-b",
                    choices: [
                        {
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: "call_openrouter_b",
                                        function: { name: "read_file", arguments: '{"path":"b' },
                                    },
                                ],
                            },
                            index: 0,
                        },
                    ],
                },
                { id: "stream-b", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
            ]);
            const mockCreate = vitest.fn().mockResolvedValueOnce(firstStream()).mockResolvedValueOnce(secondStream);
            Object.defineProperty(OpenAI.prototype, "chat", {
                configurable: true,
                value: { completions: { create: mockCreate } },
            });
            const handler = new OpenRouterHandler(mockOptions);
            const firstChunksPromise = collectStreamAndParseToolCalls(handler.createMessage("first", []));
            await firstStreamPaused;
            const secondChunks = await collectStreamAndParseToolCalls(handler.createMessage("second", []));
            releaseFirstStream?.();
            const firstChunks = await firstChunksPromise;
            expect(secondChunks.chunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
                { type: "tool_call_end", id: "call_openrouter_b" },
            ]);
            expect(firstChunks.chunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
                { type: "tool_call_end", id: "call_openrouter_a" },
            ]);
            expect(firstChunks.parserEvents).toEqual([
                { type: "tool_call_start", id: "call_openrouter_a", name: "read_file" },
                { type: "tool_call_delta", id: "call_openrouter_a", name: "read_file", delta: '{"path":"a' },
            ]);
            expect(secondChunks.parserEvents).toEqual([
                { type: "tool_call_start", id: "call_openrouter_b", name: "read_file" },
                { type: "tool_call_delta", id: "call_openrouter_b", name: "read_file", delta: '{"path":"b' },
            ]);
        });
    });
    describe("completePrompt", () => {
        it("returns correct response", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockResponse = { choices: [{ message: { content: "test completion" } }] };
            const mockCreate = vitest.fn().mockResolvedValue(mockResponse);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("test completion");
            expect(mockCreate).toHaveBeenCalledWith({
                model: mockOptions.openRouterModelId,
                max_tokens: 8192,
                temperature: 0,
                messages: [{ role: "user", content: "test prompt" }],
                stream: false,
            }, { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } });
        });
        it("handles API errors and captures telemetry", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockError = {
                error: {
                    message: "API Error",
                    code: 500,
                },
            };
            const mockCreate = vitest.fn().mockResolvedValue(mockError);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("openrouter API Error 500: API Error");
            // Verify telemetry was captured
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "openrouter API Error 500: API Error",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "completePrompt",
                errorCode: 500,
                status: 500,
            }));
        });
        it("handles unexpected errors and captures telemetry", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("Unexpected error");
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("Unexpected error");
            // Verify telemetry was captured (filtering now happens inside PostHogTelemetryClient)
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Unexpected error",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "completePrompt",
            }));
        });
        it("passes SDK exceptions with status 429 to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("Rate limit exceeded: free-models-per-day");
            error.status = 429;
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("Rate limit exceeded");
            // captureException is called, but PostHogTelemetryClient filters out 429 errors internally
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Rate limit exceeded: free-models-per-day",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "completePrompt",
            }));
        });
        it("passes SDK exceptions with 429 in message to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("429 Rate limit exceeded: free-models-per-day");
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("429 Rate limit exceeded");
            // captureException is called, but PostHogTelemetryClient filters out 429 errors internally
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "429 Rate limit exceeded: free-models-per-day",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "completePrompt",
            }));
        });
        it("passes SDK exceptions containing 'rate limit' to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const error = new Error("Request failed due to rate limit");
            const mockCreate = vitest.fn().mockRejectedValue(error);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("rate limit");
            // captureException is called, but PostHogTelemetryClient filters out rate limit errors internally
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "Request failed due to rate limit",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "completePrompt",
            }));
        });
        it("passes 429 rate limit errors from response to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            const mockError = {
                error: {
                    message: "Rate limit exceeded",
                    code: 429,
                },
            };
            const mockCreate = vitest.fn().mockResolvedValue(mockError);
            OpenAI.prototype.chat = {
                completions: { create: mockCreate },
            };
            await expect(handler.completePrompt("test prompt")).rejects.toThrow("openrouter API Error 429: Rate limit exceeded");
            // captureException is called, but PostHogTelemetryClient filters out 429 errors internally
            expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({
                message: "openrouter API Error 429: Rate limit exceeded",
                provider: providerIdentifiers.openrouter,
                modelId: mockOptions.openRouterModelId,
                operation: "completePrompt",
                errorCode: 429,
                status: 429,
            }));
        });
        it("pins error casing at both sinks for every completePrompt failure path (#1302)", async () => {
            const cases = [
                {
                    name: "error body in the response",
                    setup: () => ({
                        mockCreate: vitest.fn().mockResolvedValue({ error: { message: "API Error", code: 500 } }),
                        expectedMessage: "openrouter API Error 500: API Error",
                    }),
                },
                {
                    name: "parsed OpenRouter error from the SDK",
                    setup: () => {
                        const sdkError = new Error("sdk failure");
                        sdkError.error = { message: "Upstream failed", code: 502 };
                        return {
                            mockCreate: vitest.fn().mockRejectedValue(sdkError),
                            expectedMessage: "openrouter completion error: sdk failure",
                        };
                    },
                },
                {
                    name: "fallback error",
                    setup: () => ({
                        mockCreate: vitest.fn().mockRejectedValue(new Error("Unexpected error")),
                        expectedMessage: "openrouter completion error: Unexpected error",
                    }),
                },
            ];
            for (const { name, setup } of cases) {
                const handler = new OpenRouterHandler(mockOptions);
                const { mockCreate, expectedMessage } = setup();
                // Structural double: the handler only calls chat.completions.create.
                const openAIPrototype = OpenAI;
                openAIPrototype.prototype.chat = { completions: { create: mockCreate } };
                // Each case must emit its own telemetry capture.
                mockCaptureException.mockClear();
                let thrown;
                try {
                    await handler.completePrompt("test prompt");
                }
                catch (error) {
                    thrown = error;
                }
                // The literals are pinned on purpose: an assertion through
                // providerIdentifiers.openrouter on both sides cannot catch drift.
                expect(thrown, `${name}: expected the handler to throw`).toBeInstanceOf(Error);
                expect(thrown.message, name).toBe(expectedMessage);
                expect(mockCaptureException.mock.calls.length, name).toBe(1);
                const captured = mockCaptureException.mock.calls[0]?.[0];
                expect(captured, name).toBeInstanceOf(ApiProviderError);
                const properties = extractApiProviderErrorProperties(captured);
                expect(properties.provider, name).toBe("openrouter");
                // Sinks agree: the message label uses the telemetry spelling.
                expect(thrown.message.startsWith("openrouter"), name).toBe(true);
                expect(thrown.message, name).not.toContain("OpenRouter");
            }
        });
    });
    describe("model catalog", () => {
        it("reports its cache scope", () => {
            const handler = new OpenRouterHandler(mockOptions);
            expect(handler.getModelCacheScope()).toEqual({ urlScoped: false, keyScoped: false, authScoped: false });
        });
        it("does not fetch the catalog in the constructor", async () => {
            const { getModels } = await import("../fetchers/modelCache");
            new OpenRouterHandler(mockOptions);
            expect(getModels).not.toHaveBeenCalled();
            expect(mockGetModelEndpoints).not.toHaveBeenCalled();
        });
        it("populates models and endpoints when ensureModelFetched resolves", async () => {
            mockGetModelEndpoints.mockResolvedValue({
                moonshotai: {
                    maxTokens: 1000,
                    contextWindow: 2000,
                    supportsPromptCache: false,
                    description: "Moonshot endpoint",
                },
            });
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                ...mockOptions,
                openRouterSpecificProvider: "moonshotai",
            }));
            // Before the pre-warm both catalogs are empty, so getModel() falls back
            // to the hardcoded default info.
            expect(handler.getModel().info).toBe(openRouterDefaultModelInfo);
            await handler.ensureModelFetched();
            // The endpoint catalog is populated and selected for the specific provider.
            expect(handler.getModel().info.description).toBe("Moonshot endpoint");
            expect(handler.getModel().info.contextWindow).toBe(2000);
            // The model catalog is populated too: without a specific provider the
            // fetched record (not the hardcoded default) is used.
            const plainHandler = new OpenRouterHandler(mockOptions);
            await plainHandler.ensureModelFetched();
            expect(plainHandler.getModel().info.description).toBe("Claude 3.7 Sonnet");
        });
        it("retries while a selected provider's endpoint catalog is empty", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                ...mockOptions,
                openRouterSpecificProvider: "moonshotai",
            }));
            // The model-level catalog resolves, but the endpoint request produced
            // nothing (e.g. it timed out). getModel() would fall back to the
            // model-level record, so the load must stay retryable.
            await handler.ensureModelFetched();
            expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1);
            await handler.ensureModelFetched();
            expect(mockGetModelEndpoints).toHaveBeenCalledTimes(2);
            mockGetModelEndpoints.mockResolvedValue({
                moonshotai: {
                    maxTokens: 1000,
                    contextWindow: 2000,
                    supportsPromptCache: false,
                    description: "Moonshot endpoint",
                },
            });
            await handler.ensureModelFetched();
            expect(mockGetModelEndpoints).toHaveBeenCalledTimes(3);
            expect(handler.getModel().info.description).toBe("Moonshot endpoint");
            // Both catalogs are populated, so the load is now memoized.
            await handler.ensureModelFetched();
            expect(mockGetModelEndpoints).toHaveBeenCalledTimes(3);
        });
        it("memoizes the default-provider load even when the endpoint catalog is empty", async () => {
            const handler = new OpenRouterHandler(mockOptions);
            await handler.ensureModelFetched();
            await handler.ensureModelFetched();
            // Without a selected provider the model-level catalog is what getModel()
            // uses, so an empty endpoint response must not force a refetch.
            expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1);
        });
        it("treats the [default] provider sentinel as the default provider", async () => {
            const handler = new OpenRouterHandler(makeApiHandlerOptions({
                ...mockOptions,
                openRouterSpecificProvider: OPENROUTER_DEFAULT_PROVIDER_NAME,
            }));
            await handler.ensureModelFetched();
            await handler.ensureModelFetched();
            expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1);
        });
    });
});
//# sourceMappingURL=openrouter.spec.js.map