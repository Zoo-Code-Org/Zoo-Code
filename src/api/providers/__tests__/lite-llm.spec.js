import OpenAI from "openai";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
import { LiteLLMHandler } from "../lite-llm";
import { getModels } from "../fetchers/modelCache";
import { prepareApiConversationMessage } from "../../../core/task/apiConversationHistory";
import { sanitizeToolUseId } from "../../../utils/tool-id";
import { SANITIZED_LITELLM_TOOL_CALL_ID, TEST_THOUGHT_SIGNATURE, signedAssistantMessage, sentToolCalls, toolResultsMessage, } from "../../../test-utils/thought-signature";
import { thoughtSignatureOrigin } from "../utils/thought-signature";
import { litellmDefaultModelId, litellmDefaultModelInfo } from "@roo-code/types";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { clearAllMocks } from "../../../test-utils/reset";
import { makeCreateMessageMetadata } from "../../../test-utils/api";
import { withSettleGuard } from "../../../test-utils/settle-guard";
import { flushMacrotasks } from "../../../test-utils/timers";
// Mock vscode first to avoid import errors
vi.mock("vscode", () => ({
    workspace: {
        getConfiguration: () => ({
            get: (_key, defaultValue) => defaultValue,
        }),
    },
}));
// Mock OpenAI
const mockCreate = vi.fn();
vi.mock("openai", () => {
    return {
        default: vi.fn().mockImplementation(function () {
            return {
                chat: {
                    completions: {
                        create: mockCreate,
                    },
                },
            };
        }),
    };
});
// Mock model fetching
vi.mock("../fetchers/modelCache", () => ({
    getModels: vi.fn().mockImplementation(function () {
        return Promise.resolve({
            [litellmDefaultModelId]: litellmDefaultModelInfo,
            "gpt-5": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            gpt5: { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "GPT-5": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt-5-turbo": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt5-preview": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt-5o": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt-5.1": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt-5-mini": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt-6-astra": {
                ...litellmDefaultModelInfo,
                maxTokens: 128_000,
                contextWindow: 1_050_000,
                supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "medium",
                supportsTemperature: false,
                requiresResponsesApi: true,
            },
            "gpt-4": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "claude-3-opus": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "llama-3": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gpt-4-turbo": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            // Gemini models for thought signature injection tests
            "gemini-3-pro": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gemini-3-flash": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "gemini-2.5-pro": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "google/gemini-3-pro": { ...litellmDefaultModelInfo, maxTokens: 8192 },
            "vertex_ai/gemini-3-pro": { ...litellmDefaultModelInfo, maxTokens: 8192 },
        });
    }),
    refreshModels: vi.fn(async (options, handler) => {
        const { getModels } = await import("../fetchers/modelCache");
        return getModels(options, handler);
    }),
    getModelsFromCache: vi.fn().mockReturnValue(undefined),
}));
describe("LiteLLMHandler", () => {
    let handler;
    let mockOptions;
    beforeEach(() => {
        clearAllMocks();
        mockOptions = {
            litellmApiKey: "test-key",
            litellmBaseUrl: "http://localhost:4000",
            litellmModelId: litellmDefaultModelId,
        };
        handler = new LiteLLMHandler(mockOptions);
    });
    it("overrides fetched metadata without changing the catalog shared by other profiles", async () => {
        const info = Object.freeze({ ...litellmDefaultModelInfo, preserveReasoning: false });
        const catalog = { alias: info };
        const provider = new LiteLLMHandler({
            ...mockOptions,
            litellmModelId: "alias",
            litellmPreserveReasoning: "on",
        });
        vi.mocked(getModels).mockResolvedValueOnce(catalog);
        expect(await provider.fetchModel()).toEqual({ id: "alias", info: { ...info, preserveReasoning: true } });
        const otherProfile = new LiteLLMHandler({ ...mockOptions, litellmModelId: "alias" });
        vi.mocked(getModels).mockResolvedValueOnce(catalog);
        expect(await otherProfile.fetchModel()).toEqual({ id: "alias", info: { ...info, preserveReasoning: false } });
    });
    it.each([
        { setting: undefined, detected: true },
        { setting: undefined, detected: false },
        { setting: "auto", detected: true },
        { setting: "auto", detected: false },
    ])("keeps detected metadata unchanged for $setting / $detected", async ({ setting, detected }) => {
        const info = Object.freeze({ ...litellmDefaultModelInfo, preserveReasoning: detected });
        const provider = new LiteLLMHandler({
            ...mockOptions,
            litellmModelId: "alias",
            litellmPreserveReasoning: setting,
        });
        vi.mocked(getModels).mockResolvedValueOnce({ alias: info });
        expect((await provider.fetchModel()).info).toBe(info);
    });
    describe("prompt caching", () => {
        it("should add cache control headers when litellmUsePromptCache is enabled", async () => {
            const optionsWithCache = {
                ...mockOptions,
                litellmUsePromptCache: true,
            };
            handler = new LiteLLMHandler(optionsWithCache);
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                { role: "user", content: "Hello" },
                { role: "assistant", content: "Hi there!" },
                { role: "user", content: "How are you?" },
            ];
            // Mock the stream response
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { content: "I'm doing well!" } }],
                    usage: {
                        prompt_tokens: 100,
                        completion_tokens: 50,
                        cache_creation_input_tokens: 20,
                        cache_read_input_tokens: 30,
                    },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            const results = await collectStream(generator);
            // Verify that create was called with cache control headers
            const createCall = mockCreate.mock.calls[0][0];
            // Check system message has cache control in the proper format
            expect(createCall.messages[0]).toMatchObject({
                role: "system",
                content: [
                    {
                        type: "text",
                        text: systemPrompt,
                        cache_control: { type: "ephemeral" },
                    },
                ],
            });
            // Check that the last two user messages have cache control
            const userMessageIndices = createCall.messages
                .map((msg, idx) => (msg.role === "user" ? idx : -1))
                .filter((idx) => idx !== -1);
            const lastUserIdx = userMessageIndices[userMessageIndices.length - 1];
            const secondLastUserIdx = userMessageIndices[userMessageIndices.length - 2];
            // Check last user message has proper structure with cache control
            expect(createCall.messages[lastUserIdx]).toMatchObject({
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "How are you?",
                        cache_control: { type: "ephemeral" },
                    },
                ],
            });
            // Check second last user message (first user message in this case)
            if (secondLastUserIdx !== -1) {
                expect(createCall.messages[secondLastUserIdx]).toMatchObject({
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "Hello",
                            cache_control: { type: "ephemeral" },
                        },
                    ],
                });
            }
            // Verify usage includes cache tokens
            const usageChunk = results.find((chunk) => chunk.type === "usage");
            expect(usageChunk).toMatchObject({
                type: "usage",
                inputTokens: 100,
                outputTokens: 50,
                cacheWriteTokens: 20,
                cacheReadTokens: 30,
            });
        });
    });
    describe("GPT-5 model handling", () => {
        it("should use max_completion_tokens instead of max_tokens for GPT-5 models", async () => {
            const optionsWithGPT5 = {
                ...mockOptions,
                litellmModelId: "gpt-5",
            };
            handler = new LiteLLMHandler(optionsWithGPT5);
            const systemPrompt = "You are a helpful assistant";
            const messages = [{ role: "user", content: "Hello" }];
            // Mock the stream response
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { content: "Hello!" } }],
                    usage: {
                        prompt_tokens: 10,
                        completion_tokens: 5,
                    },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            await collectStream(generator);
            // Verify that create was called with max_completion_tokens instead of max_tokens
            const createCall = mockCreate.mock.calls[0][0];
            // Should have max_completion_tokens, not max_tokens
            expect(createCall.max_completion_tokens).toBeDefined();
            expect(createCall.max_tokens).toBeUndefined();
        });
        it("should use max_completion_tokens for various GPT-5 model variations", async () => {
            const gpt5Variations = [
                "gpt-5",
                "gpt5",
                "GPT-5",
                "gpt-5-turbo",
                "gpt5-preview",
                "gpt-5o",
                "gpt-5.1",
                "gpt-5-mini",
            ];
            for (const modelId of gpt5Variations) {
                clearAllMocks();
                const optionsWithGPT5 = {
                    ...mockOptions,
                    litellmModelId: modelId,
                };
                handler = new LiteLLMHandler(optionsWithGPT5);
                const systemPrompt = "You are a helpful assistant";
                const messages = [{ role: "user", content: "Test" }];
                // Mock the stream response
                const mockStream = asyncStreamFrom([
                    {
                        choices: [{ delta: { content: "Response" } }],
                        usage: {
                            prompt_tokens: 10,
                            completion_tokens: 5,
                        },
                    },
                ]);
                mockCreate.mockReturnValue({
                    withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
                });
                const generator = handler.createMessage(systemPrompt, messages);
                await collectStream(generator);
                // Verify that create was called with max_completion_tokens for this model variation
                const createCall = mockCreate.mock.calls[0][0];
                expect(createCall.max_completion_tokens).toBeDefined();
                expect(createCall.max_tokens).toBeUndefined();
            }
        });
        it("should still use max_tokens for non-GPT-5 models", async () => {
            const nonGPT5Models = ["gpt-4", "claude-3-opus", "llama-3", "gpt-4-turbo"];
            for (const modelId of nonGPT5Models) {
                clearAllMocks();
                const options = {
                    ...mockOptions,
                    litellmModelId: modelId,
                };
                handler = new LiteLLMHandler(options);
                const systemPrompt = "You are a helpful assistant";
                const messages = [{ role: "user", content: "Test" }];
                // Mock the stream response
                const mockStream = asyncStreamFrom([
                    {
                        choices: [{ delta: { content: "Response" } }],
                        usage: {
                            prompt_tokens: 10,
                            completion_tokens: 5,
                        },
                    },
                ]);
                mockCreate.mockReturnValue({
                    withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
                });
                const generator = handler.createMessage(systemPrompt, messages);
                await collectStream(generator);
                // Verify that create was called with max_tokens for non-GPT-5 models
                const createCall = mockCreate.mock.calls[0][0];
                expect(createCall.max_tokens).toBeDefined();
                expect(createCall.max_completion_tokens).toBeUndefined();
            }
        });
        it("should use max_completion_tokens in completePrompt for GPT-5 models", async () => {
            const optionsWithGPT5 = {
                ...mockOptions,
                litellmModelId: "gpt-5",
            };
            handler = new LiteLLMHandler(optionsWithGPT5);
            mockCreate.mockResolvedValue({
                choices: [{ message: { content: "Test response" } }],
            });
            await handler.completePrompt("Test prompt");
            // Verify that create was called with max_completion_tokens
            const createCall = mockCreate.mock.calls[0][0];
            expect(createCall.max_completion_tokens).toBeDefined();
            expect(createCall.max_tokens).toBeUndefined();
        });
        it("should not set any max token fields when maxTokens is undefined (GPT-5 streaming)", async () => {
            const optionsWithGPT5 = {
                ...mockOptions,
                litellmModelId: "gpt-5",
            };
            handler = new LiteLLMHandler(optionsWithGPT5);
            // Force fetchModel to return undefined maxTokens
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: "gpt-5",
                info: { ...litellmDefaultModelInfo, maxTokens: undefined },
            });
            // Mock the stream response
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { content: "Hello!" } }],
                    usage: {
                        prompt_tokens: 10,
                        completion_tokens: 5,
                    },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("You are a helpful assistant", [
                { role: "user", content: "Hello" },
            ]);
            await collectStream(generator);
            // Should not include either token field
            const createCall = mockCreate.mock.calls[0][0];
            expect(createCall.max_tokens).toBeUndefined();
            expect(createCall.max_completion_tokens).toBeUndefined();
        });
        it("should not set any max token fields when maxTokens is undefined (GPT-5 completePrompt)", async () => {
            const optionsWithGPT5 = {
                ...mockOptions,
                litellmModelId: "gpt-5",
            };
            handler = new LiteLLMHandler(optionsWithGPT5);
            // Force fetchModel to return undefined maxTokens
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: "gpt-5",
                info: { ...litellmDefaultModelInfo, maxTokens: undefined },
            });
            mockCreate.mockResolvedValue({
                choices: [{ message: { content: "Ok" } }],
            });
            await handler.completePrompt("Test prompt");
            const createCall = mockCreate.mock.calls[0][0];
            expect(createCall.max_tokens).toBeUndefined();
            expect(createCall.max_completion_tokens).toBeUndefined();
        });
    });
    describe("GPT-6 Astra handling", () => {
        it("triggers LiteLLM's Responses bridge with safe request parameters", async () => {
            handler = new LiteLLMHandler({
                ...mockOptions,
                litellmModelId: "gpt-6-astra",
                reasoningEffort: "none",
                modelTemperature: 0.7,
            });
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({
                    data: asyncStreamFrom([
                        {
                            choices: [{ delta: { content: "Astra response" } }],
                            usage: { prompt_tokens: 10, completion_tokens: 5 },
                        },
                    ]),
                }),
            });
            await collectStream(handler.createMessage("You are helpful", [{ role: "user", content: "Hello" }], {
                taskId: "test-task",
                tools: [
                    {
                        type: "function",
                        function: {
                            name: "read_file",
                            description: "Read a file",
                            parameters: { type: "object", properties: { path: { type: "string" } } },
                        },
                    },
                ],
            }));
            const request = mockCreate.mock.calls[0][0];
            expect(request).toMatchObject({
                model: "gpt-6-astra",
                max_completion_tokens: 128_000,
                reasoning_effort: "medium",
                tools: [{ type: "function", function: { name: "read_file" } }],
            });
            expect(request.max_tokens).toBeUndefined();
            expect(request.temperature).toBeUndefined();
        });
        it("uses safe Astra parameters for completePrompt", async () => {
            handler = new LiteLLMHandler({
                ...mockOptions,
                litellmModelId: "gpt-6-astra",
                reasoningEffort: "max",
                modelTemperature: 0.7,
            });
            mockCreate.mockResolvedValue({ choices: [{ message: { content: "Astra response" } }] });
            await handler.completePrompt("Hello");
            expect(mockCreate.mock.calls[0][0]).toMatchObject({
                model: "gpt-6-astra",
                max_completion_tokens: 128_000,
                reasoning_effort: "max",
            });
            expect(mockCreate.mock.calls[0][0].max_tokens).toBeUndefined();
            expect(mockCreate.mock.calls[0][0].temperature).toBeUndefined();
        });
        it("uses Astra's required default when reasoning is disabled", async () => {
            handler = new LiteLLMHandler({
                ...mockOptions,
                litellmModelId: "gpt-6-astra",
                reasoningEffort: "disable",
            });
            mockCreate.mockResolvedValue({ choices: [{ message: { content: "Astra response" } }] });
            await handler.completePrompt("Hello");
            expect(mockCreate.mock.calls[0][0].reasoning_effort).toBe("medium");
        });
        it("reports nested LiteLLM cache-write tokens", async () => {
            handler = new LiteLLMHandler({ ...mockOptions, litellmModelId: "gpt-6-astra" });
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({
                    data: asyncStreamFrom([
                        {
                            choices: [{ delta: { content: "Astra response" } }],
                            usage: {
                                prompt_tokens: 100,
                                completion_tokens: 5,
                                prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 },
                            },
                        },
                    ]),
                }),
            });
            const chunks = await collectStream(handler.createMessage("You are helpful", [{ role: "user", content: "Hello" }]));
            expect(chunks).toContainEqual(expect.objectContaining({ type: "usage", cacheReadTokens: 20, cacheWriteTokens: 30 }));
        });
    });
    describe("Gemini thought signature injection", () => {
        describe("createMessage integration with Gemini models", () => {
            // Base64 encoded "skip_thought_signature_validator"
            const dummySignature = Buffer.from("skip_thought_signature_validator").toString("base64");
            it("should inject thought signatures for Gemini 3 models with native tools", async () => {
                const optionsWithGemini = {
                    ...mockOptions,
                    litellmModelId: "gemini-3-pro",
                };
                handler = new LiteLLMHandler(optionsWithGemini);
                // Mock fetchModel to return a Gemini model
                vi.spyOn(handler, "fetchModel").mockResolvedValue({
                    id: "gemini-3-pro",
                    info: { ...litellmDefaultModelInfo, maxTokens: 8192 },
                });
                const systemPrompt = "You are a helpful assistant";
                // Simulate conversation history with a tool call from a previous model (Claude)
                const messages = [
                    { role: "user", content: "Hello" },
                    {
                        role: "assistant",
                        content: [
                            { type: "text", text: "I'll help you with that." },
                            { type: "tool_use", id: "toolu_123", name: "read_file", input: { path: "test.txt" } },
                        ],
                    },
                    {
                        role: "user",
                        content: [{ type: "tool_result", tool_use_id: "toolu_123", content: "file contents" }],
                    },
                    { role: "user", content: "Thanks!" },
                ];
                // Mock the stream response
                const mockStream = asyncStreamFrom([
                    {
                        choices: [{ delta: { content: "You're welcome!" } }],
                        usage: {
                            prompt_tokens: 100,
                            completion_tokens: 20,
                        },
                    },
                ]);
                mockCreate.mockReturnValue({
                    withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
                });
                // Provide tools and native protocol to trigger the injection
                const metadata = {
                    tools: [
                        {
                            type: "function",
                            function: { name: "read_file", description: "Read a file", parameters: {} },
                        },
                    ],
                };
                const generator = handler.createMessage(systemPrompt, messages, metadata);
                await collectStream(generator);
                // Verify that the assistant message with tool_calls has thought_signature injected
                const createCall = mockCreate.mock.calls[0][0];
                const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0);
                expect(assistantMessage).toBeDefined();
                // First tool call should have the thought signature
                expect(assistantMessage.tool_calls[0].provider_specific_fields).toBeDefined();
                expect(assistantMessage.tool_calls[0].provider_specific_fields.thought_signature).toBe(dummySignature);
            });
            describe("real thought signature round trip", () => {
                const origin = thoughtSignatureOrigin("http://localhost:4000", "gemini-3-pro");
                const metadata = makeCreateMessageMetadata({
                    tools: [
                        {
                            type: "function",
                            function: { name: "read_file", description: "Read a file", parameters: {} },
                        },
                    ],
                });
                function mockStream(chunks) {
                    mockCreate.mockReturnValue({
                        withResponse: vi.fn().mockResolvedValue({ data: asyncStreamFrom(chunks) }),
                    });
                }
                function useModel(id, info = {}, listed = true) {
                    const modelInfo = { ...litellmDefaultModelInfo, ...info };
                    vi.spyOn(handler, "fetchModel").mockResolvedValue({ id, info: modelInfo });
                    handler["models"] = listed ? { [id]: modelInfo } : {};
                }
                const signedToolCallStream = [
                    { choices: [{ delta: { content: "Reading the file." } }] },
                    {
                        choices: [
                            {
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: `call_1__thought__${TEST_THOUGHT_SIGNATURE}`,
                                            function: { name: "read_file", arguments: "" },
                                            provider_specific_fields: { thought_signature: TEST_THOUGHT_SIGNATURE },
                                        },
                                    ],
                                },
                            },
                        ],
                    },
                    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
                    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] },
                    { choices: [{ delta: {} }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
                ];
                it.each([
                    ["a configured base URL", "http://gateway:4000", "http://gateway:4000"],
                    ["no base URL", undefined, "http://localhost:4000"],
                ])("names the origin and the client endpoint from %s", async (_case, litellmBaseUrl, endpoint) => {
                    handler = new LiteLLMHandler({ ...mockOptions, litellmBaseUrl });
                    useModel("gemini-3-pro");
                    mockStream(signedToolCallStream);
                    await collectStream(handler.createMessage("system", [{ role: "user", content: "Hi" }], metadata));
                    expect(vi.mocked(OpenAI)).toHaveBeenLastCalledWith(expect.objectContaining({ baseURL: endpoint }));
                    expect(handler.getThoughtSignatureOrigin()).toBe(thoughtSignatureOrigin(endpoint, "gemini-3-pro"));
                });
                it.each([
                    { sources: ["encoded", "explicit"], expected: "explicit-1" },
                    { sources: ["explicit", "encoded"], expected: "explicit-0" },
                    { sources: ["explicit", "explicit"], expected: "explicit-0" },
                    { sources: ["encoded", "encoded"], expected: "encoded-0" },
                ])("keeps signature source priority across $sources chunks", async ({ sources, expected }) => {
                    useModel("gemini-3-pro");
                    const chunks = sources.map((source, index) => ({
                        choices: [
                            {
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            ...(index === 0
                                                ? { id: "call_1", function: { name: "read_file", arguments: "{}" } }
                                                : {}),
                                            ...(source === "explicit"
                                                ? {
                                                    provider_specific_fields: {
                                                        thought_signature: `explicit-${index}`,
                                                    },
                                                }
                                                : { id: `call_1__thought__encoded-${index}` }),
                                        },
                                    ],
                                },
                            },
                        ],
                    }));
                    mockStream([...chunks, { choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }]);
                    await collectStream(handler.createMessage("system", [], metadata));
                    expect(handler.requiresThoughtSignatureDrain).toBe(true);
                    expect(handler.getThoughtSignature()).toBe(expected);
                });
                // RequestSignatureOwned: an older drain cannot change the current request's history signature.
                it.each([undefined, "old"].flatMap((oldSignature) => [undefined, "new"].flatMap((newSignature) => [false, true].map((lateExplicit) => ({ oldSignature, newSignature, lateExplicit })))))("keeps request signature ownership for $oldSignature/$newSignature (lateExplicit=$lateExplicit)", async ({ oldSignature, newSignature, lateExplicit }) => {
                    useModel("gemini-3-pro");
                    const firstChunk = (signature) => ({
                        choices: [
                            {
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: "call_1",
                                            function: { name: "read_file", arguments: "{}" },
                                            ...(signature
                                                ? { provider_specific_fields: { thought_signature: signature } }
                                                : {}),
                                        },
                                    ],
                                },
                            },
                        ],
                    });
                    let chunks = [
                        firstChunk(oldSignature),
                        lateExplicit
                            ? {
                                choices: [
                                    {
                                        delta: {
                                            tool_calls: [
                                                {
                                                    index: 0,
                                                    provider_specific_fields: { thought_signature: "late-old" },
                                                },
                                            ],
                                        },
                                    },
                                ],
                            }
                            : { choices: [{ delta: {} }] },
                    ];
                    mockStream(chunks);
                    const older = handler.createMessage("system", [], metadata);
                    await older.next();
                    chunks = [firstChunk(newSignature)];
                    mockStream(chunks);
                    await collectStream(handler.createMessage("system", [], metadata));
                    await collectStream(older);
                    expect(handler.getThoughtSignature()).toBe(newSignature);
                    const saved = prepareApiConversationMessage({
                        message: {
                            role: "assistant",
                            content: [{ type: "tool_use", id: "call_1", name: "read_file", input: {} }],
                        },
                        api: handler,
                        apiConfiguration: {
                            apiProvider: providerIdentifiers.litellm,
                            litellmModelId: "gemini-3-pro",
                        },
                        apiConversationHistory: [],
                    });
                    expect(saved.content).toEqual(newSignature
                        ? expect.arrayContaining([
                            expect.objectContaining({
                                type: "thoughtSignature",
                                thoughtSignature: newSignature,
                            }),
                        ])
                        : [expect.objectContaining({ type: "tool_use" })]);
                });
                it("captures a signature sent only in the tool call ID", async () => {
                    useModel("gemini-3-pro");
                    mockStream([
                        {
                            choices: [
                                {
                                    delta: {
                                        tool_calls: [
                                            {
                                                index: 0,
                                                id: `call_1__thought__${TEST_THOUGHT_SIGNATURE}`,
                                                function: { name: "read_file", arguments: "{}" },
                                            },
                                        ],
                                    },
                                },
                            ],
                        },
                    ]);
                    await collectStream(handler.createMessage("system", [], metadata));
                    expect(handler.getThoughtSignature()).toBe(TEST_THOUGHT_SIGNATURE);
                });
                it("captures the signature from a streamed tool call and resets it per request", async () => {
                    useModel("gemini-3-pro");
                    mockStream(signedToolCallStream);
                    await collectStream(handler.createMessage("system", [{ role: "user", content: "Hi" }], metadata));
                    expect(handler.getThoughtSignature()).toBe(TEST_THOUGHT_SIGNATURE);
                    expect(handler.getThoughtSignatureOrigin()).toBe(origin);
                    mockStream([{ choices: [{ delta: { content: "ok" } }] }]);
                    await collectStream(handler.createMessage("system", [{ role: "user", content: "Hi" }], metadata));
                    expect(handler.getThoughtSignature()).toBeUndefined();
                });
                it("stores the streamed signature in the history and sends it on the next request", async () => {
                    useModel("gemini-4-pro");
                    mockStream(signedToolCallStream);
                    await collectStream(handler.createMessage("system", [{ role: "user", content: "Hi" }], metadata));
                    const historyId = sanitizeToolUseId(`call_1__thought__${TEST_THOUGHT_SIGNATURE}`);
                    const assistantMessage = prepareApiConversationMessage({
                        message: {
                            role: "assistant",
                            content: [{ type: "tool_use", id: historyId, name: "read_file", input: { path: "a.ts" } }],
                        },
                        api: handler,
                        apiConfiguration: { apiProvider: providerIdentifiers.litellm, litellmModelId: "gemini-4-pro" },
                        apiConversationHistory: [],
                    });
                    mockStream([{ choices: [{ delta: { content: "ok" } }] }]);
                    await collectStream(handler.createMessage("system", [{ role: "user", content: "Hi" }, assistantMessage, toolResultsMessage([historyId])], metadata));
                    expect(sentToolCalls(mockCreate)).toEqual([
                        expect.objectContaining({
                            provider_specific_fields: { thought_signature: TEST_THOUGHT_SIGNATURE },
                        }),
                    ]);
                });
                const bypassed = expect.objectContaining({
                    provider_specific_fields: { thought_signature: dummySignature },
                });
                const untouched = expect.not.objectContaining({ provider_specific_fields: expect.anything() });
                const real = expect.objectContaining({
                    provider_specific_fields: { thought_signature: TEST_THOUGHT_SIGNATURE },
                });
                it.each([
                    {
                        modelId: "gemini-3-pro",
                        preserveReasoning: undefined,
                        storedBy: "this backend",
                        storedOrigin: origin,
                        expected: [real, bypassed],
                    },
                    {
                        modelId: "gemini-3-pro",
                        preserveReasoning: true,
                        storedBy: "this backend",
                        storedOrigin: origin,
                        expected: [real, bypassed],
                    },
                    {
                        modelId: "gemini-4-pro",
                        preserveReasoning: undefined,
                        storedBy: "this backend",
                        storedOrigin: thoughtSignatureOrigin("http://localhost:4000/", "gemini-4-pro"),
                        expected: [real, bypassed],
                    },
                    {
                        modelId: "gemini-3-pro",
                        preserveReasoning: undefined,
                        storedBy: "another backend",
                        storedOrigin: "another-backend",
                        expected: [bypassed, bypassed],
                    },
                    {
                        modelId: "gpt-4",
                        preserveReasoning: undefined,
                        storedBy: "another backend",
                        storedOrigin: "another-backend",
                        expected: [untouched, untouched],
                    },
                ])("writes signatures for $modelId with a signature from $storedBy (preserveReasoning=$preserveReasoning)", async ({ modelId, preserveReasoning, storedOrigin, expected }) => {
                    useModel(modelId, { preserveReasoning });
                    const historyIds = ["call_1", "call_2"];
                    mockStream([{ choices: [{ delta: { content: "ok" } }] }]);
                    await collectStream(handler.createMessage("system", [
                        { role: "user", content: "Hello" },
                        signedAssistantMessage(historyIds, { origin: storedOrigin }),
                        toolResultsMessage(historyIds),
                    ], metadata));
                    expect(sentToolCalls(mockCreate)).toEqual(expected);
                });
                it.each([
                    { catalog: "a model missing from the catalog", listed: false, expected: [bypassed] },
                    { catalog: "an unflagged model in the catalog", listed: true, expected: [untouched] },
                ])("handles a sanitized __thought__ id on $catalog", async ({ listed, expected }) => {
                    useModel("my-gateway-model", {}, listed);
                    const historyId = SANITIZED_LITELLM_TOOL_CALL_ID;
                    mockStream([{ choices: [{ delta: { content: "ok" } }] }]);
                    await collectStream(handler.createMessage("system", [
                        { role: "user", content: "Hello" },
                        {
                            role: "assistant",
                            content: [{ type: "tool_use", id: historyId, name: "read_file", input: {} }],
                        },
                        toolResultsMessage([historyId]),
                    ], metadata));
                    expect(sentToolCalls(mockCreate)).toEqual(expected);
                });
                it.each([
                    { flag: true, expected: [bypassed, bypassed] },
                    { flag: undefined, expected: [untouched, untouched] },
                ])("sends the bypass for calls from another model on an alias when requiresThoughtSignatures is $flag", async ({ flag, expected }) => {
                    useModel("team-model", { requiresThoughtSignatures: flag });
                    const historyIds = ["toolu_1", "toolu_2"];
                    mockStream([{ choices: [{ delta: { content: "ok" } }] }]);
                    await collectStream(handler.createMessage("system", [
                        { role: "user", content: "Hello" },
                        {
                            role: "assistant",
                            content: historyIds.map((id) => ({
                                type: "tool_use",
                                id,
                                name: "read_file",
                                input: {},
                            })),
                        },
                        toolResultsMessage(historyIds),
                    ], metadata));
                    expect(sentToolCalls(mockCreate)).toEqual(expected);
                });
                // Mirrors docs/architecture/tla/ThoughtSignature.tla: no backend rejects a tool call in the history.
                describe("never sends a call that a backend rejects", () => {
                    const g1 = {
                        name: "g1",
                        url: "http://u1:4000",
                        model: "gemini-3-pro",
                        flagged: true,
                        runsGemini: true,
                    };
                    const g2 = { ...g1, name: "g2", url: "http://u2:4000" };
                    const g4 = { ...g1, name: "g4", model: "gemini-4-pro" };
                    const alias = { ...g1, name: "alias", model: "team-model" };
                    const other = {
                        ...g1,
                        name: "other",
                        model: "team-claude",
                        flagged: false,
                        runsGemini: false,
                    };
                    const native = { name: "native", model: "gemini-3-pro", flagged: true, runsGemini: true };
                    const targets = [g1, g2, g4, alias, other];
                    const cases = [...targets, native].flatMap((source) => (source.runsGemini ? [true, false] : [false]).flatMap((minted) => [1, 2].flatMap((n) => targets.flatMap((target) => [true, false].map((listed) => ({ source, minted, n, target, listed }))))));
                    // A model missing from the catalog gets the default info, as in RouterProvider.getModel.
                    function useCatalog(target, backend, listed = true) {
                        const requiresThoughtSignatures = listed && backend.flagged ? true : undefined;
                        const info = { ...litellmDefaultModelInfo, requiresThoughtSignatures };
                        vi.spyOn(target, "fetchModel").mockResolvedValue({ id: backend.model, info });
                        target["models"] = listed ? { [backend.model]: info } : {};
                    }
                    async function historyMessage(source, minted, n) {
                        const signature = `AY89sig${source.name}`;
                        const mintedId = `call_0__thought__${signature}`;
                        const viaLiteLlm = minted && source.url !== undefined;
                        const ids = Array.from({ length: n }, (_, i) => sanitizeToolUseId(i === 0 && viaLiteLlm ? mintedId : `call_${i}`));
                        const toolUses = ids.map((id) => ({
                            type: "tool_use",
                            id,
                            name: "read_file",
                            input: {},
                        }));
                        if (!minted) {
                            return { ids, signature, message: { role: "assistant", content: toolUses } };
                        }
                        if (!viaLiteLlm) {
                            return { ids, signature, message: signedAssistantMessage(ids, { signature }) };
                        }
                        const sourceHandler = new LiteLLMHandler({ ...mockOptions, litellmBaseUrl: source.url });
                        useCatalog(sourceHandler, source);
                        mockStream([
                            {
                                choices: [
                                    {
                                        delta: {
                                            tool_calls: [
                                                {
                                                    index: 0,
                                                    id: mintedId,
                                                    function: { name: "read_file", arguments: "{}" },
                                                    provider_specific_fields: { thought_signature: signature },
                                                },
                                            ],
                                        },
                                    },
                                ],
                            },
                        ]);
                        await collectStream(sourceHandler.createMessage("system", [{ role: "user", content: "Hi" }], metadata));
                        const message = prepareApiConversationMessage({
                            message: { role: "assistant", content: toolUses },
                            api: sourceHandler,
                            apiConfiguration: {
                                apiProvider: providerIdentifiers.litellm,
                                litellmModelId: source.model,
                            },
                            apiConversationHistory: [],
                        });
                        return { ids, signature, message };
                    }
                    it.each(cases)("$source.name history (minted=$minted, $n calls) sent to $target.name (listed=$listed)", async ({ source, minted, n, target, listed }) => {
                        const { ids, signature, message } = await historyMessage(source, minted, n);
                        handler = new LiteLLMHandler({ ...mockOptions, litellmBaseUrl: target.url });
                        useCatalog(handler, target, listed);
                        mockStream([{ choices: [{ delta: { content: "ok" } }] }]);
                        await collectStream(handler.createMessage("system", [{ role: "user", content: "Hello" }, message, toolResultsMessage(ids)], metadata));
                        const sent = (sentToolCalls(mockCreate) ?? []).map((call, i) => {
                            const fields = call
                                .provider_specific_fields;
                            return { i, id: call.id, sig: fields?.thought_signature };
                        });
                        // NoCorruptIdDecode holds for every catalog outcome. NoRejectedCall needs a listed model.
                        // A non-Gemini backend can reject the field (BerriAI/litellm#19739).
                        const decodesCorruptId = ({ sig, id }) => sig === undefined && id.includes("__thought__");
                        const invalidOrMissing = ({ i, sig }) => sig === undefined
                            ? i === 0
                            : sig !== dummySignature && !(sig === signature && source === target && i === 0);
                        const rejected = sent.filter((call) => target.runsGemini
                            ? decodesCorruptId(call) || (listed && invalidOrMissing(call))
                            : listed && call.sig !== undefined);
                        // SignatureDelivered: a LiteLLM backend gets back the signature it minted.
                        const delivered = !(minted && source === target) || sent[0]?.sig === signature;
                        expect(sent).toHaveLength(n);
                        expect(rejected).toEqual([]);
                        expect(delivered).toBe(true);
                    });
                });
            });
            it("should not inject thought signatures for non-Gemini models", async () => {
                const optionsWithGPT4 = {
                    ...mockOptions,
                    litellmModelId: "gpt-4",
                };
                handler = new LiteLLMHandler(optionsWithGPT4);
                vi.spyOn(handler, "fetchModel").mockResolvedValue({
                    id: "gpt-4",
                    info: { ...litellmDefaultModelInfo, maxTokens: 8192 },
                });
                const systemPrompt = "You are a helpful assistant";
                const messages = [
                    { role: "user", content: "Hello" },
                    {
                        role: "assistant",
                        content: [
                            { type: "text", text: "I'll help you with that." },
                            { type: "tool_use", id: "toolu_123", name: "read_file", input: { path: "test.txt" } },
                        ],
                    },
                    {
                        role: "user",
                        content: [{ type: "tool_result", tool_use_id: "toolu_123", content: "file contents" }],
                    },
                ];
                const mockStream = asyncStreamFrom([
                    {
                        choices: [{ delta: { content: "Response" } }],
                        usage: { prompt_tokens: 100, completion_tokens: 20 },
                    },
                ]);
                mockCreate.mockReturnValue({
                    withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
                });
                const metadata = {
                    tools: [
                        {
                            type: "function",
                            function: { name: "read_file", description: "Read a file", parameters: {} },
                        },
                    ],
                };
                const generator = handler.createMessage(systemPrompt, messages, metadata);
                await collectStream(generator);
                // Verify that thought_signature was NOT injected for non-Gemini model
                const createCall = mockCreate.mock.calls[0][0];
                const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0);
                expect(assistantMessage).toBeDefined();
                // Tool calls should not have provider_specific_fields added
                expect(assistantMessage.tool_calls[0].provider_specific_fields).toBeUndefined();
            });
        });
    });
    describe("reasoning field handling", () => {
        it("should yield reasoning chunks from reasoning_content delta", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning_content: "Let me think..." } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { content: "The answer is 42." } }],
                    usage: { prompt_tokens: 20, completion_tokens: 10 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "What is the answer?" }]);
            const results = await collectStream(generator);
            const reasoningChunk = results.find((c) => c.type === "reasoning");
            expect(reasoningChunk).toBeDefined();
            expect(reasoningChunk).toMatchObject({ type: "reasoning", text: "Let me think..." });
            const textChunk = results.find((c) => c.type === "text");
            expect(textChunk).toMatchObject({ type: "text", text: "The answer is 42." });
        });
        it("should yield reasoning chunks BEFORE text chunks when both are present in the exact same delta", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning_content: "thinking...", content: "answer" } }],
                    usage: { prompt_tokens: 10, completion_tokens: 10 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "Test simultaneous." }]);
            const results = await collectStream(generator);
            // Filter out usage chunks to focus on ordering of content
            const contentResults = results.filter((r) => r.type === "reasoning" || r.type === "text");
            // The order is strictly enforced here
            expect(contentResults).toEqual([
                { type: "reasoning", text: "thinking..." },
                { type: "text", text: "answer" },
            ]);
        });
        it("should yield reasoning chunks from reasoning delta field", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning: "Analyzing the problem..." } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { content: "Done." } }],
                    usage: { prompt_tokens: 10, completion_tokens: 5 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "Solve this." }]);
            const results = await collectStream(generator);
            const reasoningChunk = results.find((c) => c.type === "reasoning");
            expect(reasoningChunk).toBeDefined();
            expect(reasoningChunk).toMatchObject({ type: "reasoning", text: "Analyzing the problem..." });
        });
        it("should prefer reasoning_content over reasoning when both are present", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning_content: "from_reasoning_content", reasoning: "from_reasoning" } }],
                    usage: { prompt_tokens: 5, completion_tokens: 5 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "Test." }]);
            const results = await collectStream(generator);
            const reasoningChunks = results.filter((c) => c.type === "reasoning");
            expect(reasoningChunks).toHaveLength(1);
            expect(reasoningChunks[0]).toMatchObject({ type: "reasoning", text: "from_reasoning_content" });
        });
        it("should not yield reasoning chunk when reasoning field is present but falsy", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning_content: undefined } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { reasoning: "" } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { content: "Hello" } }],
                    usage: { prompt_tokens: 5, completion_tokens: 5 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "Hi" }]);
            const results = await collectStream(generator);
            const reasoningChunks = results.filter((c) => c.type === "reasoning");
            expect(reasoningChunks).toHaveLength(0);
        });
        it("should preserve whitespace-only reasoning chunks so streamed boundaries survive concatenation", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning_content: "Let's" } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { reasoning_content: " " } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { reasoning_content: "think" } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { reasoning_content: "\n\n" } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { reasoning_content: "next" } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { content: "Hello" } }],
                    usage: { prompt_tokens: 5, completion_tokens: 5 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "Hi" }]);
            const results = await collectStream(generator);
            const reasoningChunks = results.filter((c) => c.type === "reasoning");
            expect(reasoningChunks.map((c) => c.text).join("")).toBe("Let's think\n\nnext");
        });
        it("should fall back to reasoning when reasoning_content is null on the same delta", async () => {
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { reasoning_content: null, reasoning: "fallback thinking" } }],
                    usage: null,
                },
                {
                    choices: [{ delta: { content: "Answer." } }],
                    usage: { prompt_tokens: 5, completion_tokens: 5 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "Test." }]);
            const results = await collectStream(generator);
            const reasoningChunks = results.filter((c) => c.type === "reasoning");
            expect(reasoningChunks).toHaveLength(1);
            expect(reasoningChunks[0]).toMatchObject({ type: "reasoning", text: "fallback thinking" });
        });
    });
    describe("tool ID normalization", () => {
        it("should truncate tool IDs longer than 64 characters", async () => {
            const optionsWithBedrock = {
                ...mockOptions,
                litellmModelId: "bedrock/anthropic.claude-3-sonnet",
            };
            handler = new LiteLLMHandler(optionsWithBedrock);
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: "bedrock/anthropic.claude-3-sonnet",
                info: { ...litellmDefaultModelInfo, maxTokens: 8192 },
            });
            // Create a tool ID longer than 64 characters
            const longToolId = "toolu_" + "a".repeat(70); // 76 characters total
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                { role: "user", content: "Hello" },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "I'll help you with that." },
                        { type: "tool_use", id: longToolId, name: "read_file", input: { path: "test.txt" } },
                    ],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: longToolId, content: "file contents" }],
                },
            ];
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { content: "Response" } }],
                    usage: { prompt_tokens: 100, completion_tokens: 20 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            await collectStream(generator);
            // Verify that tool IDs are truncated to 64 characters or less
            const createCall = mockCreate.mock.calls[0][0];
            const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0);
            const toolMessage = createCall.messages.find((msg) => msg.role === "tool");
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.tool_calls[0].id.length).toBeLessThanOrEqual(64);
            expect(toolMessage).toBeDefined();
            expect(toolMessage.tool_call_id.length).toBeLessThanOrEqual(64);
        });
        it("should not modify tool IDs that are already within 64 characters", async () => {
            const optionsWithBedrock = {
                ...mockOptions,
                litellmModelId: "bedrock/anthropic.claude-3-sonnet",
            };
            handler = new LiteLLMHandler(optionsWithBedrock);
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: "bedrock/anthropic.claude-3-sonnet",
                info: { ...litellmDefaultModelInfo, maxTokens: 8192 },
            });
            // Create a tool ID within 64 characters
            const shortToolId = "toolu_01ABC123"; // Well under 64 characters
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                { role: "user", content: "Hello" },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "I'll help you with that." },
                        { type: "tool_use", id: shortToolId, name: "read_file", input: { path: "test.txt" } },
                    ],
                },
                {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: shortToolId, content: "file contents" }],
                },
            ];
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { content: "Response" } }],
                    usage: { prompt_tokens: 100, completion_tokens: 20 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            await collectStream(generator);
            // Verify that tool IDs are unchanged
            const createCall = mockCreate.mock.calls[0][0];
            const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0);
            const toolMessage = createCall.messages.find((msg) => msg.role === "tool");
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.tool_calls[0].id).toBe(shortToolId);
            expect(toolMessage).toBeDefined();
            expect(toolMessage.tool_call_id).toBe(shortToolId);
        });
        it("should maintain uniqueness with hash suffix when truncating", async () => {
            const optionsWithBedrock = {
                ...mockOptions,
                litellmModelId: "bedrock/anthropic.claude-3-sonnet",
            };
            handler = new LiteLLMHandler(optionsWithBedrock);
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: "bedrock/anthropic.claude-3-sonnet",
                info: { ...litellmDefaultModelInfo, maxTokens: 8192 },
            });
            // Create two tool IDs that differ only near the end
            const longToolId1 = "toolu_" + "a".repeat(60) + "_suffix1";
            const longToolId2 = "toolu_" + "a".repeat(60) + "_suffix2";
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                { role: "user", content: "Hello" },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "I'll help." },
                        { type: "tool_use", id: longToolId1, name: "read_file", input: { path: "test1.txt" } },
                        { type: "tool_use", id: longToolId2, name: "read_file", input: { path: "test2.txt" } },
                    ],
                },
                {
                    role: "user",
                    content: [
                        { type: "tool_result", tool_use_id: longToolId1, content: "file1 contents" },
                        { type: "tool_result", tool_use_id: longToolId2, content: "file2 contents" },
                    ],
                },
            ];
            const mockStream = asyncStreamFrom([
                {
                    choices: [{ delta: { content: "Response" } }],
                    usage: { prompt_tokens: 100, completion_tokens: 20 },
                },
            ]);
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: mockStream }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            await collectStream(generator);
            // Verify that truncated tool IDs are unique (hash suffix ensures this)
            const createCall = mockCreate.mock.calls[0][0];
            const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0);
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.tool_calls).toHaveLength(2);
            const id1 = assistantMessage.tool_calls[0].id;
            const id2 = assistantMessage.tool_calls[1].id;
            // Both should be truncated to 64 characters
            expect(id1.length).toBeLessThanOrEqual(64);
            expect(id2.length).toBeLessThanOrEqual(64);
            // They should be different (hash suffix ensures uniqueness)
            expect(id1).not.toBe(id2);
        });
    });
    describe("preserveReasoning message conversion", () => {
        const makeMockStream = () => asyncStreamFrom([
            {
                choices: [{ delta: { content: "ok" } }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
            },
        ]);
        it("uses convertToR1Format (merging tool-result text) when the model info sets preserveReasoning", async () => {
            const optionsWithReasoning = {
                ...mockOptions,
                litellmModelId: "deepseek-reasoner-alias",
            };
            handler = new LiteLLMHandler(optionsWithReasoning);
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: "deepseek-reasoner-alias",
                info: { ...litellmDefaultModelInfo, preserveReasoning: true },
            });
            const systemPrompt = "You are a helpful assistant";
            const messages = [
                { role: "user", content: "Hello" },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "I'll help." },
                        { type: "tool_use", id: "toolu_123", name: "read_file", input: { path: "test.txt" } },
                    ],
                    // DeepSeek-style interleaved thinking: must be echoed back in the next request.
                    reasoning_content: "Let me check the file first.",
                },
                {
                    role: "user",
                    content: [
                        { type: "tool_result", tool_use_id: "toolu_123", content: "file contents" },
                        { type: "text", text: "Thanks, continue." },
                    ],
                },
            ];
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: makeMockStream() }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            await collectStream(generator);
            const createCall = mockCreate.mock.calls[0][0];
            // convertToR1Format with mergeToolResultText folds the trailing text into the
            // tool message instead of appending a separate user message.
            const toolMessage = createCall.messages.find((msg) => msg.role === "tool");
            expect(toolMessage).toBeDefined();
            expect(toolMessage.content).toBe("file contents\n\nThanks, continue.");
            const trailingUserMessage = createCall.messages.find((msg) => msg.role === "user" && msg.content === "Thanks, continue.");
            expect(trailingUserMessage).toBeUndefined();
            // The whole point of routing through convertToR1Format: reasoning_content
            // must survive on the assistant message so the model doesn't reject the
            // follow-up request for missing prior reasoning.
            const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls?.length > 0);
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.reasoning_content).toBe("Let me check the file first.");
        });
        it("uses convertToOpenAiMessages (no merging) when the model info does not set preserveReasoning", async () => {
            vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: litellmDefaultModelId,
                info: { ...litellmDefaultModelInfo, preserveReasoning: undefined },
            });
            const systemPrompt = "You are a helpful assistant";
            // Task.buildCleanConversationHistory() (src/core/task/Task.ts) already strips the
            // reasoning content block before messages reach this handler when the model's
            // preserveReasoning is not true, so no reasoning_content/reasoning block is present
            // on the assistant message here — this input reflects what the handler actually
            // receives in that case.
            const messages = [
                { role: "user", content: "Hello" },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "I'll help." },
                        { type: "tool_use", id: "toolu_123", name: "read_file", input: { path: "test.txt" } },
                    ],
                },
                {
                    role: "user",
                    content: [
                        { type: "tool_result", tool_use_id: "toolu_123", content: "file contents" },
                        { type: "text", text: "Thanks, continue." },
                    ],
                },
            ];
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: makeMockStream() }),
            });
            const generator = handler.createMessage(systemPrompt, messages);
            await collectStream(generator);
            const createCall = mockCreate.mock.calls[0][0];
            const toolMessage = createCall.messages.find((msg) => msg.role === "tool");
            expect(toolMessage).toBeDefined();
            expect(toolMessage.content).toBe("file contents");
            const trailingUserMessage = createCall.messages.find((msg) => msg.role === "user" &&
                (msg.content === "Thanks, continue." ||
                    (Array.isArray(msg.content) &&
                        msg.content.some((part) => part.text === "Thanks, continue."))));
            expect(trailingUserMessage).toBeDefined();
            // No reasoning_content is sent to the API in this branch, matching what
            // buildCleanConversationHistory already stripped upstream.
            const assistantMessage = createCall.messages.find((msg) => msg.role === "assistant" && msg.tool_calls?.length > 0);
            expect(assistantMessage).toBeDefined();
            expect(assistantMessage.reasoning_content).toBeUndefined();
        });
    });
    describe("session ID header", () => {
        const makeMockStream = () => asyncStreamFrom([
            {
                choices: [{ delta: { content: "ok" } }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
            },
        ]);
        it("should send the X-Zoo-Session-ID header when a taskId is provided", async () => {
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: makeMockStream() }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                taskId: "task-123",
            });
            await collectStream(generator);
            const requestHeaders = mockCreate.mock.calls[0][1]?.headers;
            expect(requestHeaders).toMatchObject({ "X-Zoo-Session-ID": "task-123" });
        });
        it("should not send the X-Zoo-Session-ID header when no taskId is provided", async () => {
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: makeMockStream() }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "hi" }]);
            await collectStream(generator);
            const requestHeaders = mockCreate.mock.calls[0][1]?.headers;
            expect(requestHeaders).not.toHaveProperty("X-Zoo-Session-ID");
        });
        it("should not send the X-Zoo-Session-ID header when taskId is an empty string", async () => {
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: makeMockStream() }),
            });
            const generator = handler.createMessage("system", [{ role: "user", content: "hi" }], {
                taskId: "",
            });
            await collectStream(generator);
            const requestHeaders = mockCreate.mock.calls[0][1]?.headers;
            expect(requestHeaders).not.toHaveProperty("X-Zoo-Session-ID");
        });
    });
    describe("completePrompt", () => {
        it("should pass abort signal through to client", async () => {
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
            const controller = new AbortController();
            await handler.completePrompt("test prompt", { abortSignal: controller.signal });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), expect.objectContaining({ signal: controller.signal }));
        });
        it("should reject immediately with AbortError when the signal is pre-aborted, before model discovery", async () => {
            const fetchModelSpy = vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: litellmDefaultModelId,
                info: litellmDefaultModelInfo,
            });
            const controller = new AbortController();
            controller.abort();
            const error = await handler
                .completePrompt("test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("This operation was aborted");
            // The pre-abort fast-fail must run before provider model discovery:
            // an already-aborted request must not trigger getModels/refreshModels.
            expect(fetchModelSpy).not.toHaveBeenCalled();
            expect(mockCreate).not.toHaveBeenCalled();
        });
        it("should pass timeout through to client", async () => {
            // The SDK call receives the remaining budget, so pin the clock: on a loaded runner
            // real elapsed time between the deadline and the SDK call makes it 4999.
            vi.useFakeTimers();
            try {
                mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
                await handler.completePrompt("test prompt", { timeoutMs: 5000 });
                expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), expect.objectContaining({ timeout: 5000 }));
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should merge signal and timeoutMs together", async () => {
            // The SDK call receives the remaining budget, so pin the clock: without
            // fake timers instrumentation drift makes the remaining timeout 9999.
            vi.useFakeTimers();
            try {
                const controller = new AbortController();
                mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
                await handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 10000 });
                const passed = mockCreate.mock.calls[0][1];
                // The SDK receives a deadline-bounded signal merged from the caller's
                // signal and the absolute deadline — not the caller's raw signal.
                expect(passed.signal).toBeDefined();
                expect(passed.signal).not.toBe(controller.signal);
                expect(passed.timeout).toBe(10000);
                // Caller cancellation still propagates through the merged signal.
                controller.abort();
                expect(passed.signal?.aborted).toBe(true);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("should work without options (backward compatible)", async () => {
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
            const result = await handler.completePrompt("test prompt");
            expect(result).toBe("response");
        });
        it("should omit the timeout option for timeoutMs=0 (0 would abort immediately in the OpenAI SDK)", async () => {
            mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] });
            await handler.completePrompt("test prompt", { timeoutMs: 0 });
            expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), undefined);
        });
        it("normalizes fractional, non-finite, and overflowing timeoutMs before signaling", async () => {
            // AbortSignal.timeout validates its delay as uint32: 1500.5 used to
            // throw ERR_OUT_OF_RANGE from the deadline signal, Infinity threw
            // outside the completion try, and an overflowing value clamped to a
            // 1ms deadline that aborted instantly. All three must now behave.
            vi.useFakeTimers();
            try {
                mockCreate.mockResolvedValue({ choices: [{ message: { content: "response" } }] });
                // Fractional: rounded up and forwarded whole to the SDK.
                const frac = await handler.completePrompt("test prompt", { timeoutMs: 1500.5 });
                expect(frac).toBe("response");
                expect(mockCreate).toHaveBeenLastCalledWith(expect.objectContaining({ model: expect.any(String) }), expect.objectContaining({ timeout: 1501 }));
                // Infinity: means "no timeout" - no deadline signal, no option.
                const inf = await handler.completePrompt("test prompt", { timeoutMs: Infinity });
                expect(inf).toBe("response");
                expect(mockCreate).toHaveBeenLastCalledWith(expect.objectContaining({ model: expect.any(String) }), undefined);
                // Overflowing: capped deadline, not an immediate 1ms abort.
                const big = await handler.completePrompt("test prompt", { timeoutMs: 2_147_483_648 });
                expect(big).toBe("response");
                const passed = mockCreate.mock.calls.at(-1)[1];
                expect(passed.timeout).toBe(2_147_483_647);
                expect(passed.signal?.aborted).toBe(false);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("bounds the whole SDK retry sequence with the absolute deadline", async () => {
            // Regression: forwarding only the remaining budget as the SDK's
            // per-attempt `timeout` left the default two retries enabled, and each
            // retry adds a backoff sleep that is not signal-aware — the pinned SDK
            // reproduced three attempts and ~1,530ms elapsed for a 30ms timeout.
            // The absolute deadline must bound completion AND the retry waits.
            const actual = await vi.importActual("openai");
            const attemptSignals = [];
            const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
                attemptSignals.push(init?.signal);
                const signal = init?.signal;
                const onAbort = () => reject(signal?.reason ?? new DOMException("Request was aborted.", "AbortError"));
                if (signal?.aborted) {
                    onAbort();
                    return;
                }
                signal?.addEventListener("abort", onAbort, { once: true });
            });
            const realClient = new actual.default({
                baseURL: "http://localhost:4000/v1",
                apiKey: "test-key",
                fetch: hangingFetch,
            });
            Object.assign(handler, { client: realClient });
            const startedAt = Date.now();
            const error = await handler.completePrompt("test prompt", { timeoutMs: 30 }).catch((e) => e);
            const elapsed = Date.now() - startedAt;
            expect(error).toBeInstanceOf(Error);
            // Deadline expiry is a timeout, not a caller cancellation.
            expect(error.name).toBe("TimeoutError");
            // The deadline bounds the retry sequence: the first attempt is aborted
            // at the deadline and the SDK must not run its default retries past it.
            expect(attemptSignals).toHaveLength(1);
            // Well inside the old ~1,530ms blow-up, comfortably above the 30ms budget.
            expect(elapsed).toBeLessThan(1000);
        });
        it("settles caller cancellation during a non-signal-aware SDK retry sleep", async () => {
            // Regression: the settle race watched only the deadline signal, so a
            // caller cancelling while the SDK slept between retries waited for the
            // sleep to finish. The race must settle on the caller's abort.
            let attempt = 0;
            let releaseSleep;
            const sleepGate = new Promise((resolve) => {
                releaseSleep = resolve;
            });
            mockCreate.mockImplementation((_body, options) => {
                attempt += 1;
                return new Promise((_resolve, reject) => {
                    if (options?.signal?.aborted) {
                        reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
                        return;
                    }
                    // First attempt fails like a retryable 429; the SDK then sleeps
                    // without watching the signal, which the gate models.
                    void sleepGate.then(() => {
                        reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
                    });
                });
            });
            const controller = new AbortController();
            const startedAt = Date.now();
            const completion = handler
                .completePrompt("test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            await flushMacrotasks();
            controller.abort();
            const error = await completion;
            const elapsed = Date.now() - startedAt;
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
            // Settled on the abort, not on the retry sleep.
            expect(elapsed).toBeLessThan(1000);
            expect(attempt).toBe(1);
            releaseSleep();
        });
        it("reports deadline expiry as a timeout, not as caller cancellation, when the SDK aborts at the deadline", async () => {
            // The SDK surfaces deadline expiry as an abort-shaped error
            // (APIUserAbortError). With no caller abort in play it must surface as
            // the distinct TimeoutError, never as "The LiteLLM request was aborted".
            let capturedSignal;
            mockCreate.mockImplementationOnce((_body, options) => {
                capturedSignal = options?.signal;
                return new Promise((_resolve, reject) => {
                    const onAbort = () => reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
                    if (options?.signal?.aborted) {
                        onAbort();
                        return;
                    }
                    options?.signal?.addEventListener("abort", onAbort, { once: true });
                });
            });
            const error = await handler.completePrompt("test prompt", { timeoutMs: 30 }).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("TimeoutError");
            expect(error.message).toBe("The LiteLLM completion request timed out");
            // The SDK call carries a deadline-bounded signal even without a caller
            // signal, so in-flight attempts are aborted at the deadline.
            expect(capturedSignal).toBeDefined();
            expect(capturedSignal?.aborted).toBe(true);
        });
        it("still reports caller cancellation as AbortError when a deadline is also active", async () => {
            const controller = new AbortController();
            let requestStartedResolve;
            const requestStarted = new Promise((resolve) => {
                requestStartedResolve = resolve;
            });
            mockCreate.mockImplementationOnce((_body, options) => {
                requestStartedResolve();
                return new Promise((_resolve, reject) => {
                    const onAbort = () => reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
                    if (options?.signal?.aborted) {
                        onAbort();
                        return;
                    }
                    options?.signal?.addEventListener("abort", onAbort, { once: true });
                });
            });
            const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 30000 });
            await requestStarted;
            controller.abort();
            const error = await promise.catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("should surface a standard AbortError when the signal is aborted while the request is in flight", async () => {
            const controller = new AbortController();
            // Readiness barrier: resolves once the SDK call has started, so the
            // abort lands while the request is in flight — not during model
            // discovery, which now settles via the rejectOnAbort race first.
            let requestStartedResolve;
            const requestStarted = new Promise((resolve) => {
                requestStartedResolve = resolve;
            });
            // The request stays pending until the external signal aborts it; the
            // mock rejects with a plain (non-abort) error once the signal has
            // aborted, so the catch block must classify it via signal.aborted.
            mockCreate.mockImplementationOnce((_body, options) => {
                requestStartedResolve();
                const signal = options?.signal;
                return new Promise((_resolve, reject) => {
                    const fail = () => reject(new Error("LiteLLM API error"));
                    if (signal?.aborted) {
                        fail();
                        return;
                    }
                    signal?.addEventListener("abort", fail, { once: true });
                });
            });
            const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal });
            // Abort while the (pending) request is in flight — after discovery and
            // entry, so the pre-abort fast-fail and the discovery race do not
            // settle it first and the catch block handles the SDK rejection.
            await requestStarted;
            controller.abort();
            const error = await promise.catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("should surface a standard AbortError when the SDK throws an abort error before the signal flag propagates", async () => {
            // The signal flag has not propagated yet, but the SDK rejects with its
            // own abort error: isRequestAborted must catch the error-name branch.
            mockCreate.mockRejectedValueOnce(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
            const controller = new AbortController();
            const error = await handler
                .completePrompt("test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("should surface the wrapped provider error when the request fails without options", async () => {
            mockCreate.mockRejectedValueOnce(new Error("boom"));
            const error = await handler.completePrompt("test prompt").catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.message).toBe("LiteLLM completion error: boom");
        });
        it("should surface the wrapped provider error when the request fails with options but no signal", async () => {
            mockCreate.mockRejectedValueOnce(new Error("boom"));
            const error = await handler.completePrompt("test prompt", { timeoutMs: 0 }).catch((e) => e);
            expect(error.message).toBe("LiteLLM completion error: boom");
        });
    });
    describe("createMessage abort signal (bridging)", () => {
        const messages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        it("should reject immediately with AbortError when the external signal is pre-aborted", async () => {
            const fetchModelSpy = vi.spyOn(handler, "fetchModel").mockResolvedValue({
                id: litellmDefaultModelId,
                info: litellmDefaultModelInfo,
            });
            const controller = new AbortController();
            controller.abort();
            const stream = handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const error = await collectStream(stream).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("This operation was aborted");
            // The pre-abort fast-fail must run before provider model discovery:
            // an already-aborted request must not trigger getModels/refreshModels.
            expect(fetchModelSpy).not.toHaveBeenCalled();
            expect(mockCreate).not.toHaveBeenCalled();
        });
        it("should abort the in-flight stream when the external signal is triggered", async () => {
            const controller = new AbortController();
            const addEventListenerSpy = vi.spyOn(controller.signal, "addEventListener");
            const removeEventListenerSpy = vi.spyOn(controller.signal, "removeEventListener");
            let capturedSignal;
            // Readiness barrier: resolves once the request-local signal is captured and
            // the (mocked) request has started, instead of guessing a fixed delay.
            let requestStartedResolve;
            const requestStarted = new Promise((resolve) => {
                requestStartedResolve = resolve;
            });
            // The stream is built inside the mock implementation so that capturedSignal
            // is already set before the abort-aware chunk is created.
            mockCreate.mockImplementationOnce((_body, options) => {
                capturedSignal = options?.signal;
                requestStartedResolve();
                const pendingAbort = new Promise((_resolve, reject) => {
                    const onAbort = () => reject(new DOMException("aborted", "AbortError"));
                    if (capturedSignal?.aborted) {
                        onAbort();
                        return;
                    }
                    capturedSignal?.addEventListener("abort", onAbort, { once: true });
                });
                // A correctly aborted request stops pulling at the top-of-loop break
                // and never reads this element, so its rejection must be handled
                // here to keep it from being reported as an unhandled rejection.
                void pendingAbort.catch(() => undefined);
                const mockStream = asyncStreamFrom([
                    {
                        choices: [{ delta: { content: "partial" } }],
                        usage: undefined,
                    },
                    pendingAbort,
                ]);
                return { withResponse: vi.fn().mockResolvedValue({ data: mockStream }) };
            });
            const stream = handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const collector = collectStream(stream).catch((e) => e);
            await requestStarted;
            controller.abort();
            // Bound the wait so a broken abort bridge fails this test fast (and fails
            // the Stryker mutant) instead of hanging until the runner timeout.
            const error = await withSettleGuard(collector, 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
            expect(capturedSignal).toBeDefined();
            expect(capturedSignal?.aborted).toBe(true);
            // The streaming bridge (RequestConfigBuilder.addMergedSignal) uses
            // AbortSignal.any. The only manual listener on the external signal is
            // the transient discovery-race listener (rejectOnAbort); it must be
            // detached by the time the request settles — no listener may outlive
            // the request. Exactly one registration proves the streaming bridge
            // itself adds no manual listeners of its own.
            expect(addEventListenerSpy).toHaveBeenCalledTimes(1);
            const registeredListener = addEventListenerSpy.mock.calls[0]?.[1];
            expect(typeof registeredListener).toBe("function");
            expect(removeEventListenerSpy).toHaveBeenCalledWith("abort", registeredListener);
        });
        it("should wrap a non-abort stream failure with the i18n-free provider message and no metadata", async () => {
            // createMessage awaits create(...).withResponse(), so the failure must
            // surface from the withResponse() call, not from create() itself.
            mockCreate.mockReturnValueOnce({
                withResponse: vi.fn().mockRejectedValue(new Error("boom")),
            });
            const error = await collectStream(handler.createMessage("system", messages)).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.message).toBe("LiteLLM streaming error: boom");
        });
        it("should wrap a non-abort stream failure when metadata exists without an abort signal", async () => {
            mockCreate.mockReturnValueOnce({
                withResponse: vi.fn().mockRejectedValue(new Error("boom")),
            });
            const error = await collectStream(handler.createMessage("system", messages, makeCreateMessageMetadata())).catch((e) => e);
            expect(error.message).toBe("LiteLLM streaming error: boom");
        });
    });
    describe("model discovery cancellation (rejectOnAbort)", () => {
        const messages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        it("settles with AbortError when the external signal aborts during model discovery", async () => {
            // The shared single-flight discovery fetch is in flight (a cold-cache
            // model fetch that never settles): the request must not wait for it.
            const discoveryStarted = new Promise((resolve) => {
                vi.mocked(getModels).mockImplementationOnce(() => new Promise(() => {
                    resolve();
                }));
            });
            const controller = new AbortController();
            const stream = handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const collector = collectStream(stream).catch((e) => e);
            await discoveryStarted;
            controller.abort();
            // Bound the wait so a broken discovery race fails this test fast
            // (and fails the Stryker mutant) instead of hanging.
            const error = await withSettleGuard(collector, 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("preserves the model-fetch error when discovery fails without an abort", async () => {
            const boom = new Error("Failed to fetch LiteLLM models: No response from server. Check LiteLLM server status and base URL.");
            vi.mocked(getModels).mockRejectedValueOnce(boom);
            const error = await collectStream(handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: new AbortController().signal }))).catch((e) => e);
            // Exact identity: a non-abort discovery failure must not be wrapped
            // or misclassified as a cancellation.
            expect(error).toBe(boom);
        });
        it("preserves the model-fetch error when discovery fails and no metadata is passed", async () => {
            const boom = new Error("Failed to fetch LiteLLM models: No response from server. Check LiteLLM server status and base URL.");
            vi.mocked(getModels).mockRejectedValueOnce(boom);
            const error = await collectStream(handler.createMessage("system", messages)).catch((e) => e);
            // The catch's re-classification must read the signal through the
            // optional chain: a bare `metadata.abortSignal` would throw a
            // TypeError here instead of surfacing the fetcher's error.
            expect(error).toBe(boom);
        });
        it("normalizes a fetcher AbortError-shaped discovery failure to the standard AbortError", async () => {
            // A low-level transport can reject with an AbortError-named error that
            // is not the standard abort message (the SDK's DOMException shape).
            // The catch must normalize it via the isRequestAborted error-name
            // branch even though the signal never aborted.
            vi.mocked(getModels).mockRejectedValueOnce(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
            const error = await collectStream(handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: new AbortController().signal }))).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("normalizes to AbortError when the signal aborts while discovery is failing", async () => {
            // Discovery rejects only once the signal aborts: whichever settles the
            // race first (the abort listener or the forwarded failure), the
            // surfaced error must be the standard AbortError.
            const controller = new AbortController();
            const discoveryStarted = new Promise((resolve) => {
                vi.mocked(getModels).mockImplementationOnce(() => new Promise((_resolve, reject) => {
                    resolve();
                    controller.signal.addEventListener("abort", () => reject(new Error("Failed to fetch LiteLLM models: 503 Service Unavailable.")), { once: true });
                }));
            });
            const stream = handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: controller.signal }));
            const collector = collectStream(stream).catch((e) => e);
            await discoveryStarted;
            controller.abort();
            const error = await withSettleGuard(collector, 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("does not let one request's abort settle a concurrent request sharing the discovery fetch", async () => {
            // One handler: both requests join the same single-flight fetchModel.
            let discoveryResolve;
            const discoveryStarted = new Promise((resolve) => {
                vi.mocked(getModels).mockImplementationOnce(() => new Promise((resolveModels) => {
                    discoveryResolve = resolveModels;
                    resolve();
                }));
            });
            const abortedController = new AbortController();
            const siblingController = new AbortController();
            const aborted = collectStream(handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: abortedController.signal }))).catch((e) => e);
            // The sibling request must keep flowing normally once the shared
            // discovery settles.
            mockCreate.mockImplementationOnce(() => ({
                withResponse: vi.fn().mockResolvedValue({
                    data: asyncStreamFrom([{ choices: [{ delta: { content: "sibling" } }], usage: undefined }]),
                }),
            }));
            const sibling = collectStream(handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: siblingController.signal }))).catch((e) => e);
            await discoveryStarted;
            abortedController.abort();
            const abortedError = await aborted;
            expect(abortedError.name).toBe("AbortError");
            // The shared fetch still runs (the discovery promise is still
            // pending, which this test owns), so the sibling request cannot
            // have settled yet.
            let siblingSettled = false;
            void sibling.then(() => {
                siblingSettled = true;
            });
            // Drain the microtask queue (and one macrotask) before asserting:
            // an erroneous early settlement (e.g. the abort leaking into the
            // sibling) settles `sibling` in a microtask, so an assertion
            // right after attaching the callback could never observe it.
            await flushMacrotasks();
            expect(siblingSettled).toBe(false);
            // ...and settles normally once the shared discovery resolves.
            discoveryResolve({ [litellmDefaultModelId]: litellmDefaultModelInfo });
            const siblingResult = await sibling;
            expect(siblingResult).toBeInstanceOf(Array);
            const siblingStream = siblingResult;
            expect(siblingStream.filter((chunk) => chunk.type === "text").map((chunk) => chunk.text)).toEqual([
                "sibling",
            ]);
        });
        it("settles completePrompt with AbortError when the signal aborts during model discovery", async () => {
            const discoveryStarted = new Promise((resolve) => {
                vi.mocked(getModels).mockImplementationOnce(() => new Promise(() => {
                    resolve();
                }));
            });
            const controller = new AbortController();
            const collector = handler
                .completePrompt("test prompt", { abortSignal: controller.signal })
                .catch((e) => e);
            await discoveryStarted;
            controller.abort();
            const error = await withSettleGuard(collector, 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("settles completePrompt with a timeout error when timeoutMs elapses during model discovery", async () => {
            // A per-request timeout bounds discovery as well: a stalled cold-cache
            // fetch must not outlive the requested timeout. A timeout is not a
            // user cancellation, so it surfaces as a timeout-specific error
            // instead of the abort contract error.
            vi.mocked(getModels).mockImplementationOnce(() => new Promise(() => { }));
            const error = await withSettleGuard(handler.completePrompt("test prompt", { timeoutMs: 50 }).then(() => new Error("completePrompt unexpectedly resolved"), (e) => e), 3000);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("TimeoutError");
            expect(error.message).toBe("The LiteLLM model discovery timed out");
        });
        it("passes only the remaining timeout budget to the SDK after discovery", async () => {
            // Discovery consumes part of the configured timeout: the SDK call
            // must receive the remaining budget, not the full timeoutMs. Pin the clock
            // so coverage or Stryker instrumentation drift cannot move the measured budget.
            vi.useFakeTimers();
            try {
                vi.mocked(getModels).mockImplementationOnce(() => new Promise((resolve) => {
                    // eslint-disable-next-line no-restricted-globals -- vi.useFakeTimers drives this timer
                    setTimeout(() => resolve({ [litellmDefaultModelId]: litellmDefaultModelInfo }), 50);
                }));
                mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "ok" } }] });
                const pending = handler.completePrompt("test prompt", { timeoutMs: 500 });
                await vi.advanceTimersByTimeAsync(50);
                const result = await pending;
                expect(result).toBe("ok");
                const createOptions = mockCreate.mock.calls[0]?.[1];
                expect(createOptions?.timeout).toBe(450);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("preserves the model-fetch error when completePrompt's discovery fails without a signal", async () => {
            // No abort signal and no timeout: a plain fetcher failure surfaces
            // unwrapped (the SDK section's completion-error wrap does not cover
            // discovery) and must never be reclassified as a cancellation.
            const boom = new Error("Failed to fetch LiteLLM models: No response from server.");
            vi.mocked(getModels).mockRejectedValueOnce(boom);
            const error = await handler.completePrompt("test prompt").catch((e) => e);
            expect(error).toBe(boom);
        });
        it("normalizes a fetcher AbortError-shaped discovery failure in completePrompt", async () => {
            // As in createMessage: the discovery catch is the only re-classifier
            // on this path (the SDK section's catch does not cover discovery), so
            // an AbortError-named fetcher failure must normalize to the standard
            // AbortError even though the signal never aborted.
            vi.mocked(getModels).mockRejectedValueOnce(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
            const error = await handler.completePrompt("test prompt", { timeoutMs: 0 }).catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
    });
    describe("createMessage streaming loop abort defense", () => {
        const messages = [
            {
                role: "user",
                content: "Hello",
            },
        ];
        function chunkOf(delta) {
            return { choices: [{ delta }] };
        }
        function startStream(signal, generator) {
            mockCreate.mockReturnValue({
                withResponse: vi.fn().mockResolvedValue({ data: generator }),
            });
            return handler.createMessage("system", messages, makeCreateMessageMetadata({ abortSignal: signal }));
        }
        it("rejects with AbortError instead of yielding text content after a mid-chunk abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([chunkOf({ reasoning_content: "reasoning", content: "content" })]));
            const first = await stream.next();
            expect(first.value?.type).toBe("reasoning");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("rejects with AbortError instead of yielding a tool call after a mid-chunk abort", async () => {
            const controller = new AbortController();
            const stream = startStream(controller.signal, asyncStreamFrom([
                chunkOf({
                    content: "content",
                    tool_calls: [
                        {
                            index: 0,
                            id: "1",
                            type: "function",
                            function: { name: "f", arguments: "{}" },
                        },
                    ],
                }),
            ]));
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
        });
        it("does not process or pull chunks beyond the aborted point and surfaces AbortError instead of completing the stream", async () => {
            const controller = new AbortController();
            let pulls = 0;
            const generator = (async function* () {
                pulls++;
                yield chunkOf({ content: "first" });
                pulls++;
                // Reasoning shape: its reasoning yield is the first yield of the
                // iteration and carries no pre-yield guard, so only the top-of-loop
                // break prevents it from leaking.
                yield chunkOf({ reasoning_content: "buffered" });
                pulls++;
                yield chunkOf({ content: "third" });
            })();
            const stream = startStream(controller.signal, generator);
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            controller.abort();
            const error = await stream.next().catch((e) => e);
            expect(error).toBeInstanceOf(Error);
            expect(error.name).toBe("AbortError");
            expect(error.message).toBe("The LiteLLM request was aborted");
            // The for-await mechanism pulls the already-buffered chunk before the
            // top-of-loop check runs; the break must ensure it is not processed and
            // that no chunk beyond it is pulled.
            expect(pulls).toBe(2);
        });
        it("completes normally for a usage-only chunk with empty choices (delta is undefined)", async () => {
            const controller = new AbortController();
            // Real OpenAI-shaped streams end with a usage-only chunk whose choices
            // array is empty: delta is undefined, so the chunk must be skipped
            // without touching the optional-chained delta fields.
            const generator = asyncStreamFrom([
                chunkOf({ content: "content" }),
                { choices: [], usage: { prompt_tokens: 5, completion_tokens: 7 } },
            ]);
            const stream = startStream(controller.signal, generator);
            const first = await stream.next();
            expect(first.value?.type).toBe("text");
            const chunks = [];
            for await (const c of stream)
                chunks.push(c);
            expect(chunks).toHaveLength(1);
            // Assert the mapped usage values, not just the type: this branch maps
            // prompt_tokens/completion_tokens onto the usage chunk (L365-366).
            expect(chunks[0]).toMatchObject({ type: "usage", inputTokens: 5, outputTokens: 7 });
        });
    });
    describe("model catalog", () => {
        it("reports its cache scope", () => {
            const handler = new LiteLLMHandler(mockOptions);
            expect(handler.getModelCacheScope()).toEqual({ urlScoped: true, keyScoped: true, authScoped: false });
        });
        it("applies adaptive metadata.reasoningEffort on createMessage when reasoningEffort is Auto", async () => {
            const handler = new LiteLLMHandler({
                litellmApiKey: "test-key",
                litellmModelId: "gpt-6-astra",
            });
            mockCreate.mockReturnValueOnce({
                withResponse: vi.fn().mockResolvedValue({
                    data: asyncStreamFrom([{ choices: [{ delta: { content: "ok" } }] }]),
                    response: { headers: new Headers() },
                }),
            });
            await collectStream(handler.createMessage("system", [{ role: "user", content: "hi" }], {
                taskId: "t1",
                reasoningEffort: "high",
            }));
            expect(mockCreate.mock.calls[0][0].reasoning_effort).toBe("high");
        });
    });
});
//# sourceMappingURL=lite-llm.spec.js.map