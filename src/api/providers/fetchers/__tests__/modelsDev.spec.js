import nock from "nock";
import { providerIdentifiers } from "@roo-code/types";
import { clearModelsDevCache, enrichModelInfoFromModelsDev, fetchModelsDevCatalog, resolveModelsDevMatch, } from "../modelsDev";
describe("modelsDev catalog resolver", () => {
    beforeEach(() => {
        nock.cleanAll();
        clearModelsDevCache();
    });
    afterEach(() => {
        nock.cleanAll();
    });
    it("caches the fetched catalog and deduplicates concurrent requests", async () => {
        const scope = nock("https://models.dev")
            .get("/api.json")
            .once()
            .reply(200, {
            deepseek: {
                models: {
                    "deepseek-v4-flash": {
                        modalities: { input: ["text", "image"] },
                        reasoning: true,
                        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
                        limit: { context: 1_000_000, output: 384_000 },
                        cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
                    },
                },
            },
        });
        const [c1, c2] = await Promise.all([fetchModelsDevCatalog(), fetchModelsDevCatalog()]);
        expect(c1).toBeDefined();
        expect(c1).toBe(c2);
        expect(scope.isDone()).toBe(true);
    });
    it("resolves mapped providers first and falls back to canonical cross-provider matches", async () => {
        nock("https://models.dev")
            .get("/api.json")
            .reply(200, {
            moonshotai: {
                models: {
                    "kimi-k3": {
                        modalities: { input: ["text", "image"] },
                        limit: { context: 256_000, output: 64_000 },
                        cost: { input: 0.5, output: 2.0, cache_read: 0.05 },
                    },
                },
            },
            kilo: {
                models: {
                    "openai/gpt-6.3-astra": {
                        modalities: { input: ["text", "image", "pdf"] },
                        reasoning: true,
                        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
                        limit: { context: 1_050_000, output: 128_000 },
                        cost: { input: 8, output: 40, cache_read: 0.4 },
                    },
                },
            },
        });
        const catalog = await fetchModelsDevCatalog();
        const moonshotMatch = resolveModelsDevMatch(catalog, providerIdentifiers.moonshot, "kimi-k3");
        expect(moonshotMatch?.isProviderSpecific).toBe(true);
        expect(moonshotMatch?.providerKey).toBe("moonshotai");
        const canonicalMatch = resolveModelsDevMatch(catalog, providerIdentifiers.commandCode, "gpt-6.3-astra");
        expect(canonicalMatch?.isProviderSpecific).toBe(false);
        expect(canonicalMatch?.providerKey).toBe("kilo");
        const baseInfo = {
            maxTokens: 32_768,
            contextWindow: 1_000_000,
            supportsImages: false,
            supportsPromptCache: false,
        };
        const enrichedMoonshot = enrichModelInfoFromModelsDev("kimi-k3", baseInfo, moonshotMatch, {
            fillMaxTokens: true,
            allowPricing: true,
        });
        expect(enrichedMoonshot).toMatchObject({
            maxTokens: 64_000,
            supportsImages: true,
            supportsPromptCache: true,
            inputPrice: 0.5,
            outputPrice: 2.0,
            cacheReadsPrice: 0.05,
        });
        const enrichedAstra = enrichModelInfoFromModelsDev("gpt-6.3-astra", baseInfo, canonicalMatch, {
            fillMaxTokens: true,
            allowPricing: true,
            allowCanonicalPromptCache: true,
        });
        expect(enrichedAstra).toMatchObject({
            maxTokens: 128_000,
            supportsImages: true,
            supportsPromptCache: true,
            supportsReasoningEffort: ["disable", "low", "medium", "high", "xhigh", "max"],
        });
        expect(enrichedAstra.inputPrice).toBeUndefined();
    });
});
//# sourceMappingURL=modelsDev.spec.js.map