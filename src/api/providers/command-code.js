import { createHash } from "crypto";
import { commandCodeDefaultModelId, commandCodeDefaultModelInfo, COMMAND_CODE_BASE_URL, providerIdentifiers, } from "@roo-code/types";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { RouterProvider } from "./router-provider";
import { getCommandCodeModels } from "./fetchers/command-code";
import { extractReasoningFromDelta } from "./utils/extract-reasoning";
import { extractCacheReadTokens } from "./utils/usage-tokens";
import { unwrapWithRateLimitHeaders } from "./utils/rate-limit-tracker";
import { hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal";
/**
 * Resolves a valid `reasoning_effort` for the target Command Code model,
 * clamping unsupported high tiers (e.g. `max` -> `xhigh` -> `high`) or
 * omitting the parameter when the model does not accept that effort level.
 */
function resolveSupportedReasoningEffort(effort, enableReasoningEffort, supportsReasoningEffort) {
    if (!enableReasoningEffort || !supportsReasoningEffort || !effort || effort === "disable" || effort === "none") {
        return undefined;
    }
    if (!Array.isArray(supportsReasoningEffort)) {
        return effort;
    }
    const allowed = supportsReasoningEffort.filter((level) => level !== "disable" && level !== "none");
    if (allowed.includes(effort)) {
        return effort;
    }
    if (effort === "max" && allowed.includes("xhigh")) {
        return "xhigh";
    }
    if ((effort === "max" || effort === "xhigh") && allowed.includes("high")) {
        return "high";
    }
    return undefined;
}
/** OpenAI-compatible gateways cap `prompt_cache_key` at 64 chars (see openai-native). */
const PROMPT_CACHE_KEY_MAX_LENGTH = 64;
function normalizePromptCacheKey(key) {
    return key.length > PROMPT_CACHE_KEY_MAX_LENGTH ? createHash("sha256").update(key).digest("hex") : key;
}
/**
 * Adds model and gateway error metadata to Command Code 4xx/5xx API errors
 * without stripping OpenAI SDK fields (`status`, `code`, `param`, `error`)
 * required by retry and context-window handlers.
 */
function enrichCommandCodeError(error, modelId) {
    if (!(error instanceof Error)) {
        return error;
    }
    const apiErr = error;
    if (apiErr.status !== 400) {
        return error;
    }
    const nestedMsg = apiErr.error?.message;
    const code = apiErr.code ?? apiErr.error?.code;
    const param = apiErr.param ?? apiErr.error?.param;
    const details = [
        `model=${modelId}`,
        code ? `code=${code}` : undefined,
        param ? `param=${param}` : undefined,
        nestedMsg && !apiErr.message.includes(nestedMsg) ? nestedMsg : undefined,
    ].filter(Boolean);
    if (details.length > 0) {
        apiErr.message = `${apiErr.message} (${details.join(", ")})`;
    }
    return apiErr;
}
/**
 * API handler for Command Code's Provider API, an OpenAI-compatible gateway
 * over Command Code's model catalog.
 *
 * Routes requests through `https://api.commandcode.ai/provider/v1`, delegating
 * model resolution and streaming logic to the shared {@link RouterProvider}
 * base class. One Command Code key covers DeepSeek, GPT, Gemini, GLM and more,
 * exposed as a first-class provider with a dynamic model list fetched from
 * `/provider/v1/models`.
 *
 * Claude models are served on the Anthropic Messages route only, so they are
 * filtered out of the fetched catalog.
 */
export class CommandCodeHandler extends RouterProvider {
    constructor(options) {
        super({
            options,
            name: providerIdentifiers.commandCode,
            baseURL: COMMAND_CODE_BASE_URL,
            apiKey: options.commandCodeApiKey?.trim(),
            modelId: options.commandCodeModelId,
            defaultModelId: commandCodeDefaultModelId,
            defaultModelInfo: commandCodeDefaultModelInfo,
        });
    }
    getModelCacheScope() {
        // The catalog is public and keyed safely by provider name without auth scoping,
        // so new tasks reuse the in-memory catalog instead of re-fetching /models every time.
        return { urlScoped: false, keyScoped: false, authScoped: false };
    }
    async fetchModels(options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getCommandCodeModels(options.apiKey, ...fetchOpts);
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const { id: modelId, info } = await this.fetchModel();
        const openAiMessages = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ];
        const tools = info.supportsToolCalling === false ? undefined : this.convertToolsForOpenAI(metadata?.tools);
        const hasTools = Boolean(tools && tools.length > 0);
        const body = {
            model: modelId,
            ...(info.supportsPromptCache && metadata?.taskId
                ? { prompt_cache_key: normalizePromptCacheKey(metadata.taskId) }
                : {}),
            messages: openAiMessages,
            ...(this.options.modelTemperature !== undefined ? { temperature: this.options.modelTemperature } : {}),
            max_tokens: info.maxTokens,
            stream: true,
            stream_options: { include_usage: true },
            ...(hasTools
                ? {
                    tools,
                    tool_choice: metadata?.tool_choice,
                    parallel_tool_calls: metadata?.parallelToolCalls ?? true,
                }
                : {}),
        };
        // Forward explicit user choice or adaptive `Auto` level from Task metadata,
        // clamped to levels the target model accepts so the gateway never 400s.
        const hasExplicitOff = this.options.enableReasoningEffort === false ||
            this.options.reasoningEffort === "disable" ||
            this.options.reasoningEffort === "none";
        const effectiveEffort = hasExplicitOff
            ? this.options.reasoningEffort
            : (this.options.reasoningEffort ?? metadata?.reasoningEffort);
        const effectiveEnabled = hasExplicitOff
            ? false
            : (this.options.enableReasoningEffort ?? Boolean(effectiveEffort));
        const effort = resolveSupportedReasoningEffort(effectiveEffort, effectiveEnabled, info.supportsReasoningEffort);
        if (effort) {
            ;
            body.reasoning_effort = effort;
        }
        let completion;
        const requestOptions = {};
        if (metadata?.abortSignal) {
            requestOptions.signal = metadata.abortSignal;
        }
        if (hasUsableTimeout(metadata?.timeoutMs)) {
            requestOptions.timeout = toSdkTimeoutMs(metadata.timeoutMs);
        }
        try {
            completion = await unwrapWithRateLimitHeaders(this.name, this.client.chat.completions.create(body, Object.keys(requestOptions).length > 0 ? requestOptions : undefined));
        }
        catch (error) {
            throw enrichCommandCodeError(error, modelId);
        }
        for await (const chunk of completion) {
            const delta = chunk.choices[0]?.delta;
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
    async completePrompt(prompt, options) {
        // One-shot completions do not need a fresh model catalog; avoid a live
        // /models fetch (and the models.dev catalog call) on every click.
        const { id: modelId, info } = this.getModel();
        // One-shot completions (prompt enhancement, task titles) should not spend
        // hidden reasoning tokens like an agent turn; ask for the lowest supported level.
        const effort = resolveSupportedReasoningEffort("low", true, info.supportsReasoningEffort);
        try {
            const body = {
                model: modelId,
                messages: [{ role: "user", content: prompt }],
                ...(this.options.modelTemperature !== undefined ? { temperature: this.options.modelTemperature } : {}),
                ...(effort ? { reasoning_effort: effort } : {}),
                max_tokens: info.maxTokens,
                stream: false,
            };
            const requestOptions = {};
            if (options?.abortSignal) {
                requestOptions.signal = options.abortSignal;
            }
            if (hasUsableTimeout(options?.timeoutMs)) {
                requestOptions.timeout = toSdkTimeoutMs(options.timeoutMs);
            }
            const response = await this.client.chat.completions.create(body, Object.keys(requestOptions).length > 0 ? requestOptions : undefined);
            return response.choices[0]?.message.content || "";
        }
        catch (error) {
            if (error instanceof Error) {
                throw new Error(`Command Code completion error: ${error.message}`);
            }
            throw error;
        }
    }
}
//# sourceMappingURL=command-code.js.map