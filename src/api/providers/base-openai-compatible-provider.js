import OpenAI from "openai";
import { openAiModelInfoSaneDefaults } from "@roo-code/types";
import { getModelMaxOutputTokens } from "../../shared/api";
import { TagMatcher } from "../../utils/tag-matcher";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { DEFAULT_HEADERS } from "./constants";
import { BaseProvider } from "./base-provider";
import { handleOpenAIError } from "./utils/error-handler";
import { calculateApiCostOpenAI } from "../../shared/cost";
import { extractReasoningFromDelta } from "./utils/extract-reasoning";
import { extractCacheReadTokens } from "./utils/usage-tokens";
import { hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal";
import { unwrapWithRateLimitHeaders } from "./utils/rate-limit-tracker";
export class BaseOpenAiCompatibleProvider extends BaseProvider {
    providerName;
    baseURL;
    defaultTemperature;
    defaultProviderModelId;
    providerModels;
    options;
    client;
    constructor({ providerName, baseURL, defaultProviderModelId, providerModels, defaultTemperature, ...options }) {
        super();
        this.providerName = providerName;
        this.baseURL = baseURL;
        this.defaultProviderModelId = defaultProviderModelId;
        this.providerModels = providerModels;
        this.defaultTemperature = defaultTemperature ?? 0;
        this.options = options;
        if (!this.options.apiKey) {
            throw new Error("API key is required");
        }
        this.client = new OpenAI({
            baseURL,
            apiKey: this.options.apiKey,
            defaultHeaders: DEFAULT_HEADERS,
            timeout: this.timeoutMs,
        });
    }
    createStream(systemPrompt, messages, metadata, requestOptions) {
        const { id: model, info } = this.getModel();
        // Centralized cap: clamp to 20% of the context window (unless provider-specific exceptions apply)
        const max_tokens = getModelMaxOutputTokens({
            modelId: model,
            model: info,
            settings: this.options,
            format: "openai",
        }) ?? undefined;
        const temperature = this.options.modelTemperature ?? info.defaultTemperature ?? this.defaultTemperature;
        const params = {
            model,
            max_tokens,
            temperature,
            messages: [{ role: "system", content: systemPrompt }, ...convertToOpenAiMessages(messages)],
            stream: true,
            stream_options: { include_usage: true },
            tools: this.convertToolsForOpenAI(metadata?.tools),
            tool_choice: metadata?.tool_choice,
            parallel_tool_calls: metadata?.parallelToolCalls ?? true,
        };
        // Add thinking parameter if reasoning is enabled and model supports it
        if (this.options.enableReasoningEffort && info.supportsReasoningBinary) {
            ;
            params.thinking = { type: "enabled" };
        }
        try {
            const effectiveOptions = hasUsableTimeout(metadata?.timeoutMs) || metadata?.abortSignal
                ? {
                    ...requestOptions,
                    ...(hasUsableTimeout(metadata?.timeoutMs)
                        ? { timeout: toSdkTimeoutMs(metadata.timeoutMs) }
                        : {}),
                    ...(metadata?.abortSignal ? { signal: metadata.abortSignal } : {}),
                }
                : requestOptions;
            return unwrapWithRateLimitHeaders(this.providerName, this.client.chat.completions.create(params, effectiveOptions));
        }
        catch (error) {
            throw handleOpenAIError(error, this.providerName);
        }
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const stream = await this.createStream(systemPrompt, messages, metadata);
        const matcher = new TagMatcher(["think", "thought"], (chunk) => ({
            type: chunk.matched ? "reasoning" : "text",
            text: chunk.data,
        }));
        let lastUsage;
        const activeToolCallIds = new Set();
        for await (const chunk of stream) {
            // Check for provider-specific error responses (e.g., MiniMax base_resp)
            const chunkAny = chunk;
            if (chunkAny.base_resp?.status_code && chunkAny.base_resp.status_code !== 0) {
                throw new Error(`${this.providerName} API Error (${chunkAny.base_resp.status_code}): ${chunkAny.base_resp.status_msg || "Unknown error"}`);
            }
            const delta = chunk.choices?.[0]?.delta;
            const finishReason = chunk.choices?.[0]?.finish_reason;
            const reasoningText = extractReasoningFromDelta(delta);
            if (reasoningText) {
                yield { type: "reasoning", text: reasoningText };
            }
            if (delta?.content) {
                for (const processedChunk of matcher.update(delta.content)) {
                    yield processedChunk;
                }
            }
            // Emit raw tool call chunks - NativeToolCallParser handles state management
            if (delta?.tool_calls) {
                for (const toolCall of delta.tool_calls) {
                    if (toolCall.id) {
                        activeToolCallIds.add(toolCall.id);
                    }
                    yield {
                        type: "tool_call_partial",
                        index: toolCall.index,
                        id: toolCall.id,
                        name: toolCall.function?.name,
                        arguments: toolCall.function?.arguments,
                    };
                }
            }
            // Emit tool_call_end events when finish_reason is "tool_calls"
            // This ensures tool calls are finalized even if the stream doesn't properly close
            if (finishReason === "tool_calls" && activeToolCallIds.size > 0) {
                for (const id of activeToolCallIds) {
                    yield { type: "tool_call_end", id };
                }
                activeToolCallIds.clear();
            }
            if (chunk.usage) {
                lastUsage = chunk.usage;
            }
        }
        if (lastUsage) {
            yield this.processUsageMetrics(lastUsage, this.getModel().info);
        }
        // Process any remaining content
        for (const processedChunk of matcher.final()) {
            yield processedChunk;
        }
    }
    processUsageMetrics(usage, modelInfo) {
        const inputTokens = usage?.prompt_tokens || 0;
        const outputTokens = usage?.completion_tokens || 0;
        const cacheWriteTokens = usage?.prompt_tokens_details?.cache_write_tokens || 0;
        const cacheReadTokens = extractCacheReadTokens(usage) ?? 0;
        const { totalCost } = modelInfo
            ? calculateApiCostOpenAI(modelInfo, inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens)
            : { totalCost: 0 };
        return {
            type: "usage",
            inputTokens,
            outputTokens,
            cacheWriteTokens: cacheWriteTokens || undefined,
            cacheReadTokens: cacheReadTokens || undefined,
            totalCost,
        };
    }
    async completePrompt(prompt, _options) {
        const { id: modelId, info: modelInfo } = this.getModel();
        const params = {
            model: modelId,
            messages: [{ role: "user", content: prompt }],
        };
        // Add thinking parameter if reasoning is enabled and model supports it
        if (this.options.enableReasoningEffort && modelInfo.supportsReasoningBinary) {
            ;
            params.thinking = { type: "enabled" };
        }
        try {
            const response = await this.client.chat.completions.create(params);
            // Check for provider-specific error responses (e.g., MiniMax base_resp)
            const responseAny = response;
            if (responseAny.base_resp?.status_code && responseAny.base_resp.status_code !== 0) {
                throw new Error(`${this.providerName} API Error (${responseAny.base_resp.status_code}): ${responseAny.base_resp.status_msg || "Unknown error"}`);
            }
            return response.choices?.[0]?.message.content || "";
        }
        catch (error) {
            throw handleOpenAIError(error, this.providerName);
        }
    }
    getModel() {
        const requestedId = this.options.apiModelId;
        // A known model: use its predefined metadata.
        if (requestedId && requestedId in this.providerModels) {
            const id = requestedId;
            return { id, info: this.providerModels[id] };
        }
        // A user-supplied custom model that isn't in our static list (e.g. a newly
        // released Fireworks model). Honor the exact id the user configured instead
        // of silently falling back to the provider default, which would send the
        // wrong model to the API and can surface as a confusing "model not found"
        // error. Provide sane default metadata so the rest of the pipeline works.
        if (requestedId) {
            return {
                id: requestedId,
                info: { ...openAiModelInfoSaneDefaults },
            };
        }
        // No model configured: use the provider default.
        return { id: this.defaultProviderModelId, info: this.providerModels[this.defaultProviderModelId] };
    }
}
//# sourceMappingURL=base-openai-compatible-provider.js.map