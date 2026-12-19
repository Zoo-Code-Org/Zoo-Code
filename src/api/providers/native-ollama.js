import { Ollama } from "ollama";
import { openAiModelInfoSaneDefaults, DEEP_SEEK_DEFAULT_TEMPERATURE } from "@roo-code/types";
import { BaseProvider } from "./base-provider";
import { getOllamaModels, isSecureOllamaEndpoint } from "./fetchers/ollama";
import { MODEL_CATALOG_FETCH_TIMEOUT_MS } from "./fetchers/modelCache";
import { createAbortError, hasUsableTimeout, mergeAbortSignalAndTimeout, rejectOnAbort, toSdkTimeoutMs, } from "./utils/abort-signal";
import { getLoggableOrigin } from "./utils/endpoint-origin";
import { TagMatcher } from "../../utils/tag-matcher";
function decodeOllamaImage(data) {
    // The Node Ollama SDK also treats image strings as local filenames.
    // Decode at this boundary so image data can never reach its filesystem branch.
    let bytes;
    try {
        bytes = atob(data);
    }
    catch {
        throw new Error("Invalid base64 image data for Ollama");
    }
    if (!bytes.length) {
        throw new Error("Empty image data for Ollama");
    }
    return Buffer.from(bytes, "latin1");
}
function convertToOllamaMessages(anthropicMessages) {
    const ollamaMessages = [];
    // Track tool use IDs to tool names so tool results can be sent with
    // Ollama's native "tool" role and tool_name field instead of "user".
    const toolUseIdToName = new Map();
    for (const anthropicMessage of anthropicMessages) {
        if (typeof anthropicMessage.content === "string") {
            ollamaMessages.push({
                role: anthropicMessage.role,
                content: anthropicMessage.content,
            });
        }
        else {
            if (anthropicMessage.role === "user") {
                const { nonToolMessages, toolMessages } = anthropicMessage.content.reduce((acc, part) => {
                    if (part.type === "tool_result") {
                        acc.toolMessages.push(part);
                    }
                    else if (part.type === "text" || part.type === "image") {
                        acc.nonToolMessages.push(part);
                    }
                    return acc;
                }, { nonToolMessages: [], toolMessages: [] });
                // Process tool result messages FIRST since they must follow the tool use messages.
                // Images extracted from tool results are collected here and attached to the
                // adjacent user message, because Ollama's "tool" role only supports text
                // content (content + tool_name); attaching images there can invalidate the
                // request.
                const toolResultImages = [];
                toolMessages.forEach((toolMessage) => {
                    // The Anthropic SDK allows tool results to be a string or an array of text and image blocks, enabling rich and structured content. In contrast, the Ollama SDK only supports tool results as a single string, so we map the Anthropic tool result parts into one concatenated string to maintain compatibility.
                    let content;
                    if (typeof toolMessage.content === "string") {
                        content = toolMessage.content;
                    }
                    else {
                        // Collect this result's images in a local accumulator so they
                        // cannot leak into sibling tool results, then fold them into
                        // the shared accumulator for the adjacent user message.
                        const resultImages = [];
                        content =
                            toolMessage.content
                                ?.map((part) => {
                                if (part.type === "image") {
                                    // Handle base64 images only (Anthropic SDK uses base64)
                                    if ("source" in part && part.source.type === "base64") {
                                        resultImages.push(decodeOllamaImage(part.source.data));
                                    }
                                    return "(see following user message for image)";
                                }
                                if (part.type === "text") {
                                    return part.text;
                                }
                                return "";
                            })
                                .join("\n") ?? "";
                        toolResultImages.push(...resultImages);
                    }
                    // Look up the tool name from the corresponding tool_use block.
                    // When found, use Ollama's native "tool" role with tool_name so the
                    // model can distinguish tool results from user messages. Tool messages
                    // stay text-only; images are delivered via the adjacent user message.
                    const toolName = toolUseIdToName.get(toolMessage.tool_use_id);
                    ollamaMessages.push({
                        role: toolName ? "tool" : "user",
                        tool_name: toolName,
                        content: content,
                    });
                });
                // Process non-tool messages
                if (nonToolMessages.length > 0) {
                    // Separate text and images for Ollama
                    const textContent = nonToolMessages
                        .filter((part) => part.type === "text")
                        .map((part) => part.text)
                        .join("\n");
                    const imageData = [];
                    nonToolMessages.forEach((part) => {
                        if (part.type === "image" && "source" in part && part.source.type === "base64") {
                            imageData.push(decodeOllamaImage(part.source.data));
                        }
                    });
                    // Attach images extracted from tool results to the adjacent user
                    // message, the only role that supports images in Ollama's chat API.
                    imageData.push(...toolResultImages);
                    ollamaMessages.push({
                        role: "user",
                        content: textContent,
                        images: imageData.length > 0 ? imageData : undefined,
                    });
                }
                else if (toolResultImages.length > 0) {
                    // No adjacent user message exists to carry tool-result images, so
                    // emit a dedicated user message to ensure they still reach the model.
                    ollamaMessages.push({
                        role: "user",
                        content: "",
                        images: toolResultImages,
                    });
                }
            }
            else if (anthropicMessage.role === "assistant") {
                // Assistant message conversion: only `text`, `tool_use`, and the
                // custom `reasoning`/`thinking` blocks are relevant here.
                //
                // Note on the removed `image` branch: the previous code checked
                // `block.type === "image"` and typed `nonToolMessages` as
                // `(Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[]`. This
                // was removed because:
                //   1. The Anthropic API only accepts image blocks in *user*
                //      messages — assistants cannot produce or send images, so
                //      the branch was dead code (the original comment even said
                //      "impossible as the assistant cannot send images").
                //   2. `Anthropic.ContentBlock` (the response/output union) does
                //      not include an `image` variant, so the comparison
                //      `block.type === "image"` triggered TS2367 ("this comparison
                //      appears to be unintentional because the types have no
                //      overlap").
                //   3. Image handling for *user* messages (where images are
                //      actually sent to the model) is preserved unchanged in the
                //      `anthropicMessage.role === "user"` branch above.
                const { nonToolMessages, toolMessages, reasoningText } = anthropicMessage.content.reduce((acc, part) => {
                    // `part` is typed as an Anthropic content block, but the
                    // conversation history may also carry custom `reasoning`
                    // blocks (used by non-Anthropic protocols) or Anthropic
                    // `thinking` blocks that are not part of the SDK union.
                    // Cast to the augmented union to access them while
                    // preserving type safety for the rest of the block.
                    const block = part;
                    if (block.type === "tool_use") {
                        acc.toolMessages.push(block);
                    }
                    else if (block.type === "text") {
                        acc.nonToolMessages.push(block);
                    }
                    else if (block.type === "reasoning") {
                        // Non-Anthropic protocols store reasoning as a block
                        // with a `text` field. Pass it back so Ollama can
                        // preserve thinking context across turns.
                        if (block.text.length > 0) {
                            acc.reasoningText += (acc.reasoningText ? "\n" : "") + block.text;
                        }
                    }
                    else if (block.type === "thinking") {
                        // Anthropic-protocol thinking blocks carry `thinking`.
                        if (block.thinking.length > 0) {
                            acc.reasoningText += (acc.reasoningText ? "\n" : "") + block.thinking;
                        }
                    } // assistant cannot send tool_result messages
                    return acc;
                }, { nonToolMessages: [], toolMessages: [], reasoningText: "" });
                // Process non-tool messages
                let content = "";
                if (nonToolMessages.length > 0) {
                    content = nonToolMessages.map((part) => part.text).join("\n");
                }
                // Convert tool_use blocks to Ollama tool_calls format
                const toolCalls = toolMessages.length > 0
                    ? toolMessages.map((tool) => {
                        // Track tool use ID → name so tool results can use the "tool" role
                        toolUseIdToName.set(tool.id, tool.name);
                        return {
                            function: {
                                name: tool.name,
                                arguments: tool.input,
                            },
                        };
                    })
                    : undefined;
                ollamaMessages.push({
                    role: "assistant",
                    content,
                    tool_calls: toolCalls,
                    // Round-trip prior reasoning so multi-turn thinking is preserved.
                    thinking: reasoningText || undefined,
                });
            }
        }
    }
    return ollamaMessages;
}
export class NativeOllamaHandler extends BaseProvider {
    options;
    models = {};
    warnedKeyDropped = false;
    constructor(options) {
        super();
        this.options = options;
    }
    getModelCacheScope() {
        return { urlScoped: true, keyScoped: false, authScoped: false };
    }
    async fetchModels(options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getOllamaModels(options.baseUrl, options.apiKey, ...fetchOpts);
    }
    /**
     * Creates a new Ollama client instance with the configured options.
     * Uses constructor `headers` option for API key instead of mutating config.
     * The per-request transport makes both the in-flight POST and the response
     * body cancellable; see the inline rationale.
     */
    _createOllamaClient(requestSignal) {
        const clientOptions = {
            host: this.options.ollamaBaseUrl || "http://localhost:11434",
            // Note: The ollama npm package handles timeouts internally
        };
        // Add API key if provided (for Ollama cloud or authenticated instances).
        // Use constructor `headers` option instead of mutating (request as any).config.
        // The credential is only attached when the endpoint is HTTPS or loopback;
        // sending it over plaintext HTTP to a remote host would leak it (CWE-319).
        if (this.options.ollamaApiKey) {
            if (isSecureOllamaEndpoint(clientOptions.host)) {
                clientOptions.headers = {
                    Authorization: `Bearer ${this.options.ollamaApiKey}`,
                };
            }
            else {
                // The credential is dropped to avoid leaking it over plaintext
                // HTTP (CWE-319); surface the drop so a bare 401 from an auth
                // proxy is diagnosable. Neither the key nor the raw URL is
                // logged: a base URL can embed credentials or sensitive query
                // values, so only the WHATWG origin (protocol/host:port) is
                // echoed, and an unparseable host falls back to a fixed phrase.
                // Every request builds a client, so warn once per handler.
                if (!this.warnedKeyDropped) {
                    this.warnedKeyDropped = true;
                    const endpointOrigin = getLoggableOrigin(clientOptions.host);
                    console.warn(`[NativeOllama] ollamaApiKey is set but the endpoint "${endpointOrigin}" is not https or loopback; the Authorization header is not sent (the credential would leak over plaintext). Use an https:// endpoint, or a loopback endpoint, to authenticate.`);
                }
            }
        }
        // The Ollama SDK (0.6.x) only tracks streaming iterators after the POST
        // resolves and passes no signal for stream:false requests, so client
        // .abort() alone cannot cancel an in-flight POST. The client always
        // receives a per-request transport that merges the request signal into
        // the SDK's fetch calls while preserving the SDK's own stream signal when
        // present (AbortSignal.any honors either side).
        const baseFetch = globalThis.fetch;
        clientOptions.fetch = (url, init) => {
            const signal = init?.signal ? AbortSignal.any([init.signal, requestSignal]) : requestSignal;
            return baseFetch(url, { ...init, signal });
        };
        return new Ollama(clientOptions);
    }
    /**
     * Recursively strips `additionalProperties` from a JSON schema (including
     * nested `properties` objects and `items` arrays). `additionalProperties`
     * is not part of Ollama's tool schema definition and can break tool-calling
     * templates on some models, so it must be removed at every nesting level.
     */
    stripAdditionalProperties(schema) {
        if (!schema || typeof schema !== "object") {
            return schema;
        }
        if (Array.isArray(schema)) {
            return schema.map((item) => this.stripAdditionalProperties(item));
        }
        const result = {};
        for (const [key, value] of Object.entries(schema)) {
            if (key === "additionalProperties") {
                continue;
            }
            result[key] = this.stripAdditionalProperties(value);
        }
        return result;
    }
    /**
     * Converts OpenAI-format tools to Ollama's native tool format.
     * This allows NativeOllamaHandler to use the same tool definitions
     * that are passed to OpenAI-compatible providers.
     */
    convertToolsToOllama(tools) {
        if (!tools || tools.length === 0) {
            return undefined;
        }
        return tools
            .filter((tool) => tool.type === "function")
            .map((tool) => {
            // Recursively strip additionalProperties from the parameters schema
            // (top-level and nested). This field is not part of Ollama's tool
            // schema definition and can cause issues with some models'
            // tool-calling templates.
            const rawParams = tool.function.parameters;
            const parameters = rawParams ? this.stripAdditionalProperties(rawParams) : undefined;
            return {
                type: tool.type,
                function: {
                    name: tool.function.name,
                    description: tool.function.description,
                    parameters: parameters,
                },
            };
        });
    }
    /**
     * Maps the configured reasoning effort setting to Ollama's native `think`
     * request parameter (boolean | "high" | "medium" | "low").
     *
     * Requires an explicit Ollama opt-in (`enableReasoningEffort === true`)
     * before translating `reasoningEffort`. This prevents inherited
     * `apiConfiguration.reasoningEffort` values (left over from another
     * provider) from silently emitting a `think` param when the Ollama UI
     * checkbox is unchecked.
     *
     * Returns undefined when reasoning is not explicitly enabled, leaving
     * the model/Modelfile in control (preserving prior behavior where models
     * that emit think/thought tags in content are still handled by TagMatcher).
     *
     * Note: The Ollama API itself also accepts `"max"` (see
     * https://docs.ollama.com/capabilities/thinking), but the installed
     * `ollama` SDK (v0.6.x) only types `think` as
     * `boolean | "high" | "medium" | "low"`. Until the SDK types catch up,
     * "xhigh"/"max" efforts are clamped to "high".
     *
     * - enableReasoningEffort !== true -> undefined (no think param sent)
     * - "disable" -> false (thinking off)
     * - "none" / "minimal" -> true (enable thinking with default budget)
     * - "low" / "medium" / "high" -> the matching effort level
     * - "xhigh" / "max" -> "high" (highest level the SDK currently supports)
     */
    getOllamaThinkParam() {
        // Require an explicit Ollama opt-in before mapping reasoningEffort.
        // Without this guard, a stale reasoningEffort inherited from another
        // provider config could still emit a think param when the UI checkbox
        // is unchecked.
        if (this.options.enableReasoningEffort !== true) {
            return undefined;
        }
        const effort = this.options.reasoningEffort;
        if (effort === undefined) {
            return undefined;
        }
        switch (effort) {
            case "disable":
                return false;
            case "none":
            case "minimal":
                return true;
            case "low":
                return "low";
            case "medium":
                return "medium";
            case "high":
            case "xhigh":
            case "max":
                return "high";
            default:
                return undefined;
        }
    }
    /**
     * Builds the shared chat request options (temperature, num_ctx) and the
     * conditional `think` parameter used by both `createMessage` and
     * `completePrompt`. Centralizing this avoids drift between the streaming
     * and single-shot request paths.
     *
     * Returns a tuple of `[chatOptions, thinkParam]` where `thinkParam` is
     * `undefined` when no `think` field should be sent to Ollama.
     */
    buildChatRequestOptions(useR1Format) {
        const chatOptions = {
            temperature: this.options.modelTemperature ?? (useR1Format ? DEEP_SEEK_DEFAULT_TEMPERATURE : 0),
        };
        // Only include num_ctx if explicitly set via ollamaNumCtx
        if (this.options.ollamaNumCtx !== undefined) {
            chatOptions.num_ctx = this.options.ollamaNumCtx;
        }
        const thinkParam = this.getOllamaThinkParam();
        return [chatOptions, thinkParam];
    }
    async *createMessage(systemPrompt, messages, metadata) {
        // The external abort signal drives both the per-request client and the
        // per-request transport for this request, since the Ollama SDK exposes
        // cancellation only through the client-level abort() and the fetch signal.
        const externalAbortSignal = metadata?.abortSignal;
        if (externalAbortSignal?.aborted) {
            // The request is already cancelled: reject before allocating the
            // per-request client or transport so nothing is left to clean up.
            throw createAbortError("Ollama");
        }
        const requestController = new AbortController();
        let onExternalAbort;
        try {
            // Inside the try so a constructor error gets the same handling as a
            // request error.
            const client = this._createOllamaClient(requestController.signal);
            if (externalAbortSignal) {
                onExternalAbort = () => {
                    requestController.abort();
                    client.abort();
                };
                externalAbortSignal.addEventListener("abort", onExternalAbort);
            }
            // Cancel this wait without cancelling discovery for other requests.
            // Do not start chat after this request is aborted.
            const { id: modelId } = externalAbortSignal
                ? await rejectOnAbort(this.fetchModel(externalAbortSignal), externalAbortSignal, "Ollama")
                : await this.fetchModel(undefined);
            const useR1Format = modelId.toLowerCase().includes("deepseek-r1");
            const ollamaMessages = [
                { role: "system", content: systemPrompt },
                ...convertToOllamaMessages(messages),
            ];
            const matcher = new TagMatcher(["think", "thought"], (chunk) => ({
                type: chunk.matched ? "reasoning" : "text",
                text: chunk.data,
            }));
            // Build the shared chat options and conditional think parameter.
            // Conditionally enabling Ollama's native think parameter lets
            // reasoning models (qwen3, deepseek-r1, etc.) emit thinking via
            // the dedicated message.thinking field instead of (or in addition
            // to) think/thought tags embedded in content.
            const [chatOptions, thinkParam] = this.buildChatRequestOptions(useR1Format);
            // Create the actual API request promise. The `stream: true` literal
            // is kept inline so TypeScript selects the streaming overload of
            // client.chat. The `think` parameter is spread conditionally to
            // avoid sending an explicit `think: undefined` to the runtime.
            const stream = await client.chat({
                model: modelId,
                messages: ollamaMessages,
                stream: true,
                options: chatOptions,
                tools: this.convertToolsToOllama(metadata?.tools),
                ...(thinkParam !== undefined ? { think: thinkParam } : {}),
            });
            // The POST can resolve in the same instant the abort lands (response
            // headers arrived first). In that case the iterator must be disposed
            // instead of being consumed after cancellation.
            if (externalAbortSignal?.aborted) {
                stream.abort();
                throw createAbortError("Ollama");
            }
            let totalInputTokens = 0;
            let totalOutputTokens = 0;
            // Track tool calls across chunks (Ollama may send complete tool_calls in final chunk)
            let toolCallIndex = 0;
            // Track tool call IDs for emitting end events
            const toolCallIds = [];
            try {
                for await (const chunk of stream) {
                    // Process Ollama's native thinking field. When the think
                    // parameter is enabled (or the model thinks by default),
                    // Ollama streams reasoning via message.thinking separately
                    // from message.content. Surface it as a reasoning chunk so
                    // it is rendered and preserved like other providers.
                    if (typeof chunk.message.thinking === "string" && chunk.message.thinking.length > 0) {
                        yield {
                            type: "reasoning",
                            text: chunk.message.thinking,
                        };
                    }
                    if (typeof chunk.message.content === "string" && chunk.message.content.length > 0) {
                        // Process content through matcher for reasoning detection
                        for (const matcherChunk of matcher.update(chunk.message.content)) {
                            yield matcherChunk;
                        }
                    }
                    // Handle tool calls - emit partial chunks for NativeToolCallParser compatibility
                    if (chunk.message.tool_calls && chunk.message.tool_calls.length > 0) {
                        for (const toolCall of chunk.message.tool_calls) {
                            // Generate a unique ID for this tool call
                            const toolCallId = `ollama-tool-${toolCallIndex}`;
                            toolCallIds.push(toolCallId);
                            yield {
                                type: "tool_call_partial",
                                index: toolCallIndex,
                                id: toolCallId,
                                name: toolCall.function.name,
                                arguments: JSON.stringify(toolCall.function.arguments),
                            };
                            toolCallIndex++;
                        }
                    }
                    // Handle token usage if available
                    if (chunk.eval_count !== undefined || chunk.prompt_eval_count !== undefined) {
                        if (chunk.prompt_eval_count) {
                            totalInputTokens = chunk.prompt_eval_count;
                        }
                        if (chunk.eval_count) {
                            totalOutputTokens = chunk.eval_count;
                        }
                    }
                }
                // Yield any remaining content from the matcher
                for (const chunk of matcher.final()) {
                    yield chunk;
                }
                for (const toolCallId of toolCallIds) {
                    yield {
                        type: "tool_call_end",
                        id: toolCallId,
                    };
                }
                // Yield usage information if available
                if (totalInputTokens > 0 || totalOutputTokens > 0) {
                    yield {
                        type: "usage",
                        inputTokens: totalInputTokens,
                        outputTokens: totalOutputTokens,
                    };
                }
            }
            catch (streamError) {
                // A body read aborted by the per-request transport surfaces as an
                // AbortError DOMException; keep its name unmodified (same contract
                // as the outer catch) so callers can identify cancellations.
                if (streamError instanceof Error && streamError.name === "AbortError") {
                    throw streamError;
                }
                console.error("Error processing Ollama stream:", streamError);
                throw new Error(`Ollama stream processing error: ${streamError.message || "Unknown error"}`);
            }
        }
        catch (error) {
            // Let AbortError surface unmodified so callers can identify cancellations
            // by `name === "AbortError"`; every other error keeps the historical wrap.
            if (error instanceof Error && error.name === "AbortError") {
                throw error;
            }
            // Enhance error reporting
            const statusCode = error.status || error.statusCode;
            const errorMessage = error.message || "Unknown error";
            if (error.code === "ECONNREFUSED") {
                throw new Error(`Ollama service is not running at ${this.options.ollamaBaseUrl || "http://localhost:11434"}. Please start Ollama first.`);
            }
            else if (statusCode === 404) {
                throw new Error(`Model ${this.getModel().id} not found in Ollama. Please pull the model first with: ollama pull ${this.getModel().id}`);
            }
            console.error(`Ollama API error (${statusCode || "unknown"}): ${errorMessage}`);
            throw error;
        }
        finally {
            // Detach the external-signal listener so it cannot outlive this request,
            // including when model discovery rejects before the chat request starts.
            if (onExternalAbort && externalAbortSignal) {
                externalAbortSignal.removeEventListener("abort", onExternalAbort);
            }
            // A consumer that stops iterating early (break/return) would otherwise
            // leave the in-flight response body open, and when metadata.abortSignal
            // is undefined no abort bridge exists at all. The per-request controller
            // drives the injected fetch transport, so aborting it here releases the
            // body; after normal completion the abort is a no-op.
            requestController.abort();
        }
    }
    /**
     * Share one bounded catalog load. Each signal cancels only its caller's wait.
     * Empty and failed loads remain retryable; a populated catalog is reused.
     */
    async fetchModel(signal) {
        await this.ensureCatalogLoaded(async () => {
            // The shared fetch owns its timeout, independent of request cancellation.
            const fetchSignal = AbortSignal.timeout(MODEL_CATALOG_FETCH_TIMEOUT_MS);
            this.models = await getOllamaModels(this.options.ollamaBaseUrl, this.options.ollamaApiKey, {
                signal: fetchSignal,
            });
            return Object.keys(this.models).length > 0;
        }, signal);
        return this.getModel();
    }
    async ensureModelFetched(signal) {
        await this.fetchModel(signal);
    }
    getModel() {
        const modelId = this.options.ollamaModelId || "";
        return {
            id: modelId,
            info: this.models[modelId] || openAiModelInfoSaneDefaults,
        };
    }
    async completePrompt(prompt, options) {
        // Ollama native client cancellation calls client.abort(), so any request with
        // cancellation behavior must use a dedicated client instance to avoid aborting
        // unrelated requests sharing a provider-level client. The Ollama SDK has no
        // per-call signal, so every request uses a per-request client. The
        // per-request controller drives the abortable transport injected into the
        // client, so the in-flight POST itself is cancellable.
        const requestController = new AbortController();
        let timeoutId;
        let onAbort;
        const abortSignal = options?.abortSignal;
        try {
            // Inside the try so a constructor error gets the same wrap as a
            // request error.
            const client = this._createOllamaClient(requestController.signal);
            // Handle timeoutMs if provided (the client exists, so the timer can
            // abort both the per-request transport and the client)
            const timeoutMs = options?.timeoutMs;
            if (hasUsableTimeout(timeoutMs)) {
                // toSdkTimeoutMs rounds up and caps the delay (Node clamps larger
                // values to 1 ms), matching mergeAbortSignalAndTimeout.
                timeoutId = setTimeout(() => {
                    requestController.abort();
                    client.abort();
                }, toSdkTimeoutMs(timeoutMs));
            }
            // Propagate abortSignal into the per-request client via client.abort()
            // and the per-request transport. Set this up before fetchModel() so an
            // already-aborted signal (or one that aborts during the model-list
            // fetch) is honored before the request proceeds.
            if (abortSignal) {
                if (abortSignal.aborted) {
                    requestController.abort();
                    client.abort();
                    throw createAbortError("Ollama");
                }
                else {
                    onAbort = () => {
                        requestController.abort();
                        client.abort();
                        // The per-request timeout is cleared by the finally block when this prompt
                        // settles; an external abort always settles it promptly (the discovery race
                        // or the injected transport rejects), so no timer clear is needed here.
                    };
                    abortSignal.addEventListener("abort", onAbort, { once: true });
                }
            }
            // The request deadline cancels this wait. Shared discovery keeps its
            // own timeout so other requests can still use the result.
            const discoverySignal = mergeAbortSignalAndTimeout(requestController.signal, options?.timeoutMs);
            // mergeAbortSignalAndTimeout yields undefined when neither an external
            // signal nor a positive timeout applies; no race is needed then.
            const { id: modelId } = discoverySignal
                ? await rejectOnAbort(this.fetchModel(discoverySignal), discoverySignal, "Ollama")
                : await this.fetchModel(discoverySignal);
            const useR1Format = modelId.toLowerCase().includes("deepseek-r1");
            // Reuse the shared request-option builder so single-shot
            // completions respect the same reasoning configuration as the
            // streaming path.
            const [chatOptions, thinkParam] = this.buildChatRequestOptions(useR1Format);
            const response = await client.chat({
                model: modelId,
                messages: [{ role: "user", content: prompt }],
                stream: false,
                options: chatOptions,
                ...(thinkParam !== undefined ? { think: thinkParam } : {}),
            });
            return response.message?.content || "";
        }
        catch (error) {
            // Let AbortError surface unmodified so callers can identify cancellations
            // by `name === "AbortError"`; every other error keeps the historical wrap.
            if (error instanceof Error && error.name !== "AbortError") {
                throw new Error(`Ollama completion error: ${error.message}`);
            }
            throw error;
        }
        finally {
            clearTimeout(timeoutId);
            if (onAbort && abortSignal) {
                abortSignal.removeEventListener("abort", onAbort);
            }
        }
    }
}
//# sourceMappingURL=native-ollama.js.map