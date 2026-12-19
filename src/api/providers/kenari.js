import { kenariDefaultModelId, kenariDefaultModelInfo, KENARI_DEFAULT_TEMPERATURE, KENARI_BASE_URL, providerIdentifiers, } from "@roo-code/types";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { RouterProvider } from "./router-provider";
import { getKenariModels } from "./fetchers/kenari";
import { extractReasoningFromDelta } from "./utils/extract-reasoning";
import { extractCacheReadTokens } from "./utils/usage-tokens";
/**
 * API handler for Kenari, an Indonesian OpenAI-compatible AI gateway billed
 * in Rupiah (IDR).
 *
 * Routes requests through the OpenAI-compatible gateway at
 * `https://kenari.id/v1`, delegating model resolution and streaming logic to
 * the shared {@link RouterProvider} base class.
 *
 * One kn- API key covers Claude, GPT, DeepSeek, GLM, Kimi and more, exposed
 * as a first-class provider with a dynamic model list (fetched from
 * `/v1/models`) so users can switch models on the fly.
 *
 * Supports text generation, reasoning content (GLM/DeepSeek), tool calls,
 * and non-streaming prompt completion.
 */
export class KenariHandler extends RouterProvider {
    /** Creates a new handler bound to the user's kn- API key and selected model. */
    constructor(options) {
        super({
            options,
            name: providerIdentifiers.kenari,
            baseURL: KENARI_BASE_URL,
            apiKey: options.kenariApiKey,
            modelId: options.kenariModelId,
            defaultModelId: kenariDefaultModelId,
            defaultModelInfo: kenariDefaultModelInfo,
        });
    }
    getModelCacheScope() {
        return { urlScoped: false, keyScoped: false, authScoped: false };
    }
    async fetchModels(options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getKenariModels(options.apiKey, ...fetchOpts);
    }
    /**
     * Streams a chat completion response, yielding typed chunks for text,
     * reasoning, partial tool calls, and token usage.
     */
    async *createMessage(systemPrompt, messages, metadata) {
        const { id: modelId, info } = await this.fetchModel();
        const openAiMessages = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ];
        const body = {
            model: modelId,
            messages: openAiMessages,
            temperature: this.supportsTemperature(modelId)
                ? (this.options.modelTemperature ?? KENARI_DEFAULT_TEMPERATURE)
                : undefined,
            max_completion_tokens: info.maxTokens,
            stream: true,
            stream_options: { include_usage: true },
            tools: this.convertToolsForOpenAI(metadata?.tools),
            tool_choice: metadata?.tool_choice,
            parallel_tool_calls: metadata?.parallelToolCalls ?? true,
        };
        const completion = await this.client.chat.completions.create(body);
        for await (const chunk of completion) {
            const delta = chunk.choices[0]?.delta;
            // Several Kenari models (GLM, DeepSeek) stream reasoning via reasoning_content,
            // with an OpenRouter-style `reasoning` fallback; the shared helper handles both.
            const reasoningText = extractReasoningFromDelta(delta);
            if (reasoningText) {
                yield { type: "reasoning", text: reasoningText };
            }
            if (delta?.content) {
                yield { type: "text", text: delta.content };
            }
            // Emit raw tool call chunks - NativeToolCallParser handles state management.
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
                yield {
                    type: "usage",
                    inputTokens: chunk.usage.prompt_tokens || 0,
                    outputTokens: chunk.usage.completion_tokens || 0,
                    cacheReadTokens: extractCacheReadTokens(chunk.usage),
                };
            }
        }
    }
    /**
     * Performs a non-streaming chat completion and returns the full response text.
     *
     * @param prompt - The user prompt to send as a single user message.
     * @returns The model's reply text, or an empty string if no content is returned.
     * @throws Error with a Kenari-specific prefix if the request fails.
     */
    async completePrompt(prompt, _options) {
        const { id: modelId, info } = await this.fetchModel();
        try {
            const requestOptions = {
                model: modelId,
                messages: [{ role: "user", content: prompt }],
                stream: false,
            };
            if (this.supportsTemperature(modelId)) {
                requestOptions.temperature = this.options.modelTemperature ?? KENARI_DEFAULT_TEMPERATURE;
            }
            requestOptions.max_completion_tokens = info.maxTokens;
            const response = await this.client.chat.completions.create(requestOptions);
            return response.choices[0]?.message.content || "";
        }
        catch (error) {
            if (error instanceof Error) {
                throw new Error(`Kenari completion error: ${error.message}`);
            }
            throw error;
        }
    }
}
//# sourceMappingURL=kenari.js.map