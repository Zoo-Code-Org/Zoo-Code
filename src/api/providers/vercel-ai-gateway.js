import { vercelAiGatewayDefaultModelId, vercelAiGatewayDefaultModelInfo, VERCEL_AI_GATEWAY_DEFAULT_TEMPERATURE, VERCEL_AI_GATEWAY_PROMPT_CACHING_MODELS, providerIdentifiers, } from "@roo-code/types";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { addCacheBreakpoints } from "../transform/caching/vercel-ai-gateway";
import { resolveCacheTtl } from "../transform/caching/ttl";
import { RouterProvider } from "./router-provider";
import { getVercelAiGatewayModels } from "./fetchers/vercel-ai-gateway";
import { extractCacheReadTokens } from "./utils/usage-tokens";
function getReasoningEffort(options, info) {
    const configured = options.reasoningEffort;
    const reasoningDisabled = configured === "disable" || configured === "none" || options.enableReasoningEffort === false;
    const supported = info.supportsReasoningEffort;
    if (!reasoningDisabled && configured && configured !== "minimal") {
        if (supported === true || (Array.isArray(supported) && supported.includes(configured)))
            return configured;
    }
    const fallback = info.reasoningEffort;
    return info.requiredReasoningEffort && fallback && fallback !== "none" ? fallback : undefined;
}
export class VercelAiGatewayHandler extends RouterProvider {
    constructor(options) {
        super({
            options,
            name: providerIdentifiers.vercelAiGateway,
            baseURL: "https://ai-gateway.vercel.sh/v1",
            apiKey: options.vercelAiGatewayApiKey,
            modelId: options.vercelAiGatewayModelId,
            defaultModelId: vercelAiGatewayDefaultModelId,
            defaultModelInfo: vercelAiGatewayDefaultModelInfo,
        });
    }
    getModelCacheScope() {
        return { urlScoped: false, keyScoped: false, authScoped: false };
    }
    async fetchModels(_options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getVercelAiGatewayModels(undefined, ...fetchOpts);
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const { id: modelId, info } = await this.fetchModel();
        const openAiMessages = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ];
        if (VERCEL_AI_GATEWAY_PROMPT_CACHING_MODELS.has(modelId) && info.supportsPromptCache) {
            addCacheBreakpoints(systemPrompt, openAiMessages, resolveCacheTtl(this.options, info));
        }
        const supportsTemperature = info.supportsTemperature !== false && this.supportsTemperature(modelId);
        const reasoningEffort = getReasoningEffort(this.options, info);
        const body = {
            model: modelId,
            messages: openAiMessages,
            temperature: supportsTemperature
                ? (this.options.modelTemperature ?? VERCEL_AI_GATEWAY_DEFAULT_TEMPERATURE)
                : undefined,
            max_completion_tokens: info.maxTokens,
            stream: true,
            stream_options: { include_usage: true },
            tools: this.convertToolsForOpenAI(metadata?.tools),
            tool_choice: metadata?.tool_choice,
            parallel_tool_calls: metadata?.parallelToolCalls ?? true,
        };
        if (reasoningEffort) {
            ;
            body.reasoning_effort = reasoningEffort;
        }
        const completion = await this.client.chat.completions.create(body);
        for await (const chunk of completion) {
            // Vercel AI Gateway reports mid-stream failures as an in-band error chunk
            // rather than throwing, so surface it instead of returning an empty response.
            if ("error" in chunk && chunk.error) {
                const raw = chunk.error;
                const message = typeof raw.message === "string" && raw.message.length > 0
                    ? raw.message
                    : "Vercel AI Gateway stream error";
                throw new Error(message);
            }
            const delta = chunk.choices[0]?.delta;
            if (delta?.content) {
                yield {
                    type: "text",
                    text: delta.content,
                };
            }
            // Emit raw tool call chunks - NativeToolCallParser handles state management
            if (delta?.tool_calls) {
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
                const usage = chunk.usage;
                yield {
                    type: "usage",
                    inputTokens: usage.prompt_tokens || 0,
                    outputTokens: usage.completion_tokens || 0,
                    cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
                    cacheReadTokens: extractCacheReadTokens(usage),
                    totalCost: usage.cost ?? 0,
                };
            }
        }
    }
    async completePrompt(prompt, _options) {
        const { id: modelId, info } = await this.fetchModel();
        try {
            const reasoningEffort = getReasoningEffort(this.options, info);
            const requestOptions = {
                model: modelId,
                messages: [{ role: "user", content: prompt }],
                stream: false,
            };
            if (reasoningEffort) {
                ;
                requestOptions.reasoning_effort = reasoningEffort;
            }
            if (info.supportsTemperature !== false && this.supportsTemperature(modelId)) {
                requestOptions.temperature = this.options.modelTemperature ?? VERCEL_AI_GATEWAY_DEFAULT_TEMPERATURE;
            }
            requestOptions.max_completion_tokens = info.maxTokens;
            const response = await this.client.chat.completions.create(requestOptions);
            return response.choices[0]?.message.content || "";
        }
        catch (error) {
            if (error instanceof Error) {
                throw new Error(`Vercel AI Gateway completion error: ${error.message}`);
            }
            throw error;
        }
    }
}
//# sourceMappingURL=vercel-ai-gateway.js.map