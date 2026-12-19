import axios from "axios";
import { isLiteLLMPreserveReasoningModel, isLiteLLMThoughtSignatureModel, providerIdentifiers, } from "@roo-code/types";
import { DEFAULT_HEADERS } from "../constants";
import { throwIfAborted } from "../utils/abort-signal";
import { enrichModelInfoFromModelsDev, fetchModelsDevCatalog, resolveModelsDevMatch } from "./modelsDev";
/**
 * Fetches available models from a LiteLLM server
 *
 * @param apiKey The API key for the LiteLLM server
 * @param baseUrl The base URL of the LiteLLM server
 * @param opts Optional per-request controls; `signal` cancels the in-flight request.
 * @returns A promise that resolves to a record of model IDs to model info
 * @throws Will throw an error if the request fails or the response is not as expected.
 */
export async function getLiteLLMModels(apiKey, baseUrl, opts) {
    try {
        const headers = {
            "Content-Type": "application/json",
            ...DEFAULT_HEADERS,
        };
        if (apiKey) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }
        // Use URL constructor to properly join base URL and path
        // This approach handles all edge cases including paths, query params, and fragments
        const urlObj = new URL(baseUrl);
        // Normalize the pathname by removing trailing slashes and multiple slashes
        urlObj.pathname = urlObj.pathname.replace(/\/+$/, "").replace(/\/+/g, "/") + "/v1/model/info";
        const url = urlObj.href;
        const [response, catalog] = await Promise.all([
            axios.get(url, { headers, signal: opts?.signal }),
            fetchModelsDevCatalog(opts?.signal),
        ]);
        const models = {};
        // Process the model info from the response
        if (response.data && response.data.data && Array.isArray(response.data.data)) {
            for (const model of response.data.data) {
                const modelName = model.model_name;
                const modelInfo = model.model_info;
                const litellmModelName = model?.litellm_params?.model;
                if (!modelName || !modelInfo || !litellmModelName)
                    continue;
                const isGpt6Astra = litellmModelName === "openai/responses/gpt-6-astra";
                // LiteLLM's /v1/model/info never reports reasoning capability flags, so infer
                // preserveReasoning from explicit model ids in either the alias or routed model name.
                const preservesReasoning = isLiteLLMPreserveReasoningModel(modelName) || isLiteLLMPreserveReasoningModel(litellmModelName);
                const requiresThoughtSignatures = isLiteLLMThoughtSignatureModel(litellmModelName);
                const baseModel = {
                    maxTokens: modelInfo.max_output_tokens || modelInfo.max_tokens || 8192,
                    contextWindow: modelInfo.max_input_tokens || 200000,
                    supportsImages: Boolean(modelInfo.supports_vision),
                    supportsPromptCache: Boolean(modelInfo.supports_prompt_caching),
                    inputPrice: modelInfo.input_cost_per_token ? modelInfo.input_cost_per_token * 1000000 : undefined,
                    outputPrice: modelInfo.output_cost_per_token
                        ? modelInfo.output_cost_per_token * 1000000
                        : undefined,
                    cacheWritesPrice: modelInfo.cache_creation_input_token_cost
                        ? modelInfo.cache_creation_input_token_cost * 1000000
                        : undefined,
                    cacheReadsPrice: modelInfo.cache_read_input_token_cost
                        ? modelInfo.cache_read_input_token_cost * 1000000
                        : undefined,
                    ...(isGpt6Astra && {
                        contextWindow: 1_050_000,
                        supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                        requiredReasoningEffort: true,
                        reasoningEffort: "medium",
                        supportsTemperature: false,
                        requiresResponsesApi: true,
                        longContextPricing: {
                            thresholdTokens: 272_000,
                            inputPriceMultiplier: 2,
                            outputPriceMultiplier: 1.5,
                            cacheWritesPriceMultiplier: 2,
                            cacheReadsPriceMultiplier: 2,
                        },
                    }),
                    ...(preservesReasoning && { preserveReasoning: true }),
                    ...(requiresThoughtSignatures && { requiresThoughtSignatures: true }),
                    description: `${modelName} via LiteLLM proxy`,
                };
                const match = resolveModelsDevMatch(catalog, providerIdentifiers.litellm, litellmModelName, [modelName]);
                models[modelName] = enrichModelInfoFromModelsDev(modelName, baseModel, match, {
                    hasExplicitImages: modelInfo.supports_vision !== undefined,
                    fillMaxTokens: !modelInfo.max_output_tokens && !modelInfo.max_tokens,
                    allowPricing: false,
                    allowCanonicalPromptCache: modelInfo.supports_prompt_caching === undefined,
                    fillReasoning: !isGpt6Astra,
                });
            }
        }
        else {
            // If response.data.data is not in the expected format, consider it an error.
            console.error("Error fetching LiteLLM models: Unexpected response format", response.data);
            throw new Error("Failed to fetch LiteLLM models: Unexpected response format.");
        }
        return models;
    }
    catch (error) {
        // Surface cancellation as a plain AbortError: wrapping it in the
        // "Failed to fetch" messages below would hide the abort from callers
        // that discriminate on the error name.
        throwIfAborted(opts?.signal);
        console.error("Error fetching LiteLLM models:", error.message ? error.message : error);
        if (axios.isAxiosError(error) && error.response) {
            throw new Error(`Failed to fetch LiteLLM models: ${error.response.status} ${error.response.statusText}. Check base URL and API key.`);
        }
        else if (axios.isAxiosError(error) && error.request) {
            throw new Error("Failed to fetch LiteLLM models: No response from server. Check LiteLLM server status and base URL.");
        }
        else {
            throw new Error(`Failed to fetch LiteLLM models: ${error.message || "An unknown error occurred."}`);
        }
    }
}
//# sourceMappingURL=litellm.js.map