import { VERCEL_AI_GATEWAY_PROMPT_CACHING_MODELS } from "@roo-code/types";
// npx vitest run src/api/providers/fetchers/__tests__/vercel-ai-gateway.spec.ts
import axios from "axios";
import { VERCEL_AI_GATEWAY_VISION_ONLY_MODELS, VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS } from "@roo-code/types";
import { getVercelAiGatewayModels, parseVercelAiGatewayModel } from "../vercel-ai-gateway";
vitest.mock("axios");
const mockedAxios = axios;
describe("Vercel AI Gateway Fetchers", () => {
    beforeEach(() => {
        vitest.clearAllMocks();
    });
    describe("getVercelAiGatewayModels", () => {
        const mockResponse = {
            data: {
                object: "list",
                data: [
                    {
                        id: "anthropic/claude-sonnet-4",
                        object: "model",
                        created: 1640995200,
                        owned_by: "anthropic",
                        name: "Claude Sonnet 4",
                        description: "Claude Sonnet 4 significantly improves on Sonnet 3.7's industry-leading capabilities",
                        context_window: 200000,
                        max_tokens: 64000,
                        type: "language",
                        pricing: {
                            input: "3.00",
                            output: "15.00",
                            input_cache_write: "3.75",
                            input_cache_read: "0.30",
                        },
                    },
                    {
                        id: "anthropic/claude-3.5-haiku",
                        object: "model",
                        created: 1640995200,
                        owned_by: "anthropic",
                        name: "Claude 3.5 Haiku",
                        description: "Claude 3.5 Haiku is fast and lightweight",
                        context_window: 200000,
                        max_tokens: 32000,
                        type: "language",
                        pricing: {
                            input: "1.00",
                            output: "5.00",
                            input_cache_write: "1.25",
                            input_cache_read: "0.10",
                        },
                    },
                    {
                        id: "dall-e-3",
                        object: "model",
                        created: 1640995200,
                        owned_by: "openai",
                        name: "DALL-E 3",
                        description: "DALL-E 3 image generation model",
                        context_window: 4000,
                        max_tokens: 1000,
                        type: "image",
                        pricing: {
                            input: "40.00",
                            output: "0.00",
                        },
                    },
                ],
            },
        };
        it("fetches and parses models correctly", async () => {
            mockedAxios.get.mockResolvedValueOnce(mockResponse);
            const models = await getVercelAiGatewayModels();
            expect(mockedAxios.get).toHaveBeenCalledWith("https://ai-gateway.vercel.sh/v1/models", {
                signal: undefined,
            });
            expect(Object.keys(models)).toHaveLength(2); // Only language models
            expect(models["anthropic/claude-sonnet-4"]).toBeDefined();
            expect(models["anthropic/claude-3.5-haiku"]).toBeDefined();
        });
        it("handles API errors gracefully", async () => {
            const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(function () { });
            mockedAxios.get.mockRejectedValueOnce(new Error("Network error"));
            const models = await getVercelAiGatewayModels();
            expect(models).toEqual({});
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining("Error fetching Vercel AI Gateway models"));
            consoleErrorSpy.mockRestore();
        });
        it("handles invalid response schema gracefully", async () => {
            const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(function () { });
            mockedAxios.get.mockResolvedValueOnce({
                data: {
                    invalid: "response",
                    data: "not an array",
                },
            });
            const models = await getVercelAiGatewayModels();
            expect(models).toEqual({});
            expect(consoleErrorSpy).toHaveBeenCalled();
            consoleErrorSpy.mockRestore();
        });
        it("passes the caller's abort signal to the catalog request", async () => {
            const controller = new AbortController();
            mockedAxios.get.mockResolvedValueOnce({ data: { object: "list", data: [] } });
            await getVercelAiGatewayModels(undefined, { signal: controller.signal });
            expect(mockedAxios.get).toHaveBeenCalledWith("https://ai-gateway.vercel.sh/v1/models", {
                signal: controller.signal,
            });
        });
        it("rejects with an AbortError when the signal aborts the pending request", async () => {
            const controller = new AbortController();
            mockedAxios.get.mockImplementation((_url, config) => {
                // Mirror the HTTP client: a request rejects when its signal fires,
                // including when the signal was already aborted when the request started.
                return new Promise((_resolve, reject) => {
                    if (config?.signal?.aborted) {
                        reject(new Error("canceled"));
                        return;
                    }
                    config?.signal?.addEventListener?.("abort", () => reject(new Error("canceled")), { once: true });
                });
            });
            const fetchPromise = getVercelAiGatewayModels(undefined, { signal: controller.signal });
            controller.abort();
            await expect(fetchPromise).rejects.toMatchObject({ name: "AbortError" });
        });
        it("continues processing with partially valid schema", async () => {
            const consoleErrorSpy = vitest.spyOn(console, "error").mockImplementation(function () { });
            const invalidResponse = {
                data: {
                    invalid_root: "response",
                    data: [
                        {
                            id: "anthropic/claude-sonnet-4",
                            object: "model",
                            created: 1640995200,
                            owned_by: "anthropic",
                            name: "Claude Sonnet 4",
                            description: "Claude Sonnet 4",
                            context_window: 200000,
                            max_tokens: 64000,
                            type: "language",
                            pricing: {
                                input: "3.00",
                                output: "15.00",
                            },
                        },
                    ],
                },
            };
            mockedAxios.get.mockResolvedValueOnce(invalidResponse);
            const models = await getVercelAiGatewayModels();
            expect(consoleErrorSpy).toHaveBeenCalled();
            expect(models["anthropic/claude-sonnet-4"]).toBeDefined();
            consoleErrorSpy.mockRestore();
        });
    });
    describe("parseVercelAiGatewayModel", () => {
        const baseModel = {
            id: "test/model",
            object: "model",
            created: 1640995200,
            owned_by: "test",
            name: "Test Model",
            description: "A test model",
            context_window: 100000,
            max_tokens: 8000,
            type: "language",
            pricing: {
                input: "2.50",
                output: "10.00",
            },
        };
        it("applies Google's authoritative limits and thinking levels to google/gemini-4-argon", () => {
            // The gateway catalog reports context_window and max_tokens of 1,000,000;
            // Google's documented limits are a shared 1,048,576-token window and a
            // 65,536-token single-request output cap.
            const result = parseVercelAiGatewayModel({
                id: "google/gemini-4-argon",
                model: {
                    ...baseModel,
                    id: "google/gemini-4-argon",
                    name: "Gemini 4 Argon",
                    owned_by: "google",
                    context_window: 1_000_000,
                    max_tokens: 1_000_000,
                    tags: ["reasoning", "vision", "tool-use", "implicit-caching"],
                },
            });
            expect(result).toMatchObject({
                contextWindow: 1_048_576,
                maxTokens: 65_536,
                supportsImages: true,
                supportsReasoningEffort: ["low", "medium", "high"],
                reasoningEffort: "medium",
                supportsTemperature: false,
            });
        });
        it.each(["openai/gpt-6-astra", "openai/gpt-6-astra-fast"])("applies required Astra request constraints to %s", (id) => {
            const result = parseVercelAiGatewayModel({
                id,
                model: {
                    ...baseModel,
                    id,
                    name: "GPT-6 Astra",
                    owned_by: "openai",
                    context_window: 1_050_000,
                    max_tokens: 128_000,
                    tags: ["reasoning", "tool-use", "vision"],
                },
            });
            expect(result).toMatchObject({
                supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "medium",
                supportsTemperature: false,
            });
        });
        it("parses basic model info correctly", () => {
            const result = parseVercelAiGatewayModel({
                id: "test/model",
                model: baseModel,
            });
            expect(result).toEqual({
                maxTokens: 8000,
                contextWindow: 100000,
                supportsImages: false,
                supportsPromptCache: false,
                inputPrice: 2500000,
                outputPrice: 10000000,
                cacheWritesPrice: undefined,
                cacheReadsPrice: undefined,
                description: "A test model",
            });
        });
        it("parses cache pricing when available", () => {
            const modelWithCache = {
                ...baseModel,
                pricing: {
                    input: "3.00",
                    output: "15.00",
                    input_cache_write: "3.75",
                    input_cache_read: "0.30",
                },
            };
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-4",
                model: modelWithCache,
            });
            expect(result).toMatchObject({
                supportsPromptCache: true,
                cacheWritesPrice: 3750000,
                cacheReadsPrice: 300000,
            });
        });
        // Property: exact members disable temperature. Other models keep the parser default.
        it.each([
            { id: "anthropic/claude-fable-5.1", overridden: true },
            { id: "anthropic/claude-fable-5", overridden: true },
            { id: "anthropic/claude-sonnet-5", overridden: true },
            { id: "anthropic/claude-sonnet-5.5", overridden: true },
            { id: "anthropic/claude-opus-5", overridden: true },
            { id: "anthropic/claude-opus-5-5", overridden: true },
            { id: "anthropic/claude-haiku-5.5", overridden: true },
            { id: "anthropic/claude-sonnet-4", overridden: false },
            { id: "anthropic/claude-sonnet-5.50", overridden: false },
            { id: "anthropic/claude-sonnet-5-5", overridden: false },
        ])("preserves the temperature override for $id", ({ id, overridden }) => {
            const result = parseVercelAiGatewayModel({ id, model: { ...baseModel, id } });
            expect(result.supportsTemperature).toBe(overridden ? false : undefined);
        });
        it("marks Claude Fable 5 as not supporting temperature", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-fable-5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-fable-5",
                    context_window: 1000000,
                    max_tokens: 128000,
                },
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
        });
        it("marks Claude Fable 5.1 as not supporting temperature and parses its cache pricing", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-fable-5.1",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-fable-5.1",
                    context_window: 1000000,
                    max_tokens: 128000,
                    pricing: {
                        input: "0.00001",
                        output: "0.00005",
                        input_cache_write: "0.0000125",
                        input_cache_read: "0.00000025",
                    },
                },
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.cacheReadsPrice).toBe(0.25);
            expect(result.supportsTemperature).toBe(false);
        });
        it("marks Claude Sonnet 5 as not supporting temperature", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-sonnet-5",
                    context_window: 1000000,
                    max_tokens: 128000,
                },
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
        });
        it("marks Claude Sonnet 5.5 as not supporting temperature", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-5.5",
                model: {
                    ...baseModel,
                    tags: undefined,
                    id: "anthropic/claude-sonnet-5.5",
                    context_window: 1000000,
                    max_tokens: 128000,
                },
            });
            expect(VERCEL_AI_GATEWAY_PROMPT_CACHING_MODELS.has("anthropic/claude-sonnet-5.5")).toBe(true);
            expect(result.supportsImages).toBe(true);
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
        });
        it("marks Claude Opus 5 as not supporting temperature", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-opus-5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-opus-5",
                    context_window: 1000000,
                    max_tokens: 128000,
                },
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
        });
        it("marks Claude Opus 5.5 as not supporting temperature", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-opus-5-5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-opus-5-5",
                    context_window: 1000000,
                    max_tokens: 128000,
                },
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
        });
        it("marks Claude Haiku 5.5 as not supporting temperature", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-haiku-5.5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-haiku-5.5",
                    context_window: 1000000,
                    max_tokens: 128000,
                },
            });
            expect(result.maxTokens).toBe(128000);
            expect(result.contextWindow).toBe(1000000);
            expect(result.supportsTemperature).toBe(false);
        });
        it("detects vision-only models", () => {
            // claude 3.5 haiku in VERCEL_AI_GATEWAY_VISION_ONLY_MODELS
            const visionModel = {
                ...baseModel,
                id: "anthropic/claude-3.5-haiku",
            };
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-3.5-haiku",
                model: visionModel,
            });
            expect(result.supportsImages).toBe(VERCEL_AI_GATEWAY_VISION_ONLY_MODELS.has("anthropic/claude-3.5-haiku"));
        });
        it("detects vision and tools models", () => {
            // 4 sonnet in VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS
            const visionToolsModel = {
                ...baseModel,
                id: "anthropic/claude-sonnet-4",
            };
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-4",
                model: visionToolsModel,
            });
            expect(result.supportsImages).toBe(VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS.has("anthropic/claude-sonnet-4"));
        });
        it("prefers live vision tags over hardcoded allowlists", () => {
            const taggedVision = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-4.5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-sonnet-4.5",
                    tags: ["tool-use", "vision"],
                },
            });
            expect(taggedVision.supportsImages).toBe(true);
            const taggedTextOnly = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-4",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-sonnet-4",
                    tags: ["tool-use"],
                },
            });
            expect(taggedTextOnly.supportsImages).toBe(false);
        });
        it("falls back to allowlists when tags are absent", () => {
            const result = parseVercelAiGatewayModel({
                id: "anthropic/claude-sonnet-4.5",
                model: {
                    ...baseModel,
                    id: "anthropic/claude-sonnet-4.5",
                },
            });
            expect(result.supportsImages).toBe(true);
        });
        it("handles missing cache pricing", () => {
            const modelNoCachePricing = {
                ...baseModel,
                pricing: {
                    input: "2.50",
                    output: "10.00",
                    // No cache pricing
                },
            };
            const result = parseVercelAiGatewayModel({
                id: "test/model",
                model: modelNoCachePricing,
            });
            expect(result.supportsPromptCache).toBe(false);
            expect(result.cacheWritesPrice).toBeUndefined();
            expect(result.cacheReadsPrice).toBeUndefined();
        });
        it("handles partial cache pricing", () => {
            const modelPartialCachePricing = {
                ...baseModel,
                pricing: {
                    input: "2.50",
                    output: "10.00",
                    input_cache_write: "3.00",
                    // Missing input_cache_read
                },
            };
            const result = parseVercelAiGatewayModel({
                id: "test/model",
                model: modelPartialCachePricing,
            });
            expect(result.supportsPromptCache).toBe(false);
            expect(result.cacheWritesPrice).toBe(3000000);
            expect(result.cacheReadsPrice).toBeUndefined();
        });
        it("validates all vision model categories", () => {
            // Test a few models from each category
            const visionOnlyModels = ["anthropic/claude-3.5-haiku", "google/gemini-1.5-flash-8b"];
            const visionAndToolsModels = ["anthropic/claude-sonnet-4", "openai/gpt-4o"];
            visionOnlyModels.forEach((modelId) => {
                if (VERCEL_AI_GATEWAY_VISION_ONLY_MODELS.has(modelId)) {
                    const result = parseVercelAiGatewayModel({
                        id: modelId,
                        model: { ...baseModel, id: modelId },
                    });
                    expect(result.supportsImages).toBe(true);
                }
            });
            visionAndToolsModels.forEach((modelId) => {
                if (VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS.has(modelId)) {
                    const result = parseVercelAiGatewayModel({
                        id: modelId,
                        model: { ...baseModel, id: modelId },
                    });
                    expect(result.supportsImages).toBe(true);
                }
            });
        });
    });
});
//# sourceMappingURL=vercel-ai-gateway.spec.js.map