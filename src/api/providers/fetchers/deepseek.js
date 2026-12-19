import { deepSeekModels, DEEP_SEEK_DEFAULT_TEMPERATURE, providerIdentifiers } from "@roo-code/types";
import { DEFAULT_HEADERS } from "../constants";
import { throwIfAborted } from "../utils/abort-signal";
import { enrichModelInfoFromModelsDev, fetchModelsDevCatalog, resolveModelsDevMatch } from "./modelsDev";
/**
 * Fetches available models from the DeepSeek API and merges them with known specs.
 *
 * The DeepSeek /models endpoint only returns basic model IDs without pricing
 * or context window info, so we merge the API response with the static
 * `deepSeekModels` map for known models. Unknown models get sensible defaults.
 */
export async function getDeepSeekModels(baseUrl, apiKey, opts) {
    const normalizedBase = (baseUrl || "https://api.deepseek.com").replace(/\/?v1\/?$/, "");
    const url = `${normalizedBase}/models`;
    const allowModelListFallback = process.env.E2E_MOCK_MODEL_LIST_FALLBACK === "true";
    const headers = {
        "Content-Type": "application/json",
        ...DEFAULT_HEADERS,
    };
    if (apiKey) {
        headers["Authorization"] = `Bearer ${apiKey}`;
    }
    const [response, catalog] = await Promise.all([
        fetch(url, {
            headers,
            signal: opts?.signal,
        }),
        fetchModelsDevCatalog(opts?.signal),
    ]);
    if (!response.ok) {
        // An aborted request must reject instead of taking the static-models
        // fallback below: that would present a cancelled fetch to callers as a
        // usable catalog.
        throwIfAborted(opts?.signal);
        let errorBody = "";
        try {
            errorBody = await response.text();
        }
        catch {
            errorBody = "(unable to read response body)";
        }
        console.error(`[getDeepSeekModels] HTTP error:`, {
            status: response.status,
            statusText: response.statusText,
            url,
            body: errorBody,
        });
        // In mocked e2e environments, /models may be intentionally unimplemented.
        // Allow an explicit test-only fallback to static DeepSeek model metadata.
        if (allowModelListFallback && response.status === 404) {
            const models = Object.create(null);
            for (const [modelId, modelInfo] of Object.entries(deepSeekModels)) {
                models[modelId] = { ...modelInfo };
            }
            return models;
        }
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    const data = await response.json();
    if (!data?.data || !Array.isArray(data.data)) {
        console.error("[getDeepSeekModels] Unexpected response format:", data);
        throw new Error("Failed to fetch DeepSeek models: Unexpected response format.");
    }
    // Use null-prototype object to prevent prototype pollution
    const models = Object.create(null);
    for (const model of data.data) {
        const modelId = typeof model.id === "string" && model.id ? model.id : null;
        if (!modelId)
            continue;
        const knownSpecs = deepSeekModels[modelId];
        if (knownSpecs) {
            models[modelId] = { ...knownSpecs };
        }
        else {
            const match = resolveModelsDevMatch(catalog, providerIdentifiers.deepseek, modelId);
            const enriched = enrichModelInfoFromModelsDev(modelId, {
                maxTokens: 8192,
                contextWindow: 128_000,
                supportsImages: false,
                supportsPromptCache: true,
                defaultTemperature: DEEP_SEEK_DEFAULT_TEMPERATURE,
                description: `DeepSeek model: ${modelId}`,
            }, match, {
                hasExplicitImages: false,
                fillMaxTokens: true,
                allowPricing: true,
                allowCanonicalPromptCache: true,
            });
            models[modelId] = {
                ...enriched,
                inputPrice: enriched.inputPrice ?? 0.28,
                outputPrice: enriched.outputPrice ?? 0.42,
                cacheWritesPrice: enriched.cacheWritesPrice ?? 0.28,
                cacheReadsPrice: enriched.cacheReadsPrice ?? 0.028,
            };
        }
    }
    return models;
}
//# sourceMappingURL=deepseek.js.map