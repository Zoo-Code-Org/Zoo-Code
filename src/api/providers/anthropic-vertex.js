import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import { GoogleAuth } from "google-auth-library";
import { vertexDefaultModelId, vertexModels, ANTHROPIC_DEFAULT_MAX_TOKENS, VERTEX_1M_CONTEXT_MODEL_IDS, } from "@roo-code/types";
import { addCacheBreakpoints } from "../transform/caching/vertex";
import { cacheControl, resolveCacheTtl } from "../transform/caching/ttl";
import { getModelParams } from "../transform/model-params";
import { filterNonAnthropicBlocks } from "../transform/anthropic-filter";
import { applyAdaptiveThinkingBudget } from "../transform/auto-reasoning";
import { getAnthropicProviderReasoning } from "../transform/reasoning";
import { convertOpenAIToolsToAnthropic, convertOpenAIToolChoiceToAnthropic, } from "../../core/prompts/tools/native-tools/converters";
import { BaseProvider } from "./base-provider";
import { bridgeExternalAbortSignal, hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal";
import { NOT_PROVIDED } from "./constants";
import { parseVertexJsonCredentials } from "./utils/vertex-credentials";
// https://docs.anthropic.com/en/api/claude-on-vertex-ai
export class AnthropicVertexHandler extends BaseProvider {
    options;
    client;
    constructor(options) {
        super();
        this.options = options;
        // https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/use-claude#regions
        const projectId = this.options.vertexProjectId ?? NOT_PROVIDED;
        const region = this.options.vertexRegion ?? "us-east5";
        const parsedVertexCredentials = parseVertexJsonCredentials(this.options.vertexJsonCredentials);
        if (parsedVertexCredentials) {
            this.client = new AnthropicVertex({
                projectId,
                region,
                googleAuth: new GoogleAuth({
                    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
                    credentials: parsedVertexCredentials,
                }),
                timeout: this.timeoutMs,
            });
        }
        else if (this.options.vertexKeyFile) {
            this.client = new AnthropicVertex({
                projectId,
                region,
                googleAuth: new GoogleAuth({
                    scopes: ["https://www.googleapis.com/auth/cloud-platform"],
                    keyFile: this.options.vertexKeyFile,
                }),
                timeout: this.timeoutMs,
            });
        }
        else {
            this.client = new AnthropicVertex({ projectId, region, timeout: this.timeoutMs });
        }
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const { id, info, temperature, maxTokens, reasoningBudget, reasoning: defaultThinking, betas } = this.getModel();
        const adaptiveBudget = applyAdaptiveThinkingBudget(this.options, info, metadata, maxTokens, reasoningBudget);
        const thinking = adaptiveBudget !== reasoningBudget
            ? getAnthropicProviderReasoning({
                modelId: id,
                model: info,
                reasoningBudget: adaptiveBudget,
                settings: this.options,
            })
            : defaultThinking;
        const { supportsPromptCache } = info;
        // One TTL for the whole request (ADR-0006 I4).
        const cacheTtl = resolveCacheTtl(this.options, info);
        // Filter out non-Anthropic blocks (reasoning, thoughtSignature, etc.) before sending to the API
        const sanitizedMessages = filterNonAnthropicBlocks(messages);
        const nativeToolParams = {
            tools: convertOpenAIToolsToAnthropic(metadata?.tools ?? []),
            tool_choice: convertOpenAIToolChoiceToAnthropic(metadata?.tool_choice, metadata?.parallelToolCalls),
        };
        // Bridge the external abort signal from request metadata into a per-request
        // controller so the SDK call is cancelled when the owning request is aborted
        // (or when the signal is already aborted). Without an external signal the
        // client-level timeout configured in the constructor remains the only
        // cancellation mechanism, preserving the existing behavior.
        const externalAbortSignal = metadata?.abortSignal;
        const { signal: abortSignal, dispose: removeExternalAbortListener } = bridgeExternalAbortSignal(externalAbortSignal);
        /**
         * Vertex API has specific limitations for prompt caching:
         * 1. Maximum of 4 blocks can have cache_control
         * 2. Only text blocks can be cached (images and other content types cannot)
         * 3. Cache control can only be applied to user messages, not assistant messages
         *
         * Our caching strategy:
         * - Cache the system prompt (1 block)
         * - Cache the last text block of the second-to-last user message (1 block)
         * - Cache the last text block of the last user message (1 block)
         * This ensures we stay under the 4-block limit while maintaining effective caching
         * for the most relevant context.
         */
        const params = {
            model: id,
            max_tokens: maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
            temperature,
            thinking,
            // Cache the system prompt if caching is enabled.
            system: supportsPromptCache
                ? [{ text: systemPrompt, type: "text", cache_control: cacheControl(cacheTtl) }]
                : systemPrompt,
            messages: supportsPromptCache ? addCacheBreakpoints(sanitizedMessages, cacheTtl) : sanitizedMessages,
            stream: true,
            ...nativeToolParams,
        };
        // and prompt caching
        const requestOptions = {};
        if (betas?.length) {
            // Join rather than take the first entry: the header accepts a comma list, so a
            // second beta added to the builder later is not silently dropped.
            requestOptions.headers = { "anthropic-beta": betas.join(",") };
        }
        if (abortSignal) {
            requestOptions.signal = abortSignal;
        }
        try {
            const stream = await this.client.messages.create(params, Object.keys(requestOptions).length > 0 ? requestOptions : undefined);
            for await (const chunk of stream) {
                switch (chunk.type) {
                    case "message_start": {
                        const usage = chunk.message.usage;
                        // Per-TTL breakdown of the write total; absent when the provider
                        // does not report it, leaving the split at 0.
                        const cacheWrite1hTokens = usage.cache_creation?.ephemeral_1h_input_tokens;
                        // `output_tokens_details.thinking_tokens` decomposes the billed
                        // output into internal reasoning tokens; surfaced for per-turn
                        // thinking telemetry (billing already includes it in output_tokens).
                        yield {
                            type: "usage",
                            inputTokens: usage.input_tokens || 0,
                            outputTokens: usage.output_tokens || 0,
                            cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
                            cacheWrite1hTokens: cacheWrite1hTokens || undefined,
                            cacheReadTokens: usage.cache_read_input_tokens || undefined,
                            ...(typeof usage.output_tokens_details?.thinking_tokens === "number"
                                ? { reasoningTokens: usage.output_tokens_details.thinking_tokens }
                                : {}),
                        };
                        break;
                    }
                    case "message_delta": {
                        const deltaThinkingTokens = chunk.usage.output_tokens_details?.thinking_tokens;
                        yield {
                            type: "usage",
                            inputTokens: 0,
                            outputTokens: chunk.usage.output_tokens || 0,
                            ...(typeof deltaThinkingTokens === "number"
                                ? { reasoningTokens: deltaThinkingTokens }
                                : {}),
                        };
                        break;
                    }
                    case "content_block_start": {
                        switch (chunk.content_block.type) {
                            case "text": {
                                if (chunk.index > 0) {
                                    yield { type: "text", text: "\n" };
                                }
                                yield { type: "text", text: chunk.content_block.text };
                                break;
                            }
                            case "thinking": {
                                if (chunk.index > 0) {
                                    yield { type: "reasoning", text: "\n" };
                                }
                                yield { type: "reasoning", text: chunk.content_block.thinking };
                                break;
                            }
                            case "tool_use": {
                                // Emit initial tool call partial with id and name
                                yield {
                                    type: "tool_call_partial",
                                    index: chunk.index,
                                    id: chunk.content_block.id,
                                    name: chunk.content_block.name,
                                    arguments: undefined,
                                };
                                break;
                            }
                        }
                        break;
                    }
                    case "content_block_delta": {
                        switch (chunk.delta.type) {
                            case "text_delta": {
                                yield { type: "text", text: chunk.delta.text };
                                break;
                            }
                            case "thinking_delta": {
                                yield { type: "reasoning", text: chunk.delta.thinking };
                                break;
                            }
                            case "input_json_delta": {
                                // Emit tool call partial chunks as arguments stream in
                                yield {
                                    type: "tool_call_partial",
                                    index: chunk.index,
                                    id: undefined,
                                    name: undefined,
                                    arguments: chunk.delta.partial_json,
                                };
                                break;
                            }
                        }
                        break;
                    }
                    case "content_block_stop": {
                        // Block complete - no action needed for now.
                        // NativeToolCallParser handles tool call completion
                        // Note: Signature for multi-turn thinking would require using stream.finalMessage()
                        // after iteration completes, which requires restructuring the streaming approach.
                        break;
                    }
                }
            }
        }
        finally {
            // Release the listener once the stream is consumed, whether the
            // request completed, failed, or the generator was closed early.
            removeExternalAbortListener?.();
        }
    }
    getModel() {
        const modelId = this.options.apiModelId;
        const id = modelId && modelId in vertexModels ? modelId : vertexDefaultModelId;
        let info = vertexModels[id];
        // Check if 1M context beta should be enabled for supported models
        const supports1MContext = VERTEX_1M_CONTEXT_MODEL_IDS.includes(id);
        const enable1MContext = supports1MContext && this.options.vertex1MContext;
        // If 1M context beta is enabled, update the model info with tier pricing
        if (enable1MContext) {
            const tier = info.tiers?.[0];
            if (tier) {
                info = {
                    ...info,
                    contextWindow: tier.contextWindow,
                    inputPrice: tier.inputPrice,
                    outputPrice: tier.outputPrice,
                    cacheWritesPrice: tier.cacheWritesPrice,
                    // Carry the tier's own TTL rate; the entry-level one was derived from
                    // the 200K input price and would halve a 1M-context 1h write.
                    cacheWritesPrice1h: tier.cacheWritesPrice1h ?? info.cacheWritesPrice1h,
                    cacheWritesPrice12h: tier.cacheWritesPrice12h ?? info.cacheWritesPrice12h,
                    cacheReadsPrice: tier.cacheReadsPrice,
                };
            }
        }
        const params = getModelParams({
            format: "anthropic",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: 0,
        });
        const thinking = getAnthropicProviderReasoning({
            modelId: id,
            model: info,
            reasoningBudget: params.reasoningBudget,
            settings: this.options,
        });
        // Build betas array for request headers
        const betas = [];
        // Add 1M context beta flag if enabled for supported models
        if (enable1MContext) {
            betas.push("context-1m-2025-08-07");
        }
        // The `:thinking` suffix indicates that the model is a "Hybrid"
        // reasoning model and that reasoning is required to be enabled.
        // The actual model ID honored by Anthropic's API does not have this
        // suffix.
        return {
            id: id.endsWith(":thinking") ? id.replace(":thinking", "") : id,
            info,
            betas: betas.length > 0 ? betas : undefined,
            ...params,
            reasoning: thinking,
        };
    }
    async completePrompt(prompt, options) {
        try {
            const { id, info, temperature, maxTokens = ANTHROPIC_DEFAULT_MAX_TOKENS, reasoning: thinking, } = this.getModel();
            const { supportsPromptCache } = info;
            const params = {
                model: id,
                max_tokens: maxTokens,
                temperature,
                thinking,
                messages: [
                    {
                        role: "user",
                        content: supportsPromptCache
                            ? [
                                {
                                    type: "text",
                                    text: prompt,
                                    cache_control: cacheControl(resolveCacheTtl(this.options, info)),
                                },
                            ]
                            : prompt,
                    },
                ],
                stream: false,
            };
            // Build request options with abortSignal and/or timeout handling
            const requestOptions = {};
            if (options?.abortSignal) {
                requestOptions.signal = options.abortSignal;
            }
            const timeoutMs = options?.timeoutMs;
            // Only a usable finite positive timeout may be forwarded: the SDKs treat
            // timeout: 0 as an immediate abort and throw on negative/non-finite values.
            // Fractional delays are rounded up, matching mergeAbortSignalAndTimeout.
            if (hasUsableTimeout(timeoutMs)) {
                requestOptions.timeout = toSdkTimeoutMs(timeoutMs);
            }
            const response = await this.client.messages.create(params, Object.keys(requestOptions).length > 0 ? requestOptions : undefined);
            const content = response.content.find(({ type }) => type === "text");
            return content?.type === "text" ? content.text : "";
        }
        catch (error) {
            if (error instanceof Error) {
                throw new Error(`Vertex completion error: ${error.message}`);
            }
            throw error;
        }
    }
}
//# sourceMappingURL=anthropic-vertex.js.map