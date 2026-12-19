import { OpenRouterHandler } from "../openrouter";
import { collectStream, sseResponse } from "../../../test-utils/stream";
const mockGetModels = vi.fn();
const mockGetModelEndpoints = vi.fn();
vi.mock("../fetchers/modelCache", () => ({ getModels: (...args) => mockGetModels(...args) }));
vi.mock("../fetchers/modelEndpointCache", () => ({
    getModelEndpoints: (...args) => mockGetModelEndpoints(...args),
}));
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: { instance: { captureException: vi.fn() } },
}));
const mockFetch = vi.fn();
function sseChunk(payload) {
    return `data: ${JSON.stringify(payload)}\n\n`;
}
function recordingStream(modelId) {
    return [
        sseChunk({
            id: "gen_test",
            object: "chat.completion.chunk",
            created: 1,
            model: modelId,
            choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }],
        }),
        sseChunk({
            id: "gen_test",
            object: "chat.completion.chunk",
            created: 1,
            model: modelId,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
        sseChunk({
            id: "gen_test",
            object: "chat.completion.chunk",
            created: 1,
            model: modelId,
            choices: [],
            usage: {
                prompt_tokens: 100,
                completion_tokens: 5,
                total_tokens: 105,
                cost: 0.001,
                prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 32 },
            },
        }),
        "data: [DONE]\n\n",
    ].join("");
}
async function replay(modelId, options = {}) {
    mockGetModels.mockResolvedValue(options.models ?? {});
    mockGetModelEndpoints.mockResolvedValue({});
    mockFetch.mockResolvedValueOnce(sseResponse(recordingStream(modelId)));
    const handler = new OpenRouterHandler({ openRouterApiKey: "test-key", openRouterModelId: modelId });
    const messages = options.messages ?? [{ role: "user", content: options.userText ?? "hello" }];
    const chunks = await collectStream(handler.createMessage("system prompt", messages, options.taskId ? { taskId: options.taskId } : undefined));
    const [input, init] = mockFetch.mock.calls[0];
    const body = await new Request(input, init).json();
    return { chunks, body };
}
describe("OpenRouter prompt caching (issues #2502, #1277)", () => {
    beforeEach(() => {
        mockFetch.mockReset();
        mockGetModels.mockReset();
        mockGetModelEndpoints.mockReset();
        vi.stubGlobal("fetch", mockFetch);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });
    it.each(["deepseek/deepseek-r1-0528", "perplexity/sonar-reasoning"])("keeps the folded R1 user message intact when caching is enabled for %s", async (modelId) => {
        // R1 format folds the system prompt into the first user message (DeepSeek
        // recommends the user role over the system role). The Anthropic breaker
        // must NOT run for R1 models: it overwrites messages[0] (the folded
        // system prompt plus the first user turn), and a restore would either
        // duplicate the system prompt or, with multimodal content, drop it.
        const { body } = await replay(modelId, {
            models: {
                [modelId]: {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    supportsPromptCache: true,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
            userText: "fix login",
        });
        const messages = body.messages;
        expect(messages).toHaveLength(1);
        expect(messages[0].role).toBe("user");
        // The folded user message keeps the system prompt plus the user text,
        // each exactly once. R1 conversion folds with a single "\n".
        expect(messages[0].content).toBe("system prompt\nfix login");
        expect(JSON.stringify(messages[0].content).match(/system prompt/g)).toHaveLength(1);
    });
    it.each(["deepseek/deepseek-r1-0528", "perplexity/sonar-reasoning"])("does not drop the folded R1 user turn for %s when it has multimodal content", async (modelId) => {
        // With an image, R1 content is a part array, not a string. The breaker
        // previously lost it; skipping the breaker for R1 keeps both the folded
        // system prompt and the image turn in place.
        const { body } = await replay(modelId, {
            models: {
                [modelId]: {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    supportsPromptCache: true,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "text", text: "fix login" },
                        {
                            type: "image",
                            source: {
                                type: "base64",
                                media_type: "image/png",
                                data: "iVBORw0KGgo=",
                            },
                        },
                    ],
                },
            ],
        });
        const messages = body.messages;
        // Assert the complete outgoing array: a single user message whose
        // ordered parts are the folded system prompt plus user text, then
        // the image part with its exact data URL.
        expect(messages).toEqual([
            {
                role: "user",
                content: [
                    { type: "text", text: "system prompt" },
                    { type: "text", text: "fix login" },
                    { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
                ],
            },
        ]);
    });
    it.each([
        {
            name: "adds cache markers when the catalog record reports supportsPromptCache: true",
            supportsPromptCache: true,
        },
        {
            name: "adds no cache markers when the catalog record omits supportsPromptCache",
            supportsPromptCache: undefined,
        },
    ])("marks or leaves the request unmarked for a non-allowlisted, non-R1 model: $name", async ({ supportsPromptCache }) => {
        // `openai/gpt-4.1-nano` is neither R1 nor on the static allowlist, so
        // capability comes exclusively from the catalog record. If the
        // `supportsPromptCache === true` branch were removed, Case A would fail;
        // if the catalog check were ignored in favor of unconditional marking,
        // Case B would fail.
        const { body } = await replay("openai/gpt-4.1-nano", {
            models: {
                "openai/gpt-4.1-nano": {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    ...(typeof supportsPromptCache === "boolean" && { supportsPromptCache }),
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
        });
        const messages = body.messages;
        if (supportsPromptCache === true) {
            // Case A: the breaker rewrote the system message with a cache_control
            // marker and normalized the user text into an array of parts.
            expect(messages).toEqual([
                {
                    role: "system",
                    content: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
                },
                { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] },
            ]);
        }
        else {
            // Case B: nothing is marked anywhere in the outgoing body.
            expect(messages).toEqual([
                { role: "system", content: "system prompt" },
                { role: "user", content: "hello" },
            ]);
            expect(JSON.stringify(messages)).not.toContain("cache_control");
        }
    });
    it("leaves R1-format messages untouched when caching is disabled", async () => {
        // No cache pricing and no allowlist membership: no markers are added and
        // the breaker does not run, so the folded R1 user message survives as-is.
        const { body } = await replay("deepseek/deepseek-r1-0528", {
            models: {
                "deepseek/deepseek-r1-0528": {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    supportsPromptCache: false,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
            userText: "fix login",
        });
        const messages = body.messages;
        expect(messages).toHaveLength(1);
        expect(messages[0].role).toBe("user");
        // R1 conversion folds consecutive user messages with a single "\n".
        expect(messages[0].content).toBe("system prompt\nfix login");
        expect(JSON.stringify(messages)).not.toContain("cache_control");
    });
    it("does not add cache breakpoints for a model whose catalog record has no cache pricing", async () => {
        // No cache-read pricing and no allowlist membership: the request must
        // stay unmarked.
        const { body } = await replay("openai/gpt-4.1-nano", {
            models: {
                "openai/gpt-4.1-nano": {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    supportsPromptCache: false,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
        });
        expect(JSON.stringify(body.messages)).not.toContain("cache_control");
    });
    it("falls back to the static allowlist when the catalog record omits cache capability", async () => {
        // Record without cache pricing, but the id is allowlisted: markers are
        // still added.
        const { body } = await replay("anthropic/claude-3.5-sonnet", {
            models: {
                "anthropic/claude-3.5-sonnet": {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
        });
        const messages = body.messages;
        expect(JSON.stringify(messages.find((message) => message.role === "system"))).toContain("cache_control");
    });
    it.each([
        {
            name: "hyphen-spelled id matching a dot-spelled allowlist entry",
            requestId: "anthropic/claude-sonnet-4-5",
            allowlistedId: "anthropic/claude-sonnet-4.5",
        },
        {
            name: "dot-spelled id matching a hyphen-spelled allowlist entry",
            requestId: "anthropic/claude-opus-5.5",
            allowlistedId: "anthropic/claude-opus-5-5",
        },
    ])("falls back to the static allowlist in both dot/hyphen directions when supportsPromptCache is omitted: $name", async ({ requestId, allowlistedId }) => {
        // The catalog record omits supportsPromptCache, so capability comes
        // exclusively from the static fallback. Normalizing both sides makes
        // the lookup match regardless of which spelling the request id and
        // the allowlist entry use.
        const { body } = await replay(requestId, {
            models: {
                [requestId]: {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
        });
        // Sanity: the request id must not literally equal an allowlist entry.
        expect(allowlistedId).not.toBe(requestId);
        // Assert the complete outgoing messages array: the Anthropic breaker
        // normalizes content into parts and marks the system message and the
        // last user message with cache_control.
        expect(body.messages).toEqual([
            {
                role: "system",
                content: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
            },
            { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] },
        ]);
    });
    it("sends a stable session_id derived from the task id", async () => {
        const { body } = await replay("openai/gpt-4.1-nano", { taskId: "task-123" });
        expect(body.session_id).toBe("task-123");
    });
    it("omits session_id when no task id is available", async () => {
        const { body } = await replay("openai/gpt-4.1-nano");
        expect(body).not.toHaveProperty("session_id");
    });
    it("reports cache_write_tokens as cacheWriteTokens in the usage chunk", async () => {
        const { chunks } = await replay("openai/gpt-4.1-nano", { taskId: "task-123" });
        expect(chunks.filter((chunk) => chunk.type === "usage")).toEqual([
            {
                type: "usage",
                inputTokens: 100,
                outputTokens: 5,
                cacheReadTokens: 64,
                cacheWriteTokens: 32,
                reasoningTokens: undefined,
                totalCost: 0.001,
            },
        ]);
    });
    it("preserves the full conversation in R1 format with caching", async () => {
        // Regression test: with the Anthropic breaker skipped for R1 models, the
        // full history must survive R1 conversion untouched. With history
        // [user "first", assistant "answer", user "latest"], no message may be
        // dropped, duplicated, or reordered, and the folded first user message
        // must keep the system prompt exactly once.
        const { body } = await replay("deepseek/deepseek-r1-0528", {
            models: {
                "deepseek/deepseek-r1-0528": {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    supportsPromptCache: true,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
            messages: [
                { role: "user", content: "first" },
                { role: "assistant", content: "answer" },
                { role: "user", content: "latest" },
            ],
        });
        const messages = body.messages;
        // Assert the complete ordered message array: folded first user,
        // assistant "answer", and user "latest" — no conversation history is
        // dropped, duplicated, reordered, and no cached system message is
        // injected. Exact equality (not substring checks) so duplicated
        // content such as "latest\nlatest" cannot pass.
        expect(messages).toEqual([
            { role: "user", content: "system prompt\nfirst" },
            { role: "assistant", content: "answer" },
            { role: "user", content: "latest" },
        ]);
        expect(JSON.stringify(messages)).not.toContain("cache_control");
    });
    it.each(["google/gemini-cache-test", "~google/gemini-cache-test"])("adds Gemini cache breakpoints for a non-allowlisted google id: %s", async (modelId) => {
        // Google ids that are not on the static allowlist must still get the
        // Gemini markers when the catalog record reports supportsPromptCache.
        // The `~` alias prefix must be stripped before the provider check, or
        // the id would fall through to the Anthropic breaker.
        const { body } = await replay(modelId, {
            models: {
                [modelId]: {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    supportsPromptCache: true,
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
            messages: [
                { role: "user", content: "first" },
                { role: "assistant", content: "answer" },
                { role: "user", content: "latest" },
            ],
        });
        const messages = body.messages;
        // Assert the complete ordered array: system prompt with a Gemini
        // cache_control marker, then the conversation. The Gemini breaker
        // normalizes user text into parts and marks every 10th user message
        // (none here: only two user turns), but it must not attach the
        // Anthropic-shape markers to non-first user messages, and the
        // conversation must survive in order with no duplication.
        expect(messages).toEqual([
            {
                role: "system",
                content: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
            },
            { role: "user", content: [{ type: "text", text: "first" }] },
            { role: "assistant", content: "answer" },
            { role: "user", content: [{ type: "text", text: "latest" }] },
        ]);
    });
    it.each([
        { name: "supportsPromptCache omitted", supportsPromptCache: undefined },
        { name: "supportsPromptCache false", supportsPromptCache: false },
    ])("leaves a non-allowlisted google id unmarked when the catalog record lacks cache capability: $name", async ({ supportsPromptCache }) => {
        // Negative case for the Gemini test id: without catalog cache
        // capability and without allowlist membership, no breaker may run,
        // so the request stays unmarked end to end.
        const modelId = "google/gemini-cache-test";
        const { body } = await replay(modelId, {
            models: {
                [modelId]: {
                    maxTokens: 8192,
                    contextWindow: 200_000,
                    ...(typeof supportsPromptCache === "boolean" && { supportsPromptCache }),
                    inputPrice: 1,
                    outputPrice: 2,
                    description: "test model",
                },
            },
            messages: [
                { role: "user", content: "first" },
                { role: "assistant", content: "answer" },
                { role: "user", content: "latest" },
            ],
        });
        // Assert the complete ordered array: no cache_control anywhere, and
        // user text is not rewritten into parts by any breaker.
        expect(body.messages).toEqual([
            { role: "system", content: "system prompt" },
            { role: "user", content: "first" },
            { role: "assistant", content: "answer" },
            { role: "user", content: "latest" },
        ]);
        expect(JSON.stringify(body.messages)).not.toContain("cache_control");
    });
});
//# sourceMappingURL=openrouter-prompt-caching.spec.js.map