import { Anthropic } from "@anthropic-ai/sdk";
import { withFinallyCleanup } from "./stream-cleanup";
import { anthropicDefaultModelId, anthropicModels, ANTHROPIC_DEFAULT_MAX_TOKENS, ApiProviderError, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { getModelParams } from "../transform/model-params";
import { filterNonAnthropicBlocks } from "../transform/anthropic-filter";
import { applyAdaptiveThinkingBudget } from "../transform/auto-reasoning";
import { getAnthropicProviderReasoning } from "../transform/reasoning";
import { cacheControl, resolveCacheTtl } from "../transform/caching/ttl";
import { BaseProvider } from "./base-provider";
import { bridgeExternalAbortSignal, hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal";
import { calculateApiCostAnthropic } from "../../shared/cost";
import { convertOpenAIToolsToAnthropic, convertOpenAIToolChoiceToAnthropic, } from "../../core/prompts/tools/native-tools/converters";
// Pre-sorted list of known Anthropic model IDs (lowercased) by length (descending) for case-insensitive substring matching.
const ANTHROPIC_MODEL_IDS_SORTED_LOWER = Object.keys(anthropicModels)
    .map((id) => id.toLowerCase())
    .sort((a, b) => b.length - a.length);
// Original-case mapping: lowercase key → original AnthropicModelId for lookup.
const ANTHROPIC_MODEL_ID_LOWER_TO_ORIGINAL = Object.fromEntries(Object.keys(anthropicModels).map((id) => [id.toLowerCase(), id]));
export class AnthropicHandler extends BaseProvider {
    options;
    client;
    providerName = "Anthropic";
    constructor(options) {
        super();
        this.options = options;
        const apiKeyFieldName = this.options.anthropicBaseUrl && this.options.anthropicUseAuthToken ? "authToken" : "apiKey";
        this.client = new Anthropic({
            baseURL: this.options.anthropicBaseUrl || undefined,
            [apiKeyFieldName]: this.options.apiKey,
            timeout: this.timeoutMs,
        });
    }
    async *createMessage(systemPrompt, messages, metadata) {
        let stream;
        const { id: modelId, betas = ["fine-grained-tool-streaming-2025-05-14"], maxTokens, temperature, info, reasoningBudget, } = this.getModel();
        const adaptiveBudget = applyAdaptiveThinkingBudget(this.options, info, metadata, maxTokens, reasoningBudget);
        const thinking = getAnthropicProviderReasoning({
            modelId: modelId,
            model: info,
            reasoningBudget: adaptiveBudget,
            settings: this.options,
        });
        // One TTL for the whole request (ADR-0006 I4): every marker below reuses
        // this single object, so a mixed-TTL request is unrepresentable.
        const cacheTtl = resolveCacheTtl(this.options, info);
        const marker = cacheControl(cacheTtl);
        // Filter out non-Anthropic blocks (reasoning, thoughtSignature, etc.) before sending to the API
        const sanitizedMessages = filterNonAnthropicBlocks(messages);
        // Add 1M context beta flag if enabled for supported models (Claude Sonnet 4/4.5/4.6, Opus 4.6)
        if ((modelId === "claude-sonnet-4-20250514" ||
            modelId === "claude-sonnet-4-5" ||
            modelId === "claude-sonnet-4-6" ||
            modelId === "claude-opus-4-6") &&
            this.options.anthropicBeta1MContext) {
            betas.push("context-1m-2025-08-07");
        }
        const convertedToolChoice = convertOpenAIToolChoiceToAnthropic(metadata?.tool_choice, metadata?.parallelToolCalls);
        let toolChoice = convertedToolChoice;
        if (modelId === "claude-fable-5-1" || modelId === "claude-fable-5-2") {
            if (metadata?.tool_choice === undefined && metadata?.parallelToolCalls !== false) {
                toolChoice = undefined;
            }
            else if (metadata.tool_choice === "required" || typeof metadata.tool_choice === "object") {
                toolChoice = {
                    type: "auto",
                    disable_parallel_tool_use: metadata.parallelToolCalls === false,
                };
            }
        }
        const nativeToolParams = {
            tools: convertOpenAIToolsToAnthropic(metadata?.tools ?? []),
            tool_choice: toolChoice,
        };
        // Bridge the external abort signal from request metadata into a per-request
        // controller so the SDK call is cancelled when the owning request is aborted
        // (or when the signal is already aborted). Without an external signal the
        // client-level timeout configured in the constructor remains the only
        // cancellation mechanism, preserving the existing behavior.
        const externalAbortSignal = metadata?.abortSignal;
        const { signal: abortSignal, dispose: removeExternalAbortListener } = bridgeExternalAbortSignal(externalAbortSignal);
        switch (modelId) {
            case "claude-sonnet-5":
            case "claude-sonnet-5-5":
            case "claude-sonnet-4-6":
            case "claude-sonnet-4-5":
            case "claude-sonnet-4-20250514":
            case "claude-opus-4-6":
            case "claude-opus-4-7":
            case "claude-opus-4-8":
            case "claude-opus-5":
            case "claude-opus-5-5":
            case "claude-haiku-5-5":
            case "claude-fable-5-2":
            case "claude-fable-5-1":
            case "claude-fable-5":
            case "claude-opus-4-5-20251101":
            case "claude-opus-4-1-20250805":
            case "claude-opus-4-20250514":
            case "claude-3-7-sonnet-20250219":
            case "claude-3-5-sonnet-20241022":
            case "claude-3-5-haiku-20241022":
            case "claude-3-opus-20240229":
            case "claude-haiku-4-5-20251001":
            case "claude-3-haiku-20240307": {
                /**
                 * The latest message will be the new user message, one before
                 * will be the assistant message from a previous request, and
                 * the user message before that will be a previously cached user
                 * message. So we need to mark the latest user message as
                 * ephemeral to cache it for the next request, and mark the
                 * second to last user message as ephemeral to let the server
                 * know the last message to retrieve from the cache for the
                 * current request.
                 */
                const userMsgIndices = sanitizedMessages.reduce((acc, msg, index) => (msg.role === "user" ? [...acc, index] : acc), []);
                const lastUserMsgIndex = userMsgIndices[userMsgIndices.length - 1] ?? -1;
                const secondLastMsgUserIndex = userMsgIndices[userMsgIndices.length - 2] ?? -1;
                try {
                    const requestParams = {
                        model: modelId,
                        max_tokens: maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
                        temperature,
                        thinking,
                        // Setting cache breakpoint for system prompt so new tasks can reuse it.
                        system: [{ text: systemPrompt, type: "text", cache_control: marker }],
                        messages: sanitizedMessages.map((message, index) => {
                            if (index === lastUserMsgIndex || index === secondLastMsgUserIndex) {
                                return {
                                    ...message,
                                    content: typeof message.content === "string"
                                        ? [{ type: "text", text: message.content, cache_control: marker }]
                                        : message.content.map((content, contentIndex) => contentIndex === message.content.length - 1
                                            ? { ...content, cache_control: marker }
                                            : content),
                                };
                            }
                            return message;
                        }),
                        stream: true,
                        ...nativeToolParams,
                    };
                    // prompt caching: https://x.com/alexalbert__/status/1823751995901272068
                    // https://github.com/anthropics/anthropic-sdk-typescript?tab=readme-ov-file#default-headers
                    // https://github.com/anthropics/anthropic-sdk-typescript/commit/c920b77fc67bd839bfeb6716ceab9d7c9bbe7393
                    // Every model that reaches this branch supports prompt caching, so the
                    // beta applies to all of them.
                    betas.push("prompt-caching-2024-07-31");
                    // Fable 5.2 enforces the thinking prefix check with a 400 error. The
                    // beta header enables the drop_block stopgap configured in the
                    // thinking params, so an edited or truncated conversation drops the
                    // affected thinking blocks instead of failing the whole request.
                    if (modelId === "claude-fable-5-2") {
                        betas.push("thinking-binding-controls-2026-08-01");
                    }
                    const requestOptions = {
                        headers: { "anthropic-beta": betas.join(",") },
                        ...(abortSignal && { signal: abortSignal }),
                    };
                    stream = await this.client.messages.create(requestParams, requestOptions);
                }
                catch (error) {
                    TelemetryService.instance.captureException(new ApiProviderError(error instanceof Error ? error.message : String(error), this.providerName, modelId, "createMessage"));
                    // The request failed before streaming: detach the bridged listener so
                    // it cannot outlive this request.
                    removeExternalAbortListener?.();
                    throw error;
                }
                break;
            }
            default: {
                try {
                    const requestParams = {
                        model: modelId,
                        max_tokens: maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS,
                        temperature,
                        thinking,
                        system: [{ text: systemPrompt, type: "text" }],
                        messages: sanitizedMessages,
                        stream: true,
                        ...nativeToolParams,
                    };
                    stream = (await this.client.messages.create(requestParams, abortSignal ? { signal: abortSignal } : undefined));
                }
                catch (error) {
                    TelemetryService.instance.captureException(new ApiProviderError(error instanceof Error ? error.message : String(error), this.providerName, modelId, "createMessage"));
                    // The request failed before streaming: detach the bridged listener so
                    // it cannot outlive this request.
                    removeExternalAbortListener?.();
                    throw error;
                }
                break;
            }
        }
        let inputTokens = 0;
        let outputTokens = 0;
        let cacheWriteTokens = 0;
        let cacheWrite1hTokens = 0;
        let cacheReadTokens = 0;
        for await (const chunk of withFinallyCleanup(stream, removeExternalAbortListener)) {
            switch (chunk.type) {
                case "message_start": {
                    // Tells us cache reads/writes/input/output.
                    const { input_tokens = 0, output_tokens = 0, cache_creation_input_tokens, cache_creation, cache_read_input_tokens, } = chunk.message.usage;
                    // The per-TTL breakdown decomposes `cache_creation_input_tokens`; it is
                    // absent for providers that do not report it, which leaves the split at 0.
                    const startCacheWrite1hTokens = cache_creation?.ephemeral_1h_input_tokens;
                    // `output_tokens_details.thinking_tokens` decomposes the billed
                    // output into internal reasoning tokens (0 ⇒ the model skipped
                    // thinking this turn). `output_tokens` already includes them for
                    // billing; this field exists for per-turn thinking telemetry.
                    const startThinkingTokens = chunk.message.usage.output_tokens_details?.thinking_tokens;
                    yield {
                        type: "usage",
                        inputTokens: input_tokens,
                        outputTokens: output_tokens,
                        cacheWriteTokens: cache_creation_input_tokens || undefined,
                        cacheWrite1hTokens: startCacheWrite1hTokens || undefined,
                        cacheReadTokens: cache_read_input_tokens || undefined,
                        ...(typeof startThinkingTokens === "number" ? { reasoningTokens: startThinkingTokens } : {}),
                    };
                    inputTokens += input_tokens;
                    outputTokens += output_tokens;
                    cacheWriteTokens += cache_creation_input_tokens || 0;
                    cacheWrite1hTokens += startCacheWrite1hTokens || 0;
                    cacheReadTokens += cache_read_input_tokens || 0;
                    break;
                }
                case "message_delta": {
                    // Tells us stop_reason, stop_sequence, and output tokens
                    // along the way and at the end of the message.
                    // Carries the final `thinking_tokens` decomposition for the
                    // whole message (the `message_start` snapshot typically has none).
                    const deltaThinkingTokens = chunk.usage.output_tokens_details?.thinking_tokens;
                    // The API reports the cumulative output token count, so adopt
                    // it rather than adding it to the message_start seed value.
                    outputTokens = chunk.usage.output_tokens || outputTokens;
                    yield {
                        type: "usage",
                        inputTokens: 0,
                        outputTokens: chunk.usage.output_tokens || 0,
                        ...(typeof deltaThinkingTokens === "number" ? { reasoningTokens: deltaThinkingTokens } : {}),
                    };
                    break;
                }
                case "message_stop":
                    // No usage data, just an indicator that the message is done.
                    break;
                case "content_block_start":
                    switch (chunk.content_block.type) {
                        case "thinking":
                            // We may receive multiple text blocks, in which
                            // case just insert a line break between them.
                            if (chunk.index > 0) {
                                yield { type: "reasoning", text: "\n" };
                            }
                            yield { type: "reasoning", text: chunk.content_block.thinking };
                            break;
                        case "text":
                            // We may receive multiple text blocks, in which
                            // case just insert a line break between them.
                            if (chunk.index > 0) {
                                yield { type: "text", text: "\n" };
                            }
                            yield { type: "text", text: chunk.content_block.text };
                            break;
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
                case "content_block_delta":
                    switch (chunk.delta.type) {
                        case "thinking_delta":
                            yield { type: "reasoning", text: chunk.delta.thinking };
                            break;
                        case "text_delta":
                            yield { type: "text", text: chunk.delta.text };
                            break;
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
                case "content_block_stop":
                    // Block complete - no action needed for now.
                    // NativeToolCallParser handles tool call completion
                    // Note: Signature for multi-turn thinking would require using stream.finalMessage()
                    // after iteration completes, which requires restructuring the streaming approach.
                    break;
            }
        }
        if (inputTokens > 0 || outputTokens > 0 || cacheWriteTokens > 0 || cacheReadTokens > 0) {
            const { totalCost } = calculateApiCostAnthropic(this.getModel().info, inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, cacheWrite1hTokens);
            yield {
                type: "usage",
                inputTokens: 0,
                outputTokens: 0,
                totalCost,
            };
        }
    }
    // Guesses capabilities for an unrecognized model ID via known-family substring match.
    guessModelInfoFromId(modelId) {
        const lowerModelId = modelId.toLowerCase();
        const matchedLower = ANTHROPIC_MODEL_IDS_SORTED_LOWER.find((knownId) => lowerModelId.includes(knownId));
        if (!matchedLower) {
            return anthropicModels[anthropicDefaultModelId];
        }
        const originalId = ANTHROPIC_MODEL_ID_LOWER_TO_ORIGINAL[matchedLower];
        return anthropicModels[originalId];
    }
    getModel() {
        const modelId = this.options.apiModelId;
        const isKnownModel = modelId !== undefined && modelId in anthropicModels;
        // Always honor a user-configured apiModelId, even if it's not a known model.
        const id = isKnownModel ? modelId : (modelId ?? anthropicDefaultModelId);
        let info = isKnownModel
            ? anthropicModels[modelId]
            : this.guessModelInfoFromId(id);
        // If 1M context beta is enabled for supported models, update the model info
        if ((id === "claude-sonnet-4-20250514" ||
            id === "claude-sonnet-4-5" ||
            id === "claude-sonnet-4-6" ||
            id === "claude-opus-4-6") &&
            this.options.anthropicBeta1MContext) {
            // Use the tier pricing for 1M context
            const tier = info.tiers?.[0];
            if (tier) {
                info = {
                    ...info,
                    contextWindow: tier.contextWindow,
                    inputPrice: tier.inputPrice,
                    outputPrice: tier.outputPrice,
                    cacheWritesPrice: tier.cacheWritesPrice,
                    // The tier's own TTL rate must come along: the entry-level rate was
                    // derived from the 200K input price, so keeping it here would bill a
                    // 1M-context 1h write at half its tier rate.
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
        // The `:thinking` suffix indicates that the model is a "Hybrid"
        // reasoning model and that reasoning is required to be enabled.
        // The actual model ID honored by Anthropic's API does not have this
        // suffix.
        return {
            id: id === "claude-3-7-sonnet-20250219:thinking" ? "claude-3-7-sonnet-20250219" : id,
            info,
            betas: id === "claude-3-7-sonnet-20250219:thinking" ? ["output-128k-2025-02-19"] : undefined,
            ...params,
        };
    }
    async completePrompt(prompt, options) {
        const { id: model, temperature } = this.getModel();
        let message;
        try {
            // Build request options with both abortSignal and timeout handling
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
            message = await this.client.messages.create({
                model,
                max_tokens: ANTHROPIC_DEFAULT_MAX_TOKENS,
                thinking: undefined,
                temperature,
                messages: [{ role: "user", content: prompt }],
                stream: false,
            }, Object.keys(requestOptions).length > 0 ? requestOptions : undefined);
        }
        catch (error) {
            TelemetryService.instance.captureException(new ApiProviderError(error instanceof Error ? error.message : String(error), this.providerName, model, "completePrompt"));
            throw error;
        }
        const content = message.content.find(({ type }) => type === "text");
        return content?.type === "text" ? content.text : "";
    }
}
//# sourceMappingURL=anthropic.js.map