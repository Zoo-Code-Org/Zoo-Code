import { z } from "zod";
import { KIMI_CODE_BASE_URL, kimiCodeDefaultModelInfo, kimiCodeModelDefaults, kimiCodeReasoningEfforts, providerIdentifiers, } from "@roo-code/types";
import { enrichModelInfoFromModelsDev, fetchModelsDevCatalog, resolveModelsDevMatch, } from "./modelsDev";
export const kimiCodeModelSchema = z.object({
    id: z.string().min(1),
    context_length: z.number().positive().optional(),
    max_tokens: z.number().int().positive().optional(),
    supports_reasoning: z.boolean().optional(),
    supports_image_in: z.boolean().optional(),
    display_name: z.string().optional(),
});
const kimiCodeModelsResponseSchema = z.object({ data: z.array(kimiCodeModelSchema) });
const KIMI_CODE_MODELS_TIMEOUT_MS = 10_000;
export function mapKimiCodeModel(model, modelsDevMatch) {
    const supportsReasoning = model.supports_reasoning ?? false;
    const defaults = kimiCodeModelDefaults[model.id] ?? {};
    const baseInfo = {
        ...kimiCodeDefaultModelInfo,
        contextWindow: model.context_length ?? kimiCodeDefaultModelInfo.contextWindow,
        maxTokens: model.max_tokens ?? defaults.maxTokens ?? kimiCodeDefaultModelInfo.maxTokens,
        supportsReasoningEffort: supportsReasoning ? [...kimiCodeReasoningEfforts] : false,
        requiredReasoningEffort: supportsReasoning,
        reasoningEffort: supportsReasoning ? "max" : undefined,
        supportsImages: model.supports_image_in ?? false,
        displayName: model.display_name,
    };
    return enrichModelInfoFromModelsDev(model.id, baseInfo, modelsDevMatch, {
        hasExplicitImages: model.supports_image_in !== undefined,
        fillMaxTokens: model.max_tokens === undefined && defaults.maxTokens === undefined,
        allowPricing: true,
        allowCanonicalPromptCache: true,
        fillReasoning: model.supports_reasoning === undefined,
    });
}
export async function getKimiCodeModels(apiKey) {
    if (!apiKey)
        throw new Error("Kimi Code authentication is required to fetch models");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Kimi Code models request timed out")), KIMI_CODE_MODELS_TIMEOUT_MS);
    try {
        const [response, catalog] = await Promise.all([
            fetch(`${KIMI_CODE_BASE_URL}/models`, {
                headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
                signal: controller.signal,
            }),
            fetchModelsDevCatalog(controller.signal),
        ]);
        if (!response.ok) {
            const error = new Error(`Kimi Code models request failed: ${response.status} ${response.statusText}`);
            error.status = response.status;
            throw error;
        }
        const parsed = kimiCodeModelsResponseSchema.parse(await response.json());
        return Object.fromEntries(parsed.data.map((model) => [
            model.id,
            mapKimiCodeModel(model, resolveModelsDevMatch(catalog, providerIdentifiers.kimiCode, model.id)),
        ]));
    }
    finally {
        clearTimeout(timeout);
    }
}
//# sourceMappingURL=kimi-code.js.map