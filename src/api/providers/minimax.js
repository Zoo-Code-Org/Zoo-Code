import { Anthropic } from "@anthropic-ai/sdk";
import { withFinallyCleanup } from "./stream-cleanup";
import { minimaxDefaultModelId, minimaxModels } from "@roo-code/types";
import { getModelParams } from "../transform/model-params";
import { mergeEnvironmentDetailsForMiniMax } from "../transform/minimax-format";
import { filterNonAnthropicBlocks } from "../transform/anthropic-filter";
import { BaseProvider } from "./base-provider";
import { bridgeExternalAbortSignal, hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal";
import { calculateApiCostAnthropic } from "../../shared/cost";
import { convertOpenAIToolsToAnthropic } from "../../core/prompts/tools/native-tools/converters";
/**
 * Converts OpenAI tool_choice to Anthropic ToolChoice format
 */
function convertOpenAIToolChoice(toolChoice) {
    if (!toolChoice) {
        return undefined;
    }
    if (typeof toolChoice === "string") {
        switch (toolChoice) {
            case "none":
                return undefined; // Anthropic doesn't have "none", just omit tools
            case "auto":
                return { type: "auto" };
            case "required":
                return { type: "any" };
            default:
                return { type: "auto" };
        }
    }
    // Handle object form { type: "function", function: { name: string } }
    if (typeof toolChoice === "object" && "function" in toolChoice) {
        return {
            type: "tool",
            name: toolChoice.function.name,
        };
    }
    return { type: "auto" };
}
export class MiniMaxHandler extends BaseProvider {
    options;
    client;
    lastThoughtSignature;
    constructor(options) {
        super();
        this.options = options;
        // Use Anthropic-compatible endpoint
        // Default to international endpoint: https://api.minimax.io/anthropic
        // China endpoint: https://api.minimaxi.com/anthropic
        let baseURL = options.minimaxBaseUrl || "https://api.minimax.io/anthropic";
        // If user provided a /v1 endpoint, convert to /anthropic
        if (baseURL.endsWith("/v1")) {
            baseURL = baseURL.replace(/\/v1$/, "/anthropic");
        }
        else if (!baseURL.endsWith("/anthropic")) {
            baseURL = `${baseURL.replace(/\/$/, "")}/anthropic`;
        }
        this.client = new Anthropic({
            baseURL,
            apiKey: options.minimaxApiKey,
            timeout: this.timeoutMs,
        });
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const cacheControl = { type: "ephemeral" };
        const { id: modelId, info, maxTokens, temperature } = this.getModel();
        this.lastThoughtSignature = undefined;
        // Bridge the external abort signal from request metadata into a per-request
        // controller so the SDK call is cancelled when the owning request is aborted
        // (or when the signal is already aborted). Without an external signal the
        // client-level timeout configured in the constructor remains the only
        // cancellation mechanism, preserving the existing behavior.
        const externalAbortSignal = metadata?.abortSignal;
        const { signal: abortSignal, dispose: removeExternalAbortListener } = bridgeExternalAbortSignal(externalAbortSignal);
        // MiniMax M2 models support prompt caching
        const supportsPromptCache = info.supportsPromptCache ?? false;
        // Merge environment_details from messages that follow tool_result blocks
        // into the tool_result content. This preserves reasoning continuity for
        // thinking models by preventing user messages from interrupting the
        // reasoning context after tool use (similar to r1-format's mergeToolResultText).
        const processedMessages = filterNonAnthropicBlocks(mergeEnvironmentDetailsForMiniMax(messages));
        // Build the system blocks array
        const systemBlocks = [
            supportsPromptCache
                ? { text: systemPrompt, type: "text", cache_control: cacheControl }
                : { text: systemPrompt, type: "text" },
        ];
        // Prepare request parameters
        const requestParams = {
            model: modelId,
            max_tokens: maxTokens ?? 16_384,
            temperature: temperature ?? 1.0,
            system: systemBlocks,
            messages: supportsPromptCache ? this.addCacheControl(processedMessages, cacheControl) : processedMessages,
            stream: true,
            tools: convertOpenAIToolsToAnthropic(metadata?.tools ?? []),
            tool_choice: convertOpenAIToolChoice(metadata?.tool_choice),
        };
        let stream;
        try {
            stream = await this.client.messages.create(requestParams, abortSignal ? { signal: abortSignal } : undefined);
        }
        catch (error) {
            // Creation failed before streaming: detach the bridged listener so it
            // cannot outlive this request.
            removeExternalAbortListener?.();
            throw error;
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
                    // Per-TTL breakdown of the write total; absent when the provider
                    // does not report it, leaving the split at 0.
                    const startCacheWrite1hTokens = cache_creation?.ephemeral_1h_input_tokens;
                    yield {
                        type: "usage",
                        inputTokens: input_tokens,
                        outputTokens: output_tokens,
                        cacheWriteTokens: cache_creation_input_tokens || undefined,
                        cacheWrite1hTokens: startCacheWrite1hTokens || undefined,
                        cacheReadTokens: cache_read_input_tokens || undefined,
                    };
                    inputTokens += input_tokens;
                    outputTokens += output_tokens;
                    cacheWriteTokens += cache_creation_input_tokens || 0;
                    cacheWrite1hTokens += startCacheWrite1hTokens || 0;
                    cacheReadTokens += cache_read_input_tokens || 0;
                    break;
                }
                case "message_delta":
                    // Tells us stop_reason, stop_sequence, and output tokens
                    // The API reports the cumulative output token count, so adopt
                    // it rather than adding it to the message_start seed value.
                    outputTokens = chunk.usage.output_tokens || outputTokens;
                    yield {
                        type: "usage",
                        inputTokens: 0,
                        outputTokens: chunk.usage.output_tokens || 0,
                    };
                    break;
                case "message_stop":
                    // No usage data, just an indicator that the message is done.
                    break;
                case "content_block_start":
                    switch (chunk.content_block.type) {
                        case "thinking":
                            // Yield thinking/reasoning content
                            if (chunk.index > 0) {
                                yield { type: "reasoning", text: "\n" };
                            }
                            yield { type: "reasoning", text: chunk.content_block.thinking };
                            break;
                        case "text":
                            // We may receive multiple text blocks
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
                        case "signature_delta":
                            this.lastThoughtSignature = chunk.delta.signature;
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
                    // Block is complete - no action needed, NativeToolCallParser handles completion
                    break;
            }
        }
        // Calculate and yield final cost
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
    getThoughtSignature() {
        return this.lastThoughtSignature;
    }
    /**
     * Add cache control to the last two user messages for prompt caching
     */
    addCacheControl(messages, cacheControl) {
        const userMsgIndices = messages.reduce((acc, msg, index) => (msg.role === "user" ? [...acc, index] : acc), []);
        const lastUserMsgIndex = userMsgIndices[userMsgIndices.length - 1] ?? -1;
        const secondLastMsgUserIndex = userMsgIndices[userMsgIndices.length - 2] ?? -1;
        return messages.map((message, index) => {
            if (index === lastUserMsgIndex || index === secondLastMsgUserIndex) {
                return {
                    ...message,
                    content: typeof message.content === "string"
                        ? [{ type: "text", text: message.content, cache_control: cacheControl }]
                        : message.content.map((content, contentIndex) => contentIndex === message.content.length - 1
                            ? { ...content, cache_control: cacheControl }
                            : content),
                };
            }
            return message;
        });
    }
    getModel() {
        const modelId = this.options.apiModelId;
        const id = modelId && modelId in minimaxModels ? modelId : minimaxDefaultModelId;
        const info = minimaxModels[id];
        const params = getModelParams({
            format: "anthropic",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: 1.0,
        });
        return {
            id,
            info,
            ...params,
        };
    }
    async completePrompt(prompt, options) {
        const { id: model, temperature } = this.getModel();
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
        const message = await this.client.messages.create({
            model,
            max_tokens: 16_384,
            temperature: temperature ?? 1.0,
            messages: [{ role: "user", content: prompt }],
            stream: false,
        }, Object.keys(requestOptions).length > 0 ? requestOptions : undefined);
        const content = message.content.find(({ type }) => type === "text");
        return content?.type === "text" ? content.text : "";
    }
}
//# sourceMappingURL=minimax.js.map