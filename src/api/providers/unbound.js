import OpenAI from "openai";
import { providerIdentifiers, unboundDefaultModelId, unboundDefaultModelInfo, } from "@roo-code/types";
import { calculateApiCostOpenAI } from "../../shared/cost";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { getModelParams } from "../transform/model-params";
import { DEFAULT_HEADERS, NOT_PROVIDED } from "./constants";
import { getModels } from "./fetchers/modelCache";
import { getUnboundModels } from "./fetchers/unbound";
import { BaseProvider } from "./base-provider";
import { handleOpenAIError } from "./utils/error-handler";
import { applyRouterToolPreferences } from "./utils/router-tool-preferences";
import { extractReasoningFromDelta } from "./utils/extract-reasoning";
import { extractCacheReadTokens } from "./utils/usage-tokens";
export class UnboundHandler extends BaseProvider {
    options;
    models = {};
    client;
    providerName = "Unbound";
    constructor(options) {
        super();
        this.options = options;
        const apiKey = this.options.unboundApiKey ?? NOT_PROVIDED;
        this.client = new OpenAI({
            baseURL: "https://api.getunbound.ai/v1",
            apiKey: apiKey,
            defaultHeaders: {
                ...DEFAULT_HEADERS,
                "X-Unbound-Metadata": JSON.stringify({ labels: [{ key: "app", value: "zoo-code" }] }),
            },
            timeout: this.timeoutMs,
        });
    }
    getModelCacheScope() {
        return { urlScoped: false, keyScoped: false, authScoped: false };
    }
    async fetchModels(options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getUnboundModels(options.apiKey, ...fetchOpts);
    }
    async fetchModel() {
        this.models = await getModels({
            provider: providerIdentifiers.unbound,
            apiKey: this.options.unboundApiKey,
        }, this);
        return this.getModel();
    }
    async ensureModelFetched(signal) {
        await this.ensureCatalogLoaded(async () => {
            await this.fetchModel();
            // fetchModel() returns model info, not the catalog, so report emptiness
            // from the catalog it assigned: an empty response must stay retryable.
            return Object.keys(this.models).length > 0;
        }, signal);
    }
    getModel() {
        const id = this.options.unboundModelId ?? unboundDefaultModelId;
        const cachedInfo = this.models[id] ?? unboundDefaultModelInfo;
        let info = cachedInfo;
        // Apply tool preferences for models accessed through routers (OpenAI, Gemini)
        info = applyRouterToolPreferences(id, info);
        const params = getModelParams({
            format: "openai",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: 0,
        });
        return { id, info, ...params };
    }
    processUsageMetrics(usage, modelInfo) {
        const unboundUsage = usage;
        const inputTokens = unboundUsage?.prompt_tokens || 0;
        const outputTokens = unboundUsage?.completion_tokens || 0;
        const cacheWriteTokens = unboundUsage?.cache_creation_input_tokens || 0;
        const cacheReadTokens = extractCacheReadTokens(unboundUsage) ?? 0;
        const { totalCost } = modelInfo
            ? calculateApiCostOpenAI(modelInfo, inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens)
            : { totalCost: 0 };
        return {
            type: "usage",
            inputTokens: inputTokens,
            outputTokens: outputTokens,
            cacheWriteTokens: cacheWriteTokens,
            cacheReadTokens: cacheReadTokens,
            totalCost: totalCost,
        };
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const { id: model, info, maxTokens: max_tokens, temperature, reasoningEffort: reasoning_effort, reasoning: thinking, } = await this.fetchModel();
        const openAiMessages = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ];
        const effectiveEffort = info.supportsReasoningEffort &&
            this.options.reasoningEffort === undefined &&
            this.options.enableReasoningEffort !== false &&
            metadata?.reasoningEffort
            ? metadata.reasoningEffort
            : reasoning_effort;
        // Map extended efforts to OpenAI Chat Completions-accepted values (omit unsupported)
        const allowedEffort = ["low", "medium", "high"].includes(effectiveEffort)
            ? effectiveEffort
            : undefined;
        const completionParams = {
            messages: openAiMessages,
            model,
            max_tokens,
            temperature,
            ...(allowedEffort && { reasoning_effort: allowedEffort }),
            ...(thinking && { thinking }),
            stream: true,
            stream_options: { include_usage: true },
            unbound_metadata: { originApp: "zoo-code", taskId: metadata?.taskId, mode: metadata?.mode },
            tools: this.convertToolsForOpenAI(metadata?.tools),
            tool_choice: metadata?.tool_choice,
        };
        let stream;
        try {
            stream = await this.client.chat.completions.create(completionParams);
        }
        catch (error) {
            throw handleOpenAIError(error, this.providerName);
        }
        let lastUsage = undefined;
        for await (const chunk of stream) {
            const delta = chunk.choices[0]?.delta;
            const reasoningText = extractReasoningFromDelta(delta);
            if (reasoningText) {
                yield { type: "reasoning", text: reasoningText };
            }
            if (delta?.content) {
                yield { type: "text", text: delta.content };
            }
            // Handle native tool calls
            if (delta && "tool_calls" in delta && Array.isArray(delta.tool_calls)) {
                for (const toolCall of delta.tool_calls) {
                    yield {
                        type: "tool_call_partial",
                        index: toolCall.index,
                        id: toolCall.id,
                        name: toolCall.function?.name,
                        arguments: toolCall.function?.arguments,
                    };
                }
            }
            if (chunk.usage) {
                lastUsage = chunk.usage;
            }
        }
        if (lastUsage) {
            yield this.processUsageMetrics(lastUsage, info);
        }
    }
    async completePrompt(prompt, _options) {
        const { id: model, maxTokens: max_tokens, temperature } = await this.fetchModel();
        const openAiMessages = [{ role: "system", content: prompt }];
        const completionParams = {
            model,
            max_tokens,
            messages: openAiMessages,
            temperature: temperature,
        };
        let response;
        try {
            response = await this.client.chat.completions.create(completionParams);
        }
        catch (error) {
            throw handleOpenAIError(error, this.providerName);
        }
        return response.choices[0]?.message.content || "";
    }
}
//# sourceMappingURL=unbound.js.map