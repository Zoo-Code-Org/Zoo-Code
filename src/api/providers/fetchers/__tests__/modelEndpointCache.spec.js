// npx vitest run api/providers/fetchers/__tests__/modelEndpointCache.spec.ts
import { vi, describe, it, expect, beforeEach } from "vitest";
import { providerIdentifiers } from "@roo-code/types";
import { getModelEndpoints } from "../modelEndpointCache";
import * as modelCache from "../modelCache";
import * as openrouter from "../openrouter";
vi.mock("../modelCache");
vi.mock("../openrouter");
const handler = {
    fetchModels: vi.fn(),
    getModelCacheScope: () => ({ urlScoped: false, keyScoped: false, authScoped: false }),
};
describe("modelEndpointCache", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    describe("getModelEndpoints", () => {
        it("should copy model-level capabilities from parent model to endpoints", async () => {
            // Mock the parent model data with capabilities
            const mockParentModels = {
                "anthropic/claude-sonnet-4": {
                    maxTokens: 8192,
                    contextWindow: 200000,
                    supportsImages: true,
                    supportsPromptCache: true,
                    supportsReasoningEffort: true,
                    supportedParameters: ["max_tokens", "temperature", "reasoning"],
                    inputPrice: 3,
                    outputPrice: 15,
                },
            };
            // Mock endpoint data WITHOUT capabilities (as returned by API)
            const mockEndpoints = {
                anthropic: {
                    maxTokens: 8192,
                    contextWindow: 200000,
                    supportsImages: true,
                    supportsPromptCache: true,
                    inputPrice: 3,
                    outputPrice: 15,
                    // Note: No supportsReasoningEffort, or supportedParameters
                },
                "amazon-bedrock": {
                    maxTokens: 8192,
                    contextWindow: 200000,
                    supportsImages: true,
                    supportsPromptCache: true,
                    inputPrice: 3,
                    outputPrice: 15,
                },
            };
            vi.spyOn(modelCache, "getModels").mockResolvedValue(mockParentModels);
            vi.spyOn(openrouter, "getOpenRouterModelEndpoints").mockResolvedValue(mockEndpoints);
            const result = await getModelEndpoints({
                router: providerIdentifiers.openrouter,
                modelId: "anthropic/claude-sonnet-4",
                endpoint: "anthropic",
            }, handler);
            // Verify capabilities were copied from parent to ALL endpoints
            expect(result.anthropic.supportsReasoningEffort).toBe(true);
            expect(result.anthropic.supportedParameters).toEqual(["max_tokens", "temperature", "reasoning"]);
            expect(result["amazon-bedrock"].supportsReasoningEffort).toBe(true);
            expect(result["amazon-bedrock"].supportedParameters).toEqual(["max_tokens", "temperature", "reasoning"]);
        });
        it("should create independent array copies to avoid shared references", async () => {
            const mockParentModels = {
                "test/model": {
                    maxTokens: 1000,
                    contextWindow: 10000,
                    supportsPromptCache: false,
                    supportedParameters: ["max_tokens", "temperature"],
                },
            };
            const mockEndpoints = {
                "endpoint-1": {
                    maxTokens: 1000,
                    contextWindow: 10000,
                    supportsPromptCache: false,
                },
                "endpoint-2": {
                    maxTokens: 1000,
                    contextWindow: 10000,
                    supportsPromptCache: false,
                },
            };
            vi.spyOn(modelCache, "getModels").mockResolvedValue(mockParentModels);
            vi.spyOn(openrouter, "getOpenRouterModelEndpoints").mockResolvedValue(mockEndpoints);
            const result = await getModelEndpoints({
                router: providerIdentifiers.openrouter,
                modelId: "test/model",
                endpoint: "endpoint-1",
            }, handler);
            // Modify one endpoint's array
            result["endpoint-1"].supportedParameters?.push("reasoning");
            // Verify the other endpoint's array was NOT affected (independent copy)
            expect(result["endpoint-1"].supportedParameters).toHaveLength(3);
            expect(result["endpoint-2"].supportedParameters).toHaveLength(2);
        });
        it("should handle missing parent model gracefully", async () => {
            const mockParentModels = {};
            const mockEndpoints = {
                anthropic: {
                    maxTokens: 8192,
                    contextWindow: 200000,
                    supportsImages: true,
                    supportsPromptCache: true,
                },
            };
            vi.spyOn(modelCache, "getModels").mockResolvedValue(mockParentModels);
            vi.spyOn(openrouter, "getOpenRouterModelEndpoints").mockResolvedValue(mockEndpoints);
            const result = await getModelEndpoints({
                router: providerIdentifiers.openrouter,
                modelId: "missing/model",
                endpoint: "anthropic",
            }, handler);
            // Should not crash, but copied capabilities will be undefined
            expect(result.anthropic).toBeDefined();
            expect(result.anthropic.supportedParameters).toBeUndefined();
        });
        it("should return empty object for non-openrouter providers", async () => {
            const result = await getModelEndpoints({
                router: providerIdentifiers.vercelAiGateway,
                modelId: "claude-sonnet-4",
                endpoint: "default",
            }, handler);
            expect(result).toEqual({});
        });
        it("should return empty object when modelId or endpoint is missing", async () => {
            const result1 = await getModelEndpoints({
                router: providerIdentifiers.openrouter,
                modelId: undefined,
                endpoint: "anthropic",
            }, handler);
            const result2 = await getModelEndpoints({
                router: providerIdentifiers.openrouter,
                modelId: "anthropic/claude-sonnet-4",
                endpoint: undefined,
            }, handler);
            expect(result1).toEqual({});
            expect(result2).toEqual({});
        });
    });
});
//# sourceMappingURL=modelEndpointCache.spec.js.map