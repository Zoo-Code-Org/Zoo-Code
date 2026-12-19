import { moonshotModels, providerIdentifiers } from "@roo-code/types";
import { DEFAULT_HEADERS } from "../constants";
import { enrichModelInfoFromModelsDev, fetchModelsDevCatalog, resolveModelsDevMatch } from "./modelsDev";
/**
 * Fetches available models from the Moonshot API and merges them with known specs.
 *
 * The Moonshot /models endpoint only returns basic model IDs without pricing
 * or context window info, so we merge the API response with the static
 * `moonshotModels` map for known models. Unknown models get sensible defaults.
 */
export async function getMoonshotModels(baseUrl, apiKey, opts) {
    // Moonshot API uses OpenAI-compatible /v1/models endpoint.
    // The base URL from settings already includes /v1 (e.g. https://api.moonshot.ai/v1),
    // so we keep it as-is and append /models directly.
    const base = (baseUrl || "https://api.moonshot.ai/v1").replace(/\/+$/, "");
    const url = `${base}/models`;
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
        let errorBody = "";
        try {
            errorBody = await response.text();
        }
        catch {
            errorBody = "(unable to read response body)";
        }
        console.error(`[getMoonshotModels] HTTP error:`, {
            status: response.status,
            statusText: response.statusText,
            url,
            body: errorBody,
        });
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    const data = await response.json();
    if (!data?.data || !Array.isArray(data.data)) {
        console.error("[getMoonshotModels] Unexpected response format:", data);
        throw new Error("Failed to fetch Moonshot models: Unexpected response format.");
    }
    // Use null-prototype object to prevent prototype pollution
    const models = Object.create(null);
    for (const model of data.data) {
        const modelId = typeof model.id === "string" && model.id ? model.id : null;
        if (!modelId)
            continue;
        const knownSpecs = moonshotModels[modelId];
        if (knownSpecs) {
            models[modelId] = { ...knownSpecs };
        }
        else {
            const match = resolveModelsDevMatch(catalog, providerIdentifiers.moonshot, modelId);
            models[modelId] = enrichModelInfoFromModelsDev(modelId, {
                maxTokens: 16_000,
                contextWindow: 262_144,
                supportsImages: false,
                supportsPromptCache: true,
                description: `Moonshot model: ${modelId}`,
            }, match, {
                hasExplicitImages: false,
                fillMaxTokens: true,
                allowPricing: true,
                allowCanonicalPromptCache: true,
            });
        }
    }
    return models;
}
//# sourceMappingURL=moonshot.js.map