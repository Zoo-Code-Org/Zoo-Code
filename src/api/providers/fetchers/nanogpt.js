import axios from "axios";
import { z } from "zod";
import { NANOGPT_BASE_URL, nanoGptDefaultModelInfo, providerIdentifiers, } from "@roo-code/types";
import { throwIfAborted } from "../utils/abort-signal";
import { enrichModelInfoFromModelsDev, fetchModelsDevCatalog, resolveModelsDevMatch, } from "./modelsDev";
const nanoGptReasoningEfforts = ["low", "medium", "high"];
const nanoGptReasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const nanoGptAstraModelIds = new Set(["openai/gpt-6-astra", "openai/gpt-6-astra-pro"]);
const nanoGptPricingSchema = z.object({
    prompt: z.number().nonnegative().optional(),
    completion: z.number().nonnegative().optional(),
    cacheReadInputPer1kTokens: z.number().nonnegative().optional(),
    cacheWriteInputPer1kTokens: z.number().nonnegative().optional(),
});
const nanoGptModelSchema = z.object({
    id: z.string().min(1),
    name: z.string().optional(),
    description: z.string().optional(),
    context_length: z.number().positive().nullish(),
    max_output_tokens: z.number().positive().nullish(),
    reasoning_efforts: z.array(nanoGptReasoningEffortSchema).optional(),
    capabilities: z
        .object({
        vision: z.boolean().optional(),
        tool_calling: z.boolean().optional(),
        reasoning: z.boolean().optional(),
    })
        .optional(),
    pricing: nanoGptPricingSchema.optional(),
});
function getSafeErrorMessage(error, apiKey) {
    const message = error instanceof Error ? error.message : String(error);
    return apiKey ? message.replaceAll(apiKey, "[REDACTED]") : message;
}
const nanoGptModelsResponseSchema = z.object({
    data: z.array(z.unknown()),
});
export const parseNanoGptModel = (model, modelsDevMatch) => {
    const baseInfo = {
        contextWindow: model.context_length ?? nanoGptDefaultModelInfo.contextWindow,
        maxTokens: model.max_output_tokens ?? nanoGptDefaultModelInfo.maxTokens,
        supportsPromptCache: false,
        ...(model.capabilities?.vision !== undefined ? { supportsImages: model.capabilities.vision } : {}),
        ...(model.capabilities?.reasoning !== undefined
            ? {
                supportsReasoningEffort: model.capabilities.reasoning
                    ? (model.reasoning_efforts ?? [...nanoGptReasoningEfforts])
                    : false,
            }
            : {}),
        ...(model.name !== undefined ? { displayName: model.name } : {}),
        ...(model.description !== undefined ? { description: model.description } : {}),
        ...(model.pricing?.prompt !== undefined ? { inputPrice: model.pricing.prompt } : {}),
        ...(model.pricing?.completion !== undefined ? { outputPrice: model.pricing.completion } : {}),
        ...(model.pricing?.cacheReadInputPer1kTokens !== undefined
            ? { cacheReadsPrice: model.pricing.cacheReadInputPer1kTokens * 1_000 }
            : {}),
        ...(model.pricing?.cacheWriteInputPer1kTokens !== undefined
            ? { cacheWritesPrice: model.pricing.cacheWriteInputPer1kTokens * 1_000 }
            : {}),
        ...(nanoGptAstraModelIds.has(model.id)
            ? {
                supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
                requiredReasoningEffort: true,
                reasoningEffort: "medium",
                supportsTemperature: false,
            }
            : {}),
    };
    return enrichModelInfoFromModelsDev(model.id, baseInfo, modelsDevMatch, {
        hasExplicitImages: model.capabilities?.vision !== undefined,
        fillMaxTokens: model.max_output_tokens == null,
        allowPricing: true,
        allowCanonicalPromptCache: true,
        fillReasoning: model.capabilities?.reasoning === undefined && !nanoGptAstraModelIds.has(model.id),
    });
};
/** Fetches NanoGPT's public detailed catalog, optionally scoped by a Bearer key. */
export async function getNanoGptModels(apiKey, opts) {
    try {
        const [response, catalog] = await Promise.all([
            axios.get(`${NANOGPT_BASE_URL}/models?detailed=true`, {
                headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
                signal: opts?.signal,
            }),
            fetchModelsDevCatalog(opts?.signal),
        ]);
        const responseResult = nanoGptModelsResponseSchema.safeParse(response.data);
        if (!responseResult.success) {
            console.warn("NanoGPT models response did not match the expected top-level schema");
            return {};
        }
        const models = {};
        for (const rawModel of responseResult.data.data) {
            const modelResult = nanoGptModelSchema.safeParse(rawModel);
            if (!modelResult.success) {
                console.warn("Skipping invalid NanoGPT model entry");
                continue;
            }
            // NanoGPT can route to non-agentic models. An explicit false is authoritative;
            // an omitted capability remains unknown and therefore eligible.
            if (modelResult.data.capabilities?.tool_calling === false) {
                continue;
            }
            const match = resolveModelsDevMatch(catalog, providerIdentifiers.nanogpt, modelResult.data.id);
            models[modelResult.data.id] = parseNanoGptModel(modelResult.data, match);
        }
        return models;
    }
    catch (error) {
        // Surface cancellation as a rejection: logging and returning here would
        // present an aborted fetch to callers as a successful (empty) catalog.
        throwIfAborted(opts?.signal);
        console.error(`Error fetching NanoGPT models: ${getSafeErrorMessage(error, apiKey)}`);
        return {};
    }
}
//# sourceMappingURL=nanogpt.js.map