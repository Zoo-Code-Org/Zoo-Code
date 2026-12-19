import OpenAI from "openai";
import { openAiModelInfoSaneDefaults, LMSTUDIO_DEFAULT_TEMPERATURE, providerIdentifiers, } from "@roo-code/types";
import { TagMatcher } from "../../utils/tag-matcher";
import { convertToOpenAiMessages } from "../transform/openai-format";
import { BaseProvider } from "./base-provider";
import { RequestConfigBuilder } from "./config-builder/request-config-builder";
import { getModels, getModelsFromCache } from "./fetchers/modelCache";
import { getLMStudioModels } from "./fetchers/lmstudio";
import { mergeAbortSignalAndTimeout, throwIfAborted, createAbortError, createTimeoutError, isRequestAborted, isTimeoutAbort, settleOnAbort, } from "./utils/abort-signal";
import { handleOpenAIError } from "./utils/error-handler";
import { extractReasoningFromDelta } from "./utils/extract-reasoning";
export class LmStudioHandler extends BaseProvider {
    options;
    client;
    providerName = "LM Studio";
    constructor(options) {
        super();
        this.options = options;
        // LM Studio uses "noop" as a placeholder API key
        const apiKey = "noop";
        this.client = new OpenAI({
            baseURL: (this.options.lmStudioBaseUrl || "http://localhost:1234") + "/v1",
            apiKey: apiKey,
            timeout: this.timeoutMs,
        });
    }
    getModelCacheScope() {
        return { urlScoped: true, keyScoped: false, authScoped: false };
    }
    async fetchModels(options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getLMStudioModels(options.baseUrl, ...fetchOpts);
    }
    async ensureModelFetched(signal) {
        await this.ensureCatalogLoaded(async () => {
            const models = await getModels({
                provider: providerIdentifiers.lmstudio,
                baseUrl: this.options.lmStudioBaseUrl,
            }, this);
            // getModels() does not cache an empty response, so an empty catalog must
            // stay retryable instead of being memoized as a successful load.
            return Object.keys(models).length > 0;
        }, signal);
    }
    async *createMessage(systemPrompt, messages, metadata) {
        // Fast-fail if the caller’s stop signal already fired before we started.
        throwIfAborted(metadata?.abortSignal);
        const openAiMessages = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ];
        // -------------------------
        // Track token usage
        // -------------------------
        const toContentBlocks = (blocks) => {
            if (typeof blocks === "string") {
                return [{ type: "text", text: blocks }];
            }
            const result = [];
            for (const msg of blocks) {
                if (typeof msg.content === "string") {
                    result.push({ type: "text", text: msg.content });
                }
                else if (Array.isArray(msg.content)) {
                    for (const part of msg.content) {
                        if (part.type === "text") {
                            result.push({ type: "text", text: part.text });
                        }
                    }
                }
            }
            return result;
        };
        // Request-local abort controller — a class field would outlive this
        // request and let concurrent requests abort each other. It is created
        // before the token counts so an abort landing while either count is
        // pending settles this generator promptly instead of waiting for the
        // count to finish.
        const requestController = new AbortController();
        const onExternalAbort = () => {
            requestController.abort();
        };
        const externalSignal = metadata?.abortSignal;
        if (externalSignal) {
            // Nothing is awaited between throwIfAborted above and this registration,
            // so the signal cannot have aborted in between; the listener alone covers
            // an abort landing while either token count is pending.
            externalSignal.addEventListener("abort", onExternalAbort);
        }
        try {
            let inputTokens = 0;
            try {
                inputTokens = await settleOnAbort(this.countTokens([{ type: "text", text: systemPrompt }, ...toContentBlocks(messages)]), requestController.signal, this.providerName);
            }
            catch (err) {
                if (isRequestAborted(err, requestController.signal)) {
                    // An abort is not a count failure: let it propagate to the
                    // outer catch for normalization instead of falling back to
                    // zero tokens.
                    throw err;
                }
                console.error("[LmStudio] Failed to count input tokens:", err);
                inputTokens = 0;
            }
            let assistantText = "";
            let reasoningOutput = "";
            const params = {
                model: this.getModel().id,
                messages: openAiMessages,
                temperature: this.options.modelTemperature ?? LMSTUDIO_DEFAULT_TEMPERATURE,
                stream: true,
                tools: this.convertToolsForOpenAI(metadata?.tools),
                tool_choice: metadata?.tool_choice,
                parallel_tool_calls: metadata?.parallelToolCalls ?? true,
            };
            if (this.options.lmStudioSpeculativeDecodingEnabled && this.options.lmStudioDraftModelId) {
                params.draft_model = this.options.lmStudioDraftModelId;
            }
            // Bridge the request-local signal into the SDK request options so the
            // in-flight request can be cancelled.
            const createOptions = new RequestConfigBuilder()
                .setOption("signal", requestController.signal)
                .build();
            // Fast-fail if the caller aborted while countTokens() above was
            // pending — the request must not be issued once the request-local
            // signal has aborted.
            throwIfAborted(requestController.signal);
            let results;
            try {
                results = await this.client.chat.completions.create(params, createOptions);
            }
            catch (error) {
                if (isRequestAborted(error, externalSignal)) {
                    throw createAbortError("LM Studio");
                }
                throw handleOpenAIError(error, this.providerName);
            }
            const matcher = new TagMatcher(["think", "thought"], (chunk) => ({
                type: chunk.matched ? "reasoning" : "text",
                text: chunk.data,
            }));
            const activeToolCallIds = new Set();
            for await (const chunk of results) {
                const delta = chunk.choices[0]?.delta;
                const finishReason = chunk.choices[0]?.finish_reason;
                // Reasoning models served by LM Studio (Qwen3, DeepSeek-R1, QwQ, ...) stream
                // their thinking in a dedicated `reasoning_content`/`reasoning` delta field
                // rather than as <think> tags inside `content`, so TagMatcher never sees it.
                const reasoningText = extractReasoningFromDelta(delta);
                if (reasoningText) {
                    reasoningOutput += reasoningText;
                    yield { type: "reasoning", text: reasoningText };
                }
                if (delta?.content) {
                    assistantText += delta.content;
                    for (const processedChunk of matcher.update(delta.content)) {
                        yield processedChunk;
                    }
                }
                // Handle tool calls in stream - emit partial chunks for NativeToolCallParser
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
                // Process finish_reason to emit tool_call_end events
                if (finishReason === "tool_calls") {
                    for (const id of activeToolCallIds) {
                        yield { type: "tool_call_end", id };
                    }
                    activeToolCallIds.clear();
                }
            }
            for (const processedChunk of matcher.final()) {
                yield processedChunk;
            }
            let outputTokens = 0;
            try {
                // Reasoning tokens are billed as output, so count them alongside the
                // visible text — otherwise thinking models under-report usage entirely.
                outputTokens = await settleOnAbort(this.countTokens([{ type: "text", text: reasoningOutput + assistantText }]), requestController.signal, this.providerName);
            }
            catch (err) {
                if (isRequestAborted(err, requestController.signal)) {
                    // Same as the input count above: an abort is not a count
                    // failure — propagate it instead of reporting zero output
                    // tokens.
                    throw err;
                }
                console.error("[LmStudio] Failed to count output tokens:", err);
                outputTokens = 0;
            }
            // A stop can land in the microtask gap between the output count
            // settling and this generator resuming; do not report usage for an
            // aborted response.
            if (requestController.signal.aborted) {
                throw createAbortError(this.providerName);
            }
            yield {
                type: "usage",
                inputTokens,
                outputTokens,
            };
        }
        catch (error) {
            if (isRequestAborted(error, externalSignal)) {
                throw createAbortError("LM Studio");
            }
            throw new Error("Please check the LM Studio developer logs to debug what went wrong. You may need to load the model with a larger context length to work with Zoo Code's prompts.");
        }
        finally {
            // Cancel the in-flight SDK request if the consumer stopped iterating
            // early (break or return): the external signal may never fire in that
            // case, and only the request-local signal reaches the SDK.
            requestController.abort();
            if (externalSignal) {
                externalSignal.removeEventListener("abort", onExternalAbort);
            }
        }
    }
    getModel() {
        const models = getModelsFromCache({
            provider: providerIdentifiers.lmstudio,
            baseUrl: this.options.lmStudioBaseUrl,
        }, this);
        if (models && this.options.lmStudioModelId && models[this.options.lmStudioModelId]) {
            return {
                id: this.options.lmStudioModelId,
                info: models[this.options.lmStudioModelId],
            };
        }
        else {
            return {
                id: this.options.lmStudioModelId || "",
                info: openAiModelInfoSaneDefaults,
            };
        }
    }
    /**
     * A timeout elapsing on the merged request signal is reported as the distinct TimeoutError; a
     * caller stop as the contract AbortError. The same selection runs from the inner create catch
     * and the outer completion catch, so it lives in one helper.
     */
    toCompletionAbortError(requestSignal) {
        return isTimeoutAbort(requestSignal) ? createTimeoutError("LM Studio") : createAbortError("LM Studio");
    }
    async completePrompt(prompt, options) {
        // Fast-fail if the caller’s stop signal already fired before we started.
        throwIfAborted(options?.abortSignal);
        // Merge the external stop signal with an optional per-call timeout. A
        // timeoutMs <= 0 means "no explicit timeout" inside the util, so zero
        // never reaches the SDK as an explicit timeout.
        const requestSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs);
        try {
            // Create params object with optional draft model
            const params = {
                model: this.getModel().id,
                messages: [{ role: "user", content: prompt }],
                temperature: this.options.modelTemperature ?? LMSTUDIO_DEFAULT_TEMPERATURE,
                stream: false,
            };
            // Add draft model if speculative decoding is enabled and a draft model is specified
            if (this.options.lmStudioSpeculativeDecodingEnabled && this.options.lmStudioDraftModelId) {
                params.draft_model = this.options.lmStudioDraftModelId;
            }
            // CompletePromptOptions is not createMessage metadata (no taskId), so
            // the generic builder takes the merged signal via setOption instead of
            // setAbortSignal(metadata).
            const createOptions = new RequestConfigBuilder()
                .setOption("signal", requestSignal)
                .build();
            let response;
            try {
                response = await this.client.chat.completions.create(params, createOptions);
            }
            catch (error) {
                if (isRequestAborted(error, requestSignal)) {
                    throw this.toCompletionAbortError(requestSignal);
                }
                throw handleOpenAIError(error, this.providerName);
            }
            return response.choices[0]?.message.content || "";
        }
        catch (error) {
            if (isRequestAborted(error, requestSignal)) {
                throw this.toCompletionAbortError(requestSignal);
            }
            throw new Error("Please check the LM Studio developer logs to debug what went wrong. You may need to load the model with a larger context length to work with Zoo Code's prompts.");
        }
    }
}
//# sourceMappingURL=lm-studio.js.map