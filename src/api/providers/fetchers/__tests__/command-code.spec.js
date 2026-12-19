// npx vitest run src/api/providers/fetchers/__tests__/command-code.spec.ts
import axios from "axios";
import nock from "nock";
import { vi } from "vitest";
import { getCommandCodeModels, inferSupportsImages, parseCommandCodeModel } from "../command-code";
import { clearModelsDevCache } from "../modelsDev";
vi.mock("axios", () => ({
    default: {
        get: vi.fn(),
    },
}));
describe("Command Code fetchers", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        nock.cleanAll();
        clearModelsDevCache();
    });
    afterEach(() => {
        nock.cleanAll();
    });
    describe("inferSupportsImages", () => {
        it.each([
            ["deepseek/deepseek-v4.1-flash", true],
            ["deepseek/deepseek-v4-flash", false],
            ["minimax/minimax-m2.7", false],
            ["z-ai/glm-5.2", false],
            ["google/gemini-3.1-flash-lite", true],
            ["openai/gpt-5.2", true],
            ["openai/o3-mini", true],
            ["qwen/qwen3-vl-235b", true],
            ["z-ai/glm-4.5v", true],
            ["meta/llama-3.2-90b-vision-instruct", true],
            ["mistral/pixtral-large", true],
        ])("infers image support for %s as %s", (modelId, expected) => {
            expect(inferSupportsImages(modelId)).toBe(expected);
        });
    });
    describe("parseCommandCodeModel", () => {
        it("prefers a reported image flag over models.dev and family inference", () => {
            expect(parseCommandCodeModel({ id: "google/gemini-3.1-flash-lite", supports_images: false }, {
                providerKey: "commandcode",
                isProviderSpecific: true,
                entry: { modalities: { input: ["text", "image"] } },
            }).supportsImages).toBe(false);
            expect(parseCommandCodeModel({ id: "deepseek/deepseek-v4-flash", supportsImages: true }).supportsImages).toBe(true);
        });
        it("uses declared input modalities when the payload provides them", () => {
            expect(parseCommandCodeModel({
                id: "custom/model",
                modalities: { input: ["text", "image"] },
            }).supportsImages).toBe(true);
            expect(parseCommandCodeModel({
                id: "google/gemini-3.1-flash-lite",
                modalities: { input: ["text"] },
            }).supportsImages).toBe(false);
        });
        it("enriches capabilities, limits, reasoning, and pricing from models.dev metadata", () => {
            const parsed = parseCommandCodeModel({
                id: "deepseek/deepseek-v4.1-flash",
                name: "DeepSeek V4.1 Flash (latest)",
                context_length: 1_000_000,
            }, {
                providerKey: "commandcode",
                isProviderSpecific: true,
                entry: {
                    description: "DeepSeek V4.1 Flash model for reasoning and agentic coding",
                    modalities: { input: ["text", "image"] },
                    reasoning: true,
                    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
                    tool_call: true,
                    limit: { context: 1_000_000, output: 384_000 },
                    cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
                },
            });
            expect(parsed).toMatchObject({
                displayName: "DeepSeek V4.1 Flash",
                description: "DeepSeek V4.1 Flash model for reasoning and agentic coding",
                contextWindow: 1_000_000,
                maxTokens: 384_000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 0.15,
                outputPrice: 0.6,
                cacheReadsPrice: 0.003,
                supportsReasoningEffort: ["disable", "low", "high", "max"],
            });
            expect(parsed.supportsToolCalling).toBeUndefined();
        });
        it("marks tool calling unsupported when models.dev reports tool_call=false", () => {
            const parsed = parseCommandCodeModel({ id: "plain/model" }, {
                providerKey: "commandcode",
                isProviderSpecific: true,
                entry: { tool_call: false, reasoning: false },
            });
            expect(parsed.supportsToolCalling).toBe(false);
            expect(parsed.supportsReasoningEffort).toBeUndefined();
        });
        it("falls back to family inference when neither payload nor models.dev has capability data", () => {
            expect(parseCommandCodeModel({ id: "google/gemini-3.1-flash-lite" }).supportsImages).toBe(true);
            expect(parseCommandCodeModel({ id: "minimax/minimax-m2.7" }).supportsImages).toBe(false);
        });
    });
    describe("getCommandCodeModels", () => {
        it("enriches both commandcode-listed and canonical fallback models from models.dev", async () => {
            vi.mocked(axios.get).mockResolvedValue({
                data: {
                    data: [
                        {
                            id: "deepseek/deepseek-v4.1-flash",
                            name: "DeepSeek V4.1 Flash (latest)",
                            context_length: 1_000_000,
                            supported_endpoints: ["/chat/completions", "/messages"],
                        },
                        {
                            id: "zai-org/GLM-5.4",
                            name: "GLM 5.4",
                            context_length: 1_048_576,
                            supported_endpoints: ["/chat/completions"],
                        },
                        {
                            id: "deepseek/deepseek-v4.1-flash-ultrafast",
                            name: "DeepSeek V4.1 Flash Ultrafast",
                            context_length: 1_048_576,
                            supported_endpoints: ["/chat/completions"],
                        },
                        {
                            id: "claude-sonnet-4-6",
                            name: "Claude Sonnet 4.6",
                            context_length: 1_000_000,
                            supported_endpoints: ["/messages"],
                        },
                    ],
                },
            });
            nock("https://models.dev")
                .get("/api.json")
                .reply(200, {
                commandcode: {
                    models: {
                        "deepseek/deepseek-v4.1-flash": {
                            modalities: { input: ["text", "image"] },
                            reasoning: true,
                            reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
                            limit: { context: 1_000_000, output: 384_000 },
                            cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
                        },
                    },
                },
                kilo: {
                    models: {
                        "z-ai/glm-5.4": {
                            modalities: { input: ["text", "image", "video"] },
                            reasoning: true,
                            reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
                            limit: { context: 1_048_576, output: 131_072 },
                            cost: { input: 0.4, output: 1.6, cache_read: 0.04 },
                        },
                    },
                },
            });
            const models = await getCommandCodeModels("cmd_test_key");
            expect(Object.keys(models)).toEqual([
                "deepseek/deepseek-v4.1-flash",
                "zai-org/GLM-5.4",
                "deepseek/deepseek-v4.1-flash-ultrafast",
            ]);
            expect(models["deepseek/deepseek-v4.1-flash"]).toMatchObject({
                maxTokens: 384_000,
                supportsImages: true,
                supportsPromptCache: true,
                inputPrice: 0.15,
                outputPrice: 0.6,
                cacheReadsPrice: 0.003,
            });
            expect(models["zai-org/GLM-5.4"]).toMatchObject({
                maxTokens: 131_072,
                supportsImages: true,
                supportsPromptCache: true,
                supportsReasoningEffort: ["disable", "low", "high", "max"],
            });
            // Canonical lookup does not copy prices from a different provider.
            expect(models["zai-org/GLM-5.4"].inputPrice).toBeUndefined();
            // Tier suffix fallback inherits v4.1-flash capabilities cleanly.
            expect(models["deepseek/deepseek-v4.1-flash-ultrafast"]).toMatchObject({
                maxTokens: 384_000,
                supportsImages: true,
                supportsPromptCache: true,
            });
        });
        it("still returns /models entries cleanly when models.dev fails", async () => {
            vi.mocked(axios.get).mockResolvedValue({
                data: {
                    data: [
                        {
                            id: "deepseek/deepseek-v4.1-flash",
                            name: "DeepSeek V4.1 Flash",
                            context_length: 1_000_000,
                            supported_endpoints: ["/chat/completions"],
                        },
                    ],
                },
            });
            nock("https://models.dev").get("/api.json").replyWithError("network down");
            const models = await getCommandCodeModels();
            expect(models["deepseek/deepseek-v4.1-flash"]).toMatchObject({
                supportsImages: true,
                supportsPromptCache: false,
                supportsReasoningEffort: ["disable", "low", "high", "max"],
            });
        });
    });
});
//# sourceMappingURL=command-code.spec.js.map