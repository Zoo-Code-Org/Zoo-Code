import { openAiCodexOAuthManager } from "../../../integrations/openai-codex/oauth";
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream";
import { OpenAiCodexHandler } from "../openai-codex";
import { OpenAiNativeHandler } from "../openai-native";
const create = vi.hoisted(() => vi.fn());
vi.mock("openai", async () => {
    const { mockOpenAiResponsesClient } = await import("../../../test-utils/api");
    return mockOpenAiResponsesClient(create);
});
const apiModelId = "gpt-6.3-astra";
describe(`${apiModelId} usage accounting`, () => {
    afterEach(() => vi.restoreAllMocks());
    it("bills short-context token classes with 12h cache-write split at Astra rates", async () => {
        create.mockImplementation(() => asyncStreamFrom([
            {
                type: "response.completed",
                response: {
                    usage: {
                        input_tokens: 50_000,
                        output_tokens: 1_000,
                        input_tokens_details: {
                            cached_tokens: 30_000,
                            cache_write_tokens: 10_000,
                            cache_write_tokens_details: { ttl_12h_tokens: 4_000 },
                        },
                        output_tokens_details: { reasoning_tokens: 300 },
                    },
                },
            },
        ]));
        const handler = new OpenAiNativeHandler({ apiModelId, openAiNativeApiKey: "test-key" });
        const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]));
        const usage = chunks.find((chunk) => chunk.type === "usage");
        expect(usage).toMatchObject({
            inputTokens: 50_000,
            outputTokens: 1_000,
            cacheWriteTokens: 10_000,
            cacheWrite12hTokens: 4_000,
            cacheReadTokens: 30_000,
            reasoningTokens: 300,
        });
        // 6k x $10 + 4k x $20 + 30k x $0.40 + 10k x $8 + 1k x $40, per million tokens
        expect(usage?.totalCost).toBeCloseTo(0.272, 10);
        expect(chunks.filter((chunk) => chunk.type === "usage")).toHaveLength(1);
    });
    it("applies long-context rates above the 272K threshold", async () => {
        create.mockImplementation(() => asyncStreamFrom([
            {
                type: "response.completed",
                response: {
                    usage: {
                        input_tokens: 300_000,
                        output_tokens: 1_000,
                        input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 30_000 },
                    },
                },
            },
        ]));
        const handler = new OpenAiNativeHandler({ apiModelId, openAiNativeApiKey: "test-key" });
        const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]));
        const usage = chunks.find((chunk) => chunk.type === "usage");
        expect(usage).toMatchObject({
            inputTokens: 300_000,
            outputTokens: 1_000,
            cacheWriteTokens: 30_000,
            cacheReadTokens: 100_000,
        });
        // 170k x $16 + 30k x $20 + 100k x $0.80 + 1k x $60, per million tokens
        expect(usage?.totalCost).toBeCloseTo(3.46, 10);
    });
    it("reports Codex subscription usage without per-token cost", async () => {
        vi.spyOn(openAiCodexOAuthManager, "getAccessToken").mockResolvedValue("test-token");
        vi.spyOn(openAiCodexOAuthManager, "getAccountId").mockResolvedValue("test-account");
        create.mockImplementation(() => asyncStreamFrom([
            {
                type: "response.completed",
                response: {
                    usage: {
                        input_tokens: 40_000,
                        output_tokens: 500,
                        input_tokens_details: { cached_tokens: 25_000 },
                        cache_write_tokens: 5_000,
                        output_tokens_details: { reasoning_tokens: 300 },
                    },
                },
            },
        ]));
        const handler = new OpenAiCodexHandler({ apiModelId });
        const chunks = await collectStream(handler.createMessage("System", [{ role: "user", content: "Hi" }]));
        const usage = chunks.find((chunk) => chunk.type === "usage");
        expect(usage).toMatchObject({
            inputTokens: 40_000,
            outputTokens: 500,
            cacheWriteTokens: 5_000,
            cacheReadTokens: 25_000,
            reasoningTokens: 300,
            totalCost: 0,
        });
    });
});
//# sourceMappingURL=openai-gpt-6.3.spec.js.map