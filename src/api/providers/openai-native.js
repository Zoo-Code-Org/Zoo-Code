import * as os from "os";
import { createHash } from "crypto";
import { v7 as uuidv7 } from "uuid";
import OpenAI from "openai";
import { Package } from "../../shared/package";
import { openAiNativeDefaultModelId, openAiNativeModels, OPENAI_NATIVE_DEFAULT_TEMPERATURE, OpenAiServiceTier, SERVICE_TIER_KEY, ApiProviderError, CACHE_WRITE_MULTIPLIER_1H, CACHE_WRITE_MULTIPLIER_12H, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { calculateApiCostOpenAI } from "../../shared/cost";
import { getModelParams } from "../transform/model-params";
import { BaseProvider } from "./base-provider";
import { unwrapWithRateLimitHeaders } from "./utils/rate-limit-tracker";
import { NOT_PROVIDED } from "./constants";
import { isMcpTool } from "../../utils/mcp-name";
import { sanitizeOpenAiCallId } from "../../utils/tool-id";
import { createAbortError, isRequestAborted, mergeAbortSignalAndTimeout } from "./utils/abort-signal";
import { createTimeoutError, getRequestTimeoutMs } from "./utils/request-timeout";
import { getNumericHttpStatus, hasNumericHttpStatus } from "./utils/error-handler";
/**
 * OpenAI caps `prompt_cache_key` at 64 characters; longer values are rejected with a 400.
 * Task ids are uuidv7 today (36 chars), so this is a guard rather than a routine truncation.
 */
const PROMPT_CACHE_KEY_MAX_LENGTH = 64;
function normalizeResponseServiceTier(tier) {
    // Fast responses use the catalog's priority rates, including long-context pricing.
    if (tier === "fast")
        return OpenAiServiceTier.Priority;
    if (tier === OpenAiServiceTier.Default || tier === OpenAiServiceTier.Flex || tier === OpenAiServiceTier.Priority) {
        return tier;
    }
    return undefined;
}
export class OpenAiNativeHandler extends BaseProvider {
    options;
    client;
    providerName = "OpenAI Native";
    // Session ID for request tracking (persists for the lifetime of the handler)
    sessionId;
    /**
     * Some Responses streams emit tool-call argument deltas without stable call id/name.
     * Track the last observed tool identity from output_item events so we can still
     * emit `tool_call_partial` chunks (tool-call-only streams).
     */
    pendingToolCallId;
    pendingToolCallName;
    // Tracks whether this response already emitted text to avoid duplicate done-event rendering.
    sawTextOutputInCurrentResponse = false;
    // Tracks whether text arrived through delta events so content_part events can be treated as fallback-only.
    sawTextDeltaInCurrentResponse = false;
    // Tracks tool call IDs emitted via streaming partial events to prevent done-event duplicates.
    streamedToolCallIds = new Set();
    // Resolved service tier from Responses API (actual tier used by OpenAI)
    lastServiceTier;
    // Complete response output array (includes reasoning items with encrypted_content)
    lastResponseOutput;
    // Last top-level response id from Responses API (for troubleshooting)
    lastResponseId;
    // Abort controller for cancelling ongoing requests
    abortController;
    // Event types handled by the shared event processor to avoid duplication
    coreHandledEventTypes = new Set([
        "response.text.delta",
        "response.output_text.delta",
        "response.text.done",
        "response.output_text.done",
        "response.content_part.added",
        "response.content_part.done",
        "response.reasoning.delta",
        "response.reasoning_text.delta",
        "response.reasoning_summary.delta",
        "response.reasoning_summary_text.delta",
        "response.refusal.delta",
        "response.output_item.added",
        "response.output_item.done",
        "response.done",
        "response.completed",
        "response.tool_call_arguments.delta",
        "response.function_call_arguments.delta",
        "response.tool_call_arguments.done",
        "response.function_call_arguments.done",
    ]);
    constructor(options) {
        super();
        this.options = options;
        // Generate a session ID for request tracking
        this.sessionId = uuidv7();
        // Default to including reasoning.summary: "auto" for models that support Responses API
        // reasoning summaries unless explicitly disabled.
        if (this.options.enableResponsesReasoningSummary === undefined) {
            this.options.enableResponsesReasoningSummary = true;
        }
        const apiKey = this.options.openAiNativeApiKey ?? NOT_PROVIDED;
        // Include originator and User-Agent headers for API tracking and debugging.
        // Cache affinity rides on the body `prompt_cache_key`, not on a header: OpenAI documents
        // the `session_id` header as ignored on the public Responses API, and underscore header
        // names are rejected outright by hardened gateways (Envoy/nginx `underscores_in_headers`).
        const userAgent = `zoo-code/${Package.version} (${os.platform()} ${os.release()}; ${os.arch()}) node/${process.version.slice(1)}`;
        this.client = new OpenAI({
            baseURL: this.options.openAiNativeBaseUrl || undefined,
            apiKey,
            defaultHeaders: {
                originator: "zoo-code",
                "User-Agent": userAgent,
            },
            timeout: this.timeoutMs,
        });
    }
    normalizeUsage(usage, model) {
        if (!usage)
            return undefined;
        // Prefer detailed shapes when available (Responses API)
        const inputDetails = usage.input_tokens_details ?? usage.prompt_tokens_details;
        // Extract cache information from details with better readability
        const hasCachedTokens = typeof inputDetails?.cached_tokens === "number";
        const hasCacheMissTokens = typeof inputDetails?.cache_miss_tokens === "number";
        const cachedFromDetails = hasCachedTokens ? inputDetails.cached_tokens : 0;
        const missFromDetails = hasCacheMissTokens ? inputDetails.cache_miss_tokens : 0;
        const writesFromDetails = typeof inputDetails?.cache_write_tokens === "number" ? inputDetails.cache_write_tokens : 0;
        // The Responses API splits cache writes by TTL class under
        // `input_tokens_details.cache_write_tokens_details`. The installed SDK types
        // (openai@5.23.2) do not declare it yet, so it is read defensively; the
        // fields are a decomposition of `cache_write_tokens`, not an addition.
        const writeDetails = inputDetails?.cache_write_tokens_details;
        const writes12hFromDetails = typeof writeDetails?.ttl_12h_tokens === "number" ? writeDetails.ttl_12h_tokens : 0;
        // If total input tokens are missing but we have details, derive from them
        let totalInputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
        if (totalInputTokens === 0 &&
            inputDetails &&
            (cachedFromDetails > 0 || missFromDetails > 0 || writesFromDetails > 0)) {
            totalInputTokens = cachedFromDetails + missFromDetails + writesFromDetails;
        }
        const totalOutputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
        // Note: missFromDetails is NOT used as fallback for cache writes
        // Cache miss tokens represent tokens that weren't found in cache (part of input)
        // Cache write tokens represent tokens being written to cache for future use
        const cacheWriteTokens = usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? writesFromDetails;
        const cacheReadTokens = usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_tokens ?? cachedFromDetails ?? 0;
        // Clamp the 12h subset to the write total so a malformed response cannot bill
        // more 12h tokens than were written at all. The lower clamp matters too: a
        // negative `ttl_12h_tokens` from a misbehaving gateway would otherwise reach the
        // Task accumulator and the webview as a negative count.
        const cacheWrite12hTokens = Math.max(0, Math.min(writes12hFromDetails, cacheWriteTokens));
        // Resolve effective tier: prefer actual tier from response; otherwise requested tier
        const effectiveTier = this.lastServiceTier || this.options.openAiNativeServiceTier || undefined;
        const effectiveInfo = this.applyServiceTierPricing(model.info, effectiveTier);
        // Pass total input tokens directly to calculateApiCostOpenAI
        // The function handles subtracting both cache reads and writes internally
        const { totalCost } = calculateApiCostOpenAI(effectiveInfo, totalInputTokens, totalOutputTokens, cacheWriteTokens, cacheReadTokens, effectiveTier, undefined, cacheWrite12hTokens);
        const reasoningTokens = typeof usage.output_tokens_details?.reasoning_tokens === "number"
            ? usage.output_tokens_details.reasoning_tokens
            : undefined;
        const out = {
            type: "usage",
            // Keep inputTokens as TOTAL input to preserve correct context length
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            cacheWriteTokens,
            cacheWrite12hTokens: cacheWrite12hTokens || undefined,
            cacheReadTokens,
            ...(typeof reasoningTokens === "number" ? { reasoningTokens } : {}),
            totalCost,
        };
        return out;
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const model = this.getModel();
        // Use Responses API for ALL models
        yield* this.handleResponsesApiMessage(model, systemPrompt, messages, metadata);
    }
    async *handleResponsesApiMessage(model, systemPrompt, messages, metadata) {
        // Reset resolved tier for this request; will be set from response if present
        this.lastServiceTier = undefined;
        // Reset output array to capture current response output items
        this.lastResponseOutput = undefined;
        // Reset last response id for this request
        this.lastResponseId = undefined;
        // Reset pending tool identity for this request
        this.pendingToolCallId = undefined;
        this.pendingToolCallName = undefined;
        this.sawTextOutputInCurrentResponse = false;
        this.sawTextDeltaInCurrentResponse = false;
        this.streamedToolCallIds.clear();
        // Use Responses API for ALL models
        const { verbosity } = this.getModel();
        // Resolve reasoning effort for models that support it
        const reasoningEffort = this.getReasoningEffort(model, metadata);
        // Format full conversation (messages already include reasoning items from API history)
        const formattedInput = this.formatFullConversation(systemPrompt, messages);
        // Build request body
        const requestBody = this.buildRequestBody(model, formattedInput, systemPrompt, verbosity, reasoningEffort, metadata);
        // Make the request (pass systemPrompt and messages for potential retry)
        yield* this.executeRequest(requestBody, model, metadata, systemPrompt, messages);
    }
    buildRequestBody(model, formattedInput, systemPrompt, verbosity, reasoningEffort, metadata) {
        // Ensure all properties are in the required array for OpenAI's strict mode
        // This recursively processes nested objects and array items
        const ensureAllRequired = (schema) => {
            if (!schema || typeof schema !== "object" || schema.type !== "object") {
                return schema;
            }
            const result = { ...schema };
            // OpenAI Responses API requires additionalProperties: false on all object schemas
            // Only add if not already set to false (to avoid unnecessary mutations)
            if (result.additionalProperties !== false) {
                result.additionalProperties = false;
            }
            if (result.properties) {
                const allKeys = Object.keys(result.properties);
                result.required = allKeys;
                // Recursively process nested objects
                const newProps = { ...result.properties };
                for (const key of allKeys) {
                    const prop = newProps[key];
                    if (prop.type === "object") {
                        newProps[key] = ensureAllRequired(prop);
                    }
                    else if (prop.type === "array" && prop.items?.type === "object") {
                        newProps[key] = {
                            ...prop,
                            items: ensureAllRequired(prop.items),
                        };
                    }
                }
                result.properties = newProps;
            }
            return result;
        };
        // Adds additionalProperties: false to all object schemas recursively
        // without modifying required array. Used for MCP tools with strict: false
        // to comply with OpenAI Responses API requirements.
        const ensureAdditionalPropertiesFalse = (schema) => {
            if (!schema || typeof schema !== "object" || schema.type !== "object") {
                return schema;
            }
            const result = { ...schema };
            // OpenAI Responses API requires additionalProperties: false on all object schemas
            // Only add if not already set to false (to avoid unnecessary mutations)
            if (result.additionalProperties !== false) {
                result.additionalProperties = false;
            }
            if (result.properties) {
                // Recursively process nested objects
                const newProps = { ...result.properties };
                for (const key of Object.keys(result.properties)) {
                    const prop = newProps[key];
                    if (prop && prop.type === "object") {
                        newProps[key] = ensureAdditionalPropertiesFalse(prop);
                    }
                    else if (prop && prop.type === "array" && prop.items?.type === "object") {
                        newProps[key] = {
                            ...prop,
                            items: ensureAdditionalPropertiesFalse(prop.items),
                        };
                    }
                }
                result.properties = newProps;
            }
            return result;
        };
        // Validate requested tier against model support; if not supported, omit.
        const serviceTier = this.getAllowedServiceTier(model);
        // Decide whether to enable extended prompt cache retention for this request
        const promptCacheRetention = this.getPromptCacheRetention(model);
        // Cache routing affinity: a stable, task-scoped key lets OpenAI route every turn of the
        // same task to the machine holding its cached prefix.
        const promptCacheKey = this.getPromptCacheKey(model, metadata);
        const body = {
            model: this.getOutboundModelId(model),
            input: formattedInput,
            stream: true,
            // Always use stateless operation with encrypted reasoning
            store: false,
            // Always include instructions (system prompt) for Responses API.
            // Unlike Chat Completions, system/developer roles in input have no special semantics here.
            // The official way to set system behavior is the top-level `instructions` field.
            instructions: systemPrompt,
            // Only include encrypted reasoning content when reasoning effort is set
            ...(reasoningEffort ? { include: ["reasoning.encrypted_content"] } : {}),
            ...(reasoningEffort
                ? {
                    reasoning: {
                        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
                        ...(this.options.enableResponsesReasoningSummary ? { summary: "auto" } : {}),
                    },
                }
                : {}),
            // Only include temperature if the model supports it
            ...(model.info.supportsTemperature !== false && {
                temperature: this.options.modelTemperature ?? OPENAI_NATIVE_DEFAULT_TEMPERATURE,
            }),
            // Explicitly include the calculated max output tokens.
            // Use the per-request reserved output computed by Roo (params.maxTokens from getModelParams).
            ...(model.maxTokens ? { max_output_tokens: model.maxTokens } : {}),
            // Include tier when selected and supported by the model, or when explicitly "default"
            ...(serviceTier && { [SERVICE_TIER_KEY]: serviceTier }),
            // Enable extended prompt cache retention for models that support it.
            // This uses the OpenAI Responses API `prompt_cache_retention` parameter.
            ...(promptCacheRetention ? { prompt_cache_retention: promptCacheRetention } : {}),
            // Cache routing affinity key (body field, not the inert `session_id` header).
            ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
            tools: (metadata?.tools ?? [])
                .filter((tool) => tool.type === "function")
                .map((tool) => {
                // MCP tools use the 'mcp--' prefix - disable strict mode for them
                // to preserve optional parameters from the MCP server schema
                // But we still need to add additionalProperties: false for OpenAI Responses API
                const isMcp = isMcpTool(tool.function.name);
                return {
                    type: "function",
                    name: tool.function.name,
                    description: tool.function.description,
                    parameters: isMcp
                        ? ensureAdditionalPropertiesFalse(tool.function.parameters)
                        : ensureAllRequired(tool.function.parameters),
                    strict: !isMcp,
                };
            }),
            tool_choice: metadata?.tool_choice,
            parallel_tool_calls: metadata?.parallelToolCalls ?? true,
        };
        // Include text.verbosity only when the model explicitly supports it
        if (model.info.supportsVerbosity === true) {
            body.text = { verbosity: (verbosity || "medium") };
        }
        return body;
    }
    /**
     * Bridges an external abort signal (e.g. task cancellation) onto a request-local
     * controller using the Bedrock pattern: a pre-aborted signal aborts the controller
     * immediately and registers no listener; otherwise a once-only listener forwards
     * the abort. Returns a cleanup function that detaches the listener (or undefined
     * when no listener was registered) so the caller can release it in its finally
     * block and a late abort can never reach a later request's controller.
     */
    attachExternalAbort(externalAbortSignal, requestController) {
        if (!externalAbortSignal) {
            return undefined;
        }
        if (externalAbortSignal.aborted) {
            requestController.abort();
            return undefined;
        }
        const abortListener = () => requestController.abort();
        externalAbortSignal.addEventListener("abort", abortListener, { once: true });
        return () => {
            externalAbortSignal.removeEventListener("abort", abortListener);
        };
    }
    /**
     * Streams a Responses API request through the official OpenAI SDK.
     *
     * The task's external abort signal is bridged onto a request-local
     * controller; the shared this.abortController field only exposes that
     * controller so the stop-button path can observe it. If the SDK path
     * fails, the request is retried once through the manual SSE fallback
     * (makeResponsesApiRequest) — except when the SDK error is the cancellation
     * itself (recognized from the error alone via isRequestAborted while this
     * request's controller is aborted): native AbortErrors are rethrown as-is
     * and other recognized SDK abort errors are normalized to the contract
     * AbortError, so a cancelled request never triggers a second POST.
     *
     * @param requestBody - The serialized Responses API request body
     * @param model - The resolved model configuration
     * @param metadata - Per-request metadata (external abortSignal, taskId, ...)
     * @param systemPrompt - Optional system prompt forwarded to the fallback path
     * @param messages - Optional message history forwarded to the fallback path
     */
    async *executeRequest(requestBody, model, metadata, systemPrompt, messages) {
        // Create a request-local AbortController for cancellation. The field is still
        // assigned so the finally can tell which request still owns it, but all bridging
        // below captures the local reference so a late abort from an earlier request can
        // never reach a later request's controller. The field is not a cancellation
        // entry point and is not how a stop is delivered: the only reads of it in this
        // file are the two ownership checks in the finallys, and a cancellation arrives
        // from the caller's signal, bridged by attachExternalAbort below.
        const requestController = new AbortController();
        this.abortController = requestController;
        // Bridge the external abort signal onto the request controller; the returned
        // cleanup detaches the listener in the finally block so a late abort from this
        // request cannot cancel a later request's controller.
        const detach = this.attachExternalAbort(metadata?.abortSignal, requestController);
        // Build per-request headers for API tracking and debugging
        const userAgent = `zoo-code/${Package.version} (${os.platform()} ${os.release()}; ${os.arch()}) node/${process.version.slice(1)}`;
        const requestHeaders = {
            originator: "zoo-code",
            "User-Agent": userAgent,
        };
        try {
            // Use the official SDK with per-request headers
            const stream = (await unwrapWithRateLimitHeaders(this.providerName, this.client.responses.create(requestBody, {
                signal: requestController.signal,
                headers: requestHeaders,
            })));
            if (typeof stream[Symbol.asyncIterator] !== "function") {
                throw new Error("OpenAI SDK did not return an AsyncIterable for Responses API streaming. Falling back to SSE.");
            }
            for await (const event of stream) {
                // An abort observed mid-stream must hand back the contract AbortError instead of
                // resolving with a partial stream: cancellation is identified through an error named
                // "AbortError", the same way the inner loop and the SSE fallback path in this file do.
                if (requestController.signal.aborted) {
                    throw createAbortError(this.providerName);
                }
                for await (const outChunk of this.processEvent(event, model)) {
                    yield outChunk;
                }
            }
            // The resolved openai SDK swallows the abort inside its iterator and returns
            // normally, so a cancellation that lands while it awaits the next event never runs
            // the in-loop check. Report the contract AbortError for that path too, otherwise
            // createMessage resolves with a partial stream.
            if (requestController.signal.aborted) {
                throw createAbortError(this.providerName);
            }
        }
        catch (sdkErr) {
            // If this request's own controller aborted and the SDK error is the
            // cancellation itself — classified from the error alone via
            // isRequestAborted, never from the signal, so a terminal SDK error
            // that merely races the abort is not reclassified — surface it as
            // the contract AbortError instead of entering the fallback path for
            // a request the caller already cancelled: native AbortErrors are
            // rethrown as-is, other recognized SDK abort errors are normalized.
            // Other SDK failures (including a pre-aborted signal hitting a broken
            // SDK) still take the fallback, whose own aborted fetch surfaces the
            // AbortError.
            if (requestController.signal.aborted && isRequestAborted(sdkErr)) {
                if (sdkErr instanceof Error && sdkErr.name === "AbortError") {
                    throw sdkErr;
                }
                throw createAbortError(this.providerName);
            }
            // A cancelled request must not start fallback work: the fallback fetch would carry an
            // already-aborted signal, so it can only issue a second POST nobody is waiting for.
            // A terminal SDK failure that merely raced the abort keeps its numeric HTTP status
            // (retry, backoff and the UI read it); a status-less failure surfaces as the contract
            // cancellation instead.
            if (requestController.signal.aborted) {
                if (hasNumericHttpStatus(sdkErr)) {
                    // Capture once before propagating the original error object, mirroring
                    // the fallback path's ordering: a 401/429/5xx that raced the abort must be
                    // visible in provider telemetry, and capturing must not rewrite or
                    // replace the propagated error.
                    const failedModel = this.getModel();
                    // The provider's own error text stays out of telemetry: a 400 body can echo
                    // request content (an email address, a prompt fragment), and the telemetry
                    // client sends error.message straight to PostHog, so this path reports a fixed
                    // message plus the numeric status in errorCode, which the client turns into a
                    // structured property. The propagated object still carries the provider text.
                    // Telemetry must not decide what the caller receives: an uninitialized singleton
                    // getter or a throwing client would otherwise replace the SDK error below
                    // and discard the numeric status its retry reads, so the capture is
                    // contained here.
                    try {
                        TelemetryService.instance.captureException(new ApiProviderError(`${this.providerName} createMessage request failed with a status-bearing error after the caller aborted`, this.providerName, failedModel.id, "createMessage", getNumericHttpStatus(sdkErr)));
                    }
                    catch {
                        // Discarded on purpose: the capture is best-effort and the propagated
                        // sdkErr is the caller's contract.
                    }
                    throw sdkErr;
                }
                throw createAbortError(this.providerName);
            }
            // For errors, fallback to manual SSE via fetch
            // The failed attempt's tier must not affect the fallback response's pricing.
            this.lastServiceTier = undefined;
            yield* this.makeResponsesApiRequest(requestBody, model, metadata, systemPrompt, messages);
        }
        finally {
            // Detach the bridging listener so a late abort from this request cannot
            // cancel a later request's controller.
            detach?.();
            // Only clear the field if this request still owns it (the fallback path may
            // have installed its own controller, which it clears itself).
            if (this.abortController === requestController) {
                this.abortController = undefined;
            }
        }
    }
    formatFullConversation(_systemPrompt, messages) {
        // Format the entire conversation history for the Responses API using structured format
        // The Responses API (like Realtime API) accepts a list of items, which can be messages, function calls, or function call outputs.
        const formattedInput = [];
        // Do NOT embed the system prompt as a developer message in the Responses API input.
        // The Responses API treats roles as free-form; use the top-level `instructions` field instead.
        // Process each message
        for (const message of messages) {
            // Check if this is a reasoning item (already formatted in API history)
            if (message.type === "reasoning") {
                // Pass through reasoning items as-is
                formattedInput.push(message);
                continue;
            }
            if (message.role === "user") {
                const content = [];
                const toolResults = [];
                if (typeof message.content === "string") {
                    content.push({ type: "input_text", text: message.content });
                }
                else if (Array.isArray(message.content)) {
                    for (const block of message.content) {
                        if (block.type === "text") {
                            content.push({ type: "input_text", text: block.text });
                        }
                        else if (block.type === "image") {
                            const image = block;
                            if (image.source.type === "base64") {
                                const imageUrl = `data:${image.source.media_type};base64,${image.source.data}`;
                                content.push({ type: "input_image", image_url: imageUrl });
                            }
                        }
                        else if (block.type === "tool_result") {
                            // Map Anthropic tool_result to Responses API function_call_output item
                            const result = typeof block.content === "string"
                                ? block.content
                                : block.content?.map((c) => (c.type === "text" ? c.text : "")).join("") || "";
                            toolResults.push({
                                type: "function_call_output",
                                // Sanitize and truncate call_id to fit OpenAI's 64-char limit
                                call_id: sanitizeOpenAiCallId(block.tool_use_id),
                                output: result,
                            });
                        }
                    }
                }
                // Add user message first
                if (content.length > 0) {
                    formattedInput.push({ role: "user", content });
                }
                // Add tool results as separate items
                if (toolResults.length > 0) {
                    formattedInput.push(...toolResults);
                }
            }
            else if (message.role === "assistant") {
                const content = [];
                const toolCalls = [];
                if (typeof message.content === "string") {
                    content.push({ type: "output_text", text: message.content });
                }
                else if (Array.isArray(message.content)) {
                    for (const block of message.content) {
                        if (block.type === "text") {
                            content.push({ type: "output_text", text: block.text });
                        }
                        else if (block.type === "tool_use") {
                            // Map Anthropic tool_use to Responses API function_call item
                            toolCalls.push({
                                type: "function_call",
                                // Sanitize and truncate call_id to fit OpenAI's 64-char limit
                                call_id: sanitizeOpenAiCallId(block.id),
                                name: block.name,
                                arguments: JSON.stringify(block.input),
                            });
                        }
                    }
                }
                // Add assistant message if it has content
                if (content.length > 0) {
                    formattedInput.push({ role: "assistant", content });
                }
                // Add tool calls as separate items
                if (toolCalls.length > 0) {
                    formattedInput.push(...toolCalls);
                }
            }
        }
        return formattedInput;
    }
    /**
     * Fallback streaming path: POSTs the Responses API request with fetch and
     * streams the raw SSE body.
     *
     * Used when the SDK path is unavailable or fails. Like executeRequest, the
     * external abort signal is bridged onto a request-local controller so an
     * overlapping request can never cancel this one; the bridging listener is
     * detached in the finally block and abort errors are rethrown as-is so
     * callers can identify cancellations. systemPrompt and messages are
     * retained for signature compatibility with the SDK path.
     *
     * @param requestBody - The serialized Responses API request body
     * @param model - The resolved model configuration
     * @param metadata - Per-request metadata (external abortSignal, taskId, ...)
     * @param systemPrompt - Unused; retained for signature compatibility
     * @param messages - Unused; retained for signature compatibility
     */
    async *makeResponsesApiRequest(requestBody, model, 
    // Named (not `_metadata`): this path bridges metadata.abortSignal onto the
    // request-local controller below, so the parameter is a live input here.
    metadata, _systemPrompt, _messages) {
        const apiKey = this.options.openAiNativeApiKey ?? NOT_PROVIDED;
        const baseUrl = this.options.openAiNativeBaseUrl || "https://api.openai.com";
        const url = `${baseUrl}/v1/responses`;
        // Create a request-local AbortController for cancellation. The field is still
        // assigned for the ownership check in the finally below, but the bridging
        // listener captures the local reference so a late abort from an earlier request
        // can never reach a later request's controller. Cancellation arrives through
        // the caller's signal via attachExternalAbort; nothing aborts a request by
        // reading this field.
        const requestController = new AbortController();
        this.abortController = requestController;
        // Bridge the external abort signal onto the request controller; the returned
        // cleanup detaches the listener in the finally block so a late abort from this
        // request cannot cancel a later request's controller.
        const detach = this.attachExternalAbort(metadata?.abortSignal, requestController);
        // Build per-request headers for API tracking and debugging
        const userAgent = `zoo-code/${Package.version} (${os.platform()} ${os.release()}; ${os.arch()}) node/${process.version.slice(1)}`;
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                    originator: "zoo-code",
                    "User-Agent": userAgent,
                },
                body: JSON.stringify(requestBody),
                signal: requestController.signal,
            });
            if (!response.ok) {
                // The status is already in hand, so a body read that fails must not lose it:
                // retry, backoff and the UI read the numeric status, not the message text. A
                // cancelled read is the other case: it keeps surfacing as the contract
                // AbortError through the catch below. A failed-but-not-cancelled read keeps the
                // status by carrying on with the reason as the body text, which the parse below
                // turns into error details so the friendly status message and the
                // status-carrying throw at the end of this block still apply.
                let errorText;
                try {
                    errorText = await response.text();
                }
                catch (bodyReadError) {
                    if (bodyReadError instanceof Error && bodyReadError.name === "AbortError") {
                        throw bodyReadError;
                    }
                    const reason = bodyReadError instanceof Error ? bodyReadError.message : String(bodyReadError);
                    errorText = `the error response body could not be read (${reason})`;
                }
                let errorMessage = `OpenAI Responses API request failed (${response.status})`;
                let errorDetails = "";
                // Try to parse error as JSON for better error messages
                try {
                    const errorJson = JSON.parse(errorText);
                    if (errorJson.error?.message) {
                        errorDetails = errorJson.error.message;
                    }
                    else if (errorJson.message) {
                        errorDetails = errorJson.message;
                    }
                    else {
                        errorDetails = errorText;
                    }
                }
                catch {
                    // If not JSON, use the raw text
                    errorDetails = errorText;
                }
                // Provide user-friendly error messages based on status code
                switch (response.status) {
                    case 400:
                        errorMessage = "Invalid request to Responses API. Please check your input parameters.";
                        break;
                    case 401:
                        errorMessage = "Authentication failed. Please check your OpenAI API key.";
                        break;
                    case 403:
                        errorMessage = "Access denied. Your API key may not have access to this endpoint.";
                        break;
                    case 404:
                        errorMessage =
                            "Responses API endpoint not found. The endpoint may not be available yet or requires a different configuration.";
                        break;
                    case 429:
                        errorMessage = "Rate limit exceeded. Please try again later.";
                        break;
                    case 500:
                    case 502:
                    case 503:
                        errorMessage = "OpenAI service error. Please try again later.";
                        break;
                    default:
                        errorMessage = `Responses API error (${response.status})`;
                }
                // Append details if available
                if (errorDetails) {
                    errorMessage += ` - ${errorDetails}`;
                }
                // A synthesized non-2xx failure must carry the numeric status too:
                // retry, backoff and the UI read the status, not the message text, and the
                // catch below captures it once before rethrowing it unchanged.
                throw Object.assign(new Error(errorMessage), { status: response.status });
            }
            if (!response.body) {
                throw new Error("Responses API error: No response body");
            }
            // Handle streaming response
            yield* this.handleStreamResponse(response.body, model, requestController);
        }
        catch (error) {
            // Re-throw abort errors as-is so callers can identify cancellations
            if (error instanceof Error && error.name === "AbortError") {
                throw error;
            }
            const model = this.getModel();
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "createMessage");
            TelemetryService.instance.captureException(apiError);
            // A status-carrying API failure keeps its own identity: wrapping it
            // would drop the numeric status that retry, backoff and the UI read.
            // Report it first (above) so a 401/429/5xx raised while reading the
            // SSE body is still captured once, then rethrow it unchanged.
            if (hasNumericHttpStatus(error)) {
                throw error;
            }
            if (error instanceof Error) {
                // Re-throw with the original error message if it's already formatted
                if (error.message.includes("Responses API")) {
                    throw error;
                }
                // Otherwise, wrap it with context
                throw new Error(`Failed to connect to Responses API: ${error.message}`);
            }
            // Handle non-Error objects
            throw new Error(`Unexpected error connecting to Responses API`);
        }
        finally {
            // Detach the bridging listener so a late abort from this request cannot
            // cancel a later request's controller.
            detach?.();
            if (this.abortController === requestController) {
                this.abortController = undefined;
            }
        }
    }
    /**
     * Handles the streaming response from the Responses API.
     *
     * This function iterates through the Server-Sent Events (SSE) stream, parses each event,
     * and yields structured data chunks (`ApiStream`). It handles a wide variety of event types,
     * including text deltas, reasoning, usage data, and various status/tool events.
     *
     * The loop only reacts to the request-local requestController (never the shared
     * this.abortController field), so overlapping requests can only cancel
     * themselves. When it aborts (external abort or request timeout), a stream
     * error is surfaced as the contract AbortError instead of being wrapped, so a
     * cancellation is never misreported as a provider error and is not captured
     * twice. On any early exit the body reader is cancelled before the lock is
     * released so the underlying socket is torn down.
     *
     * @param requestController - The request-local controller for this stream
     */
    async *handleStreamResponse(body, model, requestController) {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let hasContent = false;
        try {
            while (true) {
                // Check if THIS request's own controller was aborted. The shared
                // this.abortController field must not gate the loop: with overlapping
                // requests it reflects the most recently created request, so reading it
                // here would let one request's cancellation terminate another's stream.
                // Throw rather than break: a cancellation that lands after a chunk was
                // handed out and before the next pull must surface as the contract
                // AbortError, not resolve with a partial stream (same rule the SDK
                // path enforces with its own between-pulls checks).
                if (requestController.signal.aborted) {
                    throw createAbortError(this.providerName);
                }
                const { done, value } = await reader.read();
                if (done) {
                    // A body that closes in the same turn the caller aborts is still a
                    // cancellation. The check above ran before this read, so recheck here
                    // instead of exiting normally: otherwise a request the caller stopped
                    // resolves with the partial stream the stop was meant to avoid.
                    if (requestController.signal.aborted) {
                        throw createAbortError(this.providerName);
                    }
                    break;
                }
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop() || "";
                for (const line of lines) {
                    if (line.startsWith("data: ")) {
                        const data = line.slice(6).trim();
                        if (data === "[DONE]") {
                            continue;
                        }
                        try {
                            const parsed = JSON.parse(data);
                            // Delegate standard event types to the shared processor to avoid duplication.
                            // This applies to both SDK and raw SSE fallback paths.
                            if (parsed?.type && this.coreHandledEventTypes.has(parsed.type)) {
                                for await (const outChunk of this.processEvent(parsed, model)) {
                                    // Track whether we've emitted any content so fallback handling can decide appropriately
                                    // Include tool calls so tool-call-only responses aren't treated as empty
                                    if (outChunk.type === "text" ||
                                        outChunk.type === "reasoning" ||
                                        outChunk.type === "tool_call" ||
                                        outChunk.type === "tool_call_partial") {
                                        hasContent = true;
                                    }
                                    yield outChunk;
                                }
                                continue;
                            }
                            this.captureResponseMetadata(parsed.response);
                            // Check if this is a complete response (non-streaming format)
                            if (parsed.response && parsed.response.output && Array.isArray(parsed.response.output)) {
                                // Handle complete response in the initial event
                                for (const outputItem of parsed.response.output) {
                                    if (outputItem.type === "text" && outputItem.content) {
                                        for (const content of outputItem.content) {
                                            if (content.type === "text" && content.text) {
                                                hasContent = true;
                                                yield {
                                                    type: "text",
                                                    text: content.text,
                                                };
                                            }
                                        }
                                    }
                                    // Additionally handle reasoning summaries if present (non-streaming summary output)
                                    if (outputItem.type === "reasoning" && Array.isArray(outputItem.summary)) {
                                        for (const summary of outputItem.summary) {
                                            if (summary?.type === "summary_text" && typeof summary.text === "string") {
                                                hasContent = true;
                                                yield {
                                                    type: "reasoning",
                                                    text: summary.text,
                                                };
                                            }
                                        }
                                    }
                                }
                                // Check for usage in the complete response
                                if (parsed.response.usage) {
                                    const usageData = this.normalizeUsage(parsed.response.usage, model);
                                    if (usageData) {
                                        yield usageData;
                                    }
                                }
                            }
                            // Handle streaming delta events for text content
                            else if (parsed.type === "response.text.delta" ||
                                parsed.type === "response.output_text.delta") {
                                // Primary streaming event for text deltas
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield {
                                        type: "text",
                                        text: parsed.delta,
                                    };
                                }
                            }
                            else if (parsed.type === "response.text.done" ||
                                parsed.type === "response.output_text.done") {
                                // Text streaming completed - final text already streamed via deltas
                            }
                            // Handle reasoning delta events
                            else if (parsed.type === "response.reasoning.delta" ||
                                parsed.type === "response.reasoning_text.delta") {
                                // Streaming reasoning content
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield {
                                        type: "reasoning",
                                        text: parsed.delta,
                                    };
                                }
                            }
                            else if (parsed.type === "response.reasoning.done" ||
                                parsed.type === "response.reasoning_text.done") {
                                // Reasoning streaming completed
                            }
                            // Handle reasoning summary events
                            else if (parsed.type === "response.reasoning_summary.delta" ||
                                parsed.type === "response.reasoning_summary_text.delta") {
                                // Streaming reasoning summary
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield {
                                        type: "reasoning",
                                        text: parsed.delta,
                                    };
                                }
                            }
                            else if (parsed.type === "response.reasoning_summary.done" ||
                                parsed.type === "response.reasoning_summary_text.done") {
                                // Reasoning summary completed
                            }
                            // Handle refusal delta events
                            else if (parsed.type === "response.refusal.delta") {
                                // Model is refusing to answer
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield {
                                        type: "text",
                                        text: `[Refusal] ${parsed.delta}`,
                                    };
                                }
                            }
                            else if (parsed.type === "response.refusal.done") {
                                // Refusal completed
                            }
                            // Handle audio delta events (for multimodal responses)
                            else if (parsed.type === "response.audio.delta") {
                                // Audio streaming - we'll skip for now as we focus on text
                                // Could be handled in future for voice responses
                            }
                            else if (parsed.type === "response.audio.done") {
                                // Audio completed
                            }
                            // Handle audio transcript delta events
                            else if (parsed.type === "response.audio_transcript.delta") {
                                // Audio transcript streaming
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield {
                                        type: "text",
                                        text: parsed.delta,
                                    };
                                }
                            }
                            else if (parsed.type === "response.audio_transcript.done") {
                                // Audio transcript completed
                            }
                            // Handle content part events (for structured content)
                            else if (parsed.type === "response.content_part.added") {
                                // New content part added - could be text, image, etc.
                                if (parsed.part?.type === "text" && parsed.part.text) {
                                    hasContent = true;
                                    yield {
                                        type: "text",
                                        text: parsed.part.text,
                                    };
                                }
                            }
                            else if (parsed.type === "response.content_part.done") {
                                // Content part completed
                            }
                            // Handle output item events (alternative format)
                            else if (parsed.type === "response.output_item.added") {
                                // This is where the actual content comes through in some test cases
                                if (parsed.item) {
                                    if (parsed.item.type === "text" && parsed.item.text) {
                                        hasContent = true;
                                        yield { type: "text", text: parsed.item.text };
                                    }
                                    else if (parsed.item.type === "reasoning" && parsed.item.text) {
                                        hasContent = true;
                                        yield { type: "reasoning", text: parsed.item.text };
                                    }
                                    else if (parsed.item.type === "message" && parsed.item.content) {
                                        // Handle message type items
                                        for (const content of parsed.item.content) {
                                            if (content.type === "text" && content.text) {
                                                hasContent = true;
                                                yield { type: "text", text: content.text };
                                            }
                                        }
                                    }
                                }
                            }
                            else if (parsed.type === "response.output_item.done") {
                                // Output item completed
                            }
                            // Handle function/tool call events
                            else if (parsed.type === "response.function_call_arguments.delta" ||
                                parsed.type === "response.tool_call_arguments.delta" ||
                                parsed.type === "response.function_call_arguments.done" ||
                                parsed.type === "response.tool_call_arguments.done") {
                                // Delegated to processEvent (handles accumulation and completion)
                                for await (const outChunk of this.processEvent(parsed, model)) {
                                    yield outChunk;
                                }
                            }
                            // Handle MCP (Model Context Protocol) tool events
                            else if (parsed.type === "response.mcp_call_arguments.delta") {
                                // MCP tool call arguments streaming
                            }
                            else if (parsed.type === "response.mcp_call_arguments.done") {
                                // MCP tool call completed
                            }
                            else if (parsed.type === "response.mcp_call.in_progress") {
                                // MCP tool call in progress
                            }
                            else if (parsed.type === "response.mcp_call.completed" ||
                                parsed.type === "response.mcp_call.failed") {
                                // MCP tool call status events
                            }
                            else if (parsed.type === "response.mcp_list_tools.in_progress") {
                                // MCP list tools in progress
                            }
                            else if (parsed.type === "response.mcp_list_tools.completed" ||
                                parsed.type === "response.mcp_list_tools.failed") {
                                // MCP list tools status events
                            }
                            // Handle web search events
                            else if (parsed.type === "response.web_search_call.searching") {
                                // Web search in progress
                            }
                            else if (parsed.type === "response.web_search_call.in_progress") {
                                // Processing web search results
                            }
                            else if (parsed.type === "response.web_search_call.completed") {
                                // Web search completed
                            }
                            // Handle code interpreter events
                            else if (parsed.type === "response.code_interpreter_call_code.delta") {
                                // Code interpreter code streaming
                                if (parsed.delta) {
                                    // Could yield as a special code type if needed
                                }
                            }
                            else if (parsed.type === "response.code_interpreter_call_code.done") {
                                // Code interpreter code completed
                            }
                            else if (parsed.type === "response.code_interpreter_call.interpreting") {
                                // Code interpreter running
                            }
                            else if (parsed.type === "response.code_interpreter_call.in_progress") {
                                // Code execution in progress
                            }
                            else if (parsed.type === "response.code_interpreter_call.completed") {
                                // Code interpreter completed
                            }
                            // Handle file search events
                            else if (parsed.type === "response.file_search_call.searching") {
                                // File search in progress
                            }
                            else if (parsed.type === "response.file_search_call.in_progress") {
                                // Processing file search results
                            }
                            else if (parsed.type === "response.file_search_call.completed") {
                                // File search completed
                            }
                            // Handle image generation events
                            else if (parsed.type === "response.image_gen_call.generating") {
                                // Image generation in progress
                            }
                            else if (parsed.type === "response.image_gen_call.in_progress") {
                                // Processing image generation
                            }
                            else if (parsed.type === "response.image_gen_call.partial_image") {
                                // Image partially generated
                            }
                            else if (parsed.type === "response.image_gen_call.completed") {
                                // Image generation completed
                            }
                            // Handle computer use events
                            else if (parsed.type === "response.computer_tool_call.output_item" ||
                                parsed.type === "response.computer_tool_call.output_screenshot") {
                                // Computer use tool events
                            }
                            // Handle annotation events
                            else if (parsed.type === "response.output_text_annotation.added" ||
                                parsed.type === "response.text_annotation.added") {
                                // Text annotation events - could be citations, references, etc.
                            }
                            // Handle error events
                            else if (parsed.type === "response.error" || parsed.type === "error") {
                                // Error event from the API
                                if (parsed.error || parsed.message) {
                                    throw new Error(`Responses API error: ${parsed.error?.message || parsed.message || "Unknown error"}`);
                                }
                            }
                            // Handle incomplete event
                            else if (parsed.type === "response.incomplete") {
                                // Response was incomplete - might need to handle specially
                            }
                            // Handle queued event
                            else if (parsed.type === "response.queued") {
                                // Response is queued
                            }
                            // Handle in_progress event
                            else if (parsed.type === "response.in_progress") {
                                // Response is being processed
                            }
                            // Handle failed event
                            else if (parsed.type === "response.failed") {
                                // Response failed
                                if (parsed.error || parsed.message) {
                                    throw new Error(`Response failed: ${parsed.error?.message || parsed.message || "Unknown failure"}`);
                                }
                            }
                            else if (parsed.type === "response.completed" || parsed.type === "response.done") {
                                // Check if the done event contains the complete output (as a fallback)
                                if (!hasContent &&
                                    parsed.response &&
                                    parsed.response.output &&
                                    Array.isArray(parsed.response.output)) {
                                    for (const outputItem of parsed.response.output) {
                                        if (outputItem.type === "message" && outputItem.content) {
                                            for (const content of outputItem.content) {
                                                if (content.type === "output_text" && content.text) {
                                                    hasContent = true;
                                                    yield {
                                                        type: "text",
                                                        text: content.text,
                                                    };
                                                }
                                            }
                                        }
                                        // Also surface reasoning summaries if present in the final output
                                        if (outputItem.type === "reasoning" && Array.isArray(outputItem.summary)) {
                                            for (const summary of outputItem.summary) {
                                                if (summary?.type === "summary_text" &&
                                                    typeof summary.text === "string") {
                                                    hasContent = true;
                                                    yield {
                                                        type: "reasoning",
                                                        text: summary.text,
                                                    };
                                                }
                                            }
                                        }
                                    }
                                }
                                // Usage for done/completed is already handled by processEvent in the SDK path.
                                // For SSE path, usage often arrives separately; avoid double-emitting here.
                            }
                            // These are structural or status events, we can just log them at a lower level or ignore.
                            else if (parsed.type === "response.created" || parsed.type === "response.in_progress") {
                                // Status events - no action needed
                            }
                            // Fallback for older formats or unexpected responses
                            else if (parsed.choices?.[0]?.delta?.content) {
                                hasContent = true;
                                yield {
                                    type: "text",
                                    text: parsed.choices[0].delta.content,
                                };
                            }
                            // Additional fallback: some events place text under 'item.text' even if type isn't matched above
                            else if (parsed.item &&
                                typeof parsed.item.text === "string" &&
                                parsed.item.text.length > 0) {
                                hasContent = true;
                                yield {
                                    type: "text",
                                    text: parsed.item.text,
                                };
                            }
                            else if (parsed.usage) {
                                // Handle usage if it arrives in a separate, non-completed event
                                const usageData = this.normalizeUsage(parsed.usage, model);
                                if (usageData) {
                                    yield usageData;
                                }
                            }
                        }
                        catch (e) {
                            // Only ignore JSON parsing errors, re-throw actual API errors
                            if (!(e instanceof SyntaxError)) {
                                throw e;
                            }
                        }
                    }
                    // Also try to parse non-SSE formatted lines
                    else if (line.trim() && !line.startsWith(":")) {
                        try {
                            const parsed = JSON.parse(line);
                            // Try to extract content from various possible locations
                            if (parsed.content || parsed.text || parsed.message) {
                                hasContent = true;
                                yield {
                                    type: "text",
                                    text: parsed.content || parsed.text || parsed.message,
                                };
                            }
                        }
                        catch {
                            // Not JSON, might be plain text - ignore
                        }
                    }
                }
            }
            // If we didn't get any content, don't throw - the API might have returned an empty response
            // This can happen in certain edge cases and shouldn't break the flow
        }
        catch (error) {
            // The request-local controller is only aborted on external abort or request
            // timeout, both legitimate cancellations: surface the contract abort error
            // before any wrapping so the caller's AbortError guard sees one correctly
            // named error instead of a wrapped DOMException, and the stop is not
            // captured as an exception here or again by the caller.
            // A terminal API failure can land in the same tick as the abort. It is
            // not a cancellation then: keep its own identity (status and message) so
            // retry, backoff and the UI still see the provider error.
            if (hasNumericHttpStatus(error)) {
                throw error;
            }
            if (requestController.signal.aborted) {
                throw createAbortError(this.providerName);
            }
            // No captureException here: the makeResponsesApiRequest catch captures
            // this failure once when the rethrown error propagates.
            if (error instanceof Error) {
                throw new Error(`Error processing response stream: ${error.message}`);
            }
            throw new Error("Unexpected error processing response stream");
        }
        finally {
            // An early exit (abort, error, or the consumer abandoning the generator)
            // leaves the body still open: cancel it before releasing the lock so the
            // socket is torn down and a dangling stream cannot be terminated by — or
            // terminate — an overlapping request's stream. Cancel is a no-op once the
            // stream has already completed or failed; the guarded catch keeps this
            // best-effort cleanup from masking the original error.
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    }
    captureResponseMetadata(response) {
        if (response?.[SERVICE_TIER_KEY]) {
            this.lastServiceTier = normalizeResponseServiceTier(response[SERVICE_TIER_KEY]);
        }
        if (Array.isArray(response?.output)) {
            this.lastResponseOutput = response.output;
        }
        if (typeof response?.id === "string" && response.id) {
            this.lastResponseId = response.id;
        }
    }
    /**
     * Shared processor for Responses API events.
     */
    async *processEvent(event, model) {
        this.captureResponseMetadata(event?.response);
        // Handle text deltas
        if (event?.type === "response.text.delta" || event?.type === "response.output_text.delta") {
            if (event?.delta) {
                this.sawTextDeltaInCurrentResponse = true;
                this.sawTextOutputInCurrentResponse = true;
                yield { type: "text", text: event.delta };
            }
            return;
        }
        // Handle done-only text for variants that skip delta events.
        if (event?.type === "response.text.done" || event?.type === "response.output_text.done") {
            const doneText = typeof event?.text === "string"
                ? event.text
                : typeof event?.output_text === "string"
                    ? event.output_text
                    : typeof event?.delta === "string"
                        ? event.delta
                        : undefined;
            if (!this.sawTextOutputInCurrentResponse && doneText) {
                this.sawTextOutputInCurrentResponse = true;
                yield { type: "text", text: doneText };
            }
            return;
        }
        // Handle content-part text for structured streaming payloads.
        if (event?.type === "response.content_part.added" || event?.type === "response.content_part.done") {
            const part = event?.part;
            if (!this.sawTextDeltaInCurrentResponse &&
                (part?.type === "text" || part?.type === "output_text") &&
                (typeof part?.text === "string" || typeof part?.text?.value === "string")) {
                const partText = typeof part.text === "string" ? part.text : part.text.value;
                if (partText) {
                    this.sawTextOutputInCurrentResponse = true;
                    yield { type: "text", text: partText };
                }
            }
            return;
        }
        // Handle reasoning deltas (including summary variants)
        if (event?.type === "response.reasoning.delta" ||
            event?.type === "response.reasoning_text.delta" ||
            event?.type === "response.reasoning_summary.delta" ||
            event?.type === "response.reasoning_summary_text.delta") {
            if (event?.delta) {
                yield { type: "reasoning", text: event.delta };
            }
            return;
        }
        // Handle refusal deltas
        if (event?.type === "response.refusal.delta") {
            if (event?.delta) {
                this.sawTextOutputInCurrentResponse = true;
                yield { type: "text", text: `[Refusal] ${event.delta}` };
            }
            return;
        }
        // Handle tool/function call deltas - emit as partial chunks
        if (event?.type === "response.tool_call_arguments.delta" ||
            event?.type === "response.function_call_arguments.delta") {
            // Some streams omit stable identity on delta events; fall back to the
            // most recently observed tool identity from output_item events.
            const callId = event.call_id || event.tool_call_id || event.id || this.pendingToolCallId || undefined;
            const name = event.name || event.function_name || this.pendingToolCallName || undefined;
            const args = event.delta || event.arguments;
            // Avoid emitting incomplete tool_call_partial chunks; the downstream
            // NativeToolCallParser needs a name to start a call.
            if (typeof name === "string" && name.length > 0 && typeof callId === "string" && callId.length > 0) {
                this.streamedToolCallIds.add(callId);
                yield {
                    type: "tool_call_partial",
                    index: event.index ?? 0,
                    id: callId,
                    name,
                    arguments: args,
                };
            }
            return;
        }
        // Handle tool/function call completion events
        if (event?.type === "response.tool_call_arguments.done" ||
            event?.type === "response.function_call_arguments.done") {
            // Tool call complete - no action needed, NativeToolCallParser handles completion
            return;
        }
        // Handle output item additions/completions (SDK or Responses API alternative format)
        if (event?.type === "response.output_item.added" || event?.type === "response.output_item.done") {
            const item = event?.item;
            if (item) {
                // Capture tool identity so subsequent argument deltas can be attributed.
                if (item.type === "function_call" || item.type === "tool_call") {
                    const callId = item.call_id || item.tool_call_id || item.id;
                    const name = item.name || item.function?.name || item.function_name;
                    if (typeof callId === "string" && callId.length > 0) {
                        this.pendingToolCallId = callId;
                        this.pendingToolCallName = typeof name === "string" ? name : undefined;
                    }
                }
                // For "added" events, yield text/reasoning content (streaming path).
                // For "done" events, normally text was already streamed via deltas, but some models
                // only provide assistant text on done events. Emit fallback text only if none was emitted yet.
                if (event.type === "response.output_item.added") {
                    if (item.type === "text" && item.text) {
                        this.sawTextOutputInCurrentResponse = true;
                        yield { type: "text", text: item.text };
                    }
                    else if (item.type === "output_text" && item.text) {
                        this.sawTextOutputInCurrentResponse = true;
                        yield { type: "text", text: item.text };
                    }
                    else if (item.type === "reasoning" && item.text) {
                        yield { type: "reasoning", text: item.text };
                    }
                    else if (item.type === "message" && Array.isArray(item.content)) {
                        for (const content of item.content) {
                            // Some implementations send 'text'; others send 'output_text'
                            if ((content?.type === "text" || content?.type === "output_text") && content?.text) {
                                this.sawTextOutputInCurrentResponse = true;
                                yield { type: "text", text: content.text };
                            }
                        }
                    }
                }
                else if (event.type === "response.output_item.done" &&
                    (item.type === "function_call" || item.type === "tool_call")) {
                    const callId = item.call_id || item.tool_call_id || item.id;
                    const name = item.name || item.function?.name || item.function_name;
                    const argsRaw = item.arguments || item.function?.arguments || item.input;
                    const args = typeof argsRaw === "string"
                        ? argsRaw
                        : argsRaw && typeof argsRaw === "object"
                            ? JSON.stringify(argsRaw)
                            : "";
                    // Fallback for models that only emit a complete function_call in output_item.done.
                    // If we already streamed partials for this ID, skip to avoid duplicate tool execution.
                    if (typeof callId === "string" &&
                        callId.length > 0 &&
                        typeof name === "string" &&
                        name.length > 0 &&
                        !this.streamedToolCallIds.has(callId)) {
                        yield {
                            type: "tool_call",
                            id: callId,
                            name,
                            arguments: args,
                        };
                    }
                }
                else if (!this.sawTextOutputInCurrentResponse) {
                    if ((item.type === "text" || item.type === "output_text") && item.text) {
                        this.sawTextOutputInCurrentResponse = true;
                        yield { type: "text", text: item.text };
                    }
                    else if (item.type === "message" && Array.isArray(item.content)) {
                        for (const content of item.content) {
                            if ((content?.type === "text" || content?.type === "output_text") && content?.text) {
                                this.sawTextOutputInCurrentResponse = true;
                                yield { type: "text", text: content.text };
                            }
                        }
                    }
                }
                // Note: We intentionally do NOT emit tool_call from response.output_item.done
                // for function_call/tool_call items if we already saw streaming partials.
            }
            return;
        }
        // Completion events that may carry usage
        if (event?.type === "response.done" || event?.type === "response.completed") {
            // Some OpenAI variants only provide assistant text in the final completed payload.
            if (!this.sawTextOutputInCurrentResponse && Array.isArray(event?.response?.output)) {
                for (const outputItem of event.response.output) {
                    if ((outputItem?.type === "text" || outputItem?.type === "output_text") && outputItem?.text) {
                        this.sawTextOutputInCurrentResponse = true;
                        yield { type: "text", text: outputItem.text };
                        continue;
                    }
                    if (outputItem?.type === "message" && Array.isArray(outputItem.content)) {
                        for (const content of outputItem.content) {
                            if ((content?.type === "text" || content?.type === "output_text") && content?.text) {
                                this.sawTextOutputInCurrentResponse = true;
                                yield { type: "text", text: content.text };
                            }
                        }
                    }
                }
            }
            const usage = event?.response?.usage || event?.usage || undefined;
            const usageData = this.normalizeUsage(usage, model);
            if (usageData) {
                yield usageData;
            }
            return;
        }
        // Fallbacks for older formats or unexpected objects
        if (event?.choices?.[0]?.delta?.content) {
            this.sawTextDeltaInCurrentResponse = true;
            this.sawTextOutputInCurrentResponse = true;
            yield { type: "text", text: event.choices[0].delta.content };
            return;
        }
        if (event?.usage) {
            const usageData = this.normalizeUsage(event.usage, model);
            if (usageData) {
                yield usageData;
            }
        }
    }
    getReasoningEffort(model, metadata) {
        const supported = model.info.supportsReasoningEffort;
        const configured = this.options.reasoningEffort ??
            (this.options.enableReasoningEffort !== false ? metadata?.reasoningEffort : undefined);
        const fallback = model.info.reasoningEffort;
        if (configured === "disable" && !model.info.requiredReasoningEffort)
            return undefined;
        if (this.options.enableReasoningEffort === false && !model.info.requiredReasoningEffort)
            return undefined;
        if (Array.isArray(supported)) {
            if (configured && configured !== "disable" && supported.includes(configured))
                return configured;
            return fallback && supported.includes(fallback) ? fallback : undefined;
        }
        const selected = configured === "disable" ? fallback : (configured ?? fallback);
        return selected;
    }
    /**
     * Returns the appropriate prompt cache retention policy for the given model, if any.
     *
     * The policy is driven by ModelInfo.promptCacheRetention so that model-specific details
     * live in the shared types layer rather than this provider. When set to "24h" and the
     * model supports prompt caching, extended prompt cache retention is requested.
     */
    getPromptCacheRetention(model) {
        if (!model.info.supportsPromptCache)
            return undefined;
        if (model.info.promptCacheRetention === "24h") {
            return "24h";
        }
        return undefined;
    }
    /**
     * Returns the prompt cache routing key for this request, if the model caches prompts.
     *
     * OpenAI keys cache affinity off the `prompt_cache_key` body field; the `session_id`
     * request header is not part of the prompt-caching API. The key must stay identical
     * across every turn of one task (so its growing prefix keeps landing on the same
     * machine) and differ between tasks (so unrelated prefixes do not compete for one
     * routing bucket). `metadata.taskId` is the longest-lived identifier the handler
     * receives: it is the persisted task id, stable across turns, restarts and
     * rehydration, whereas `this.sessionId` is regenerated per handler instance.
     * The handler session id is the fallback for callers that send no task id.
     */
    getPromptCacheKey(model, metadata) {
        if (!model.info.supportsPromptCache)
            return undefined;
        const key = metadata?.taskId || this.sessionId;
        if (!key)
            return undefined;
        // Hash rather than slice: a 64-char prefix drops the distinguishing tail, so two
        // distinct task ids that share a long prefix would land in one routing bucket.
        // sha256 hex is 64 characters, so the result fits the cap without truncation.
        return key.length > PROMPT_CACHE_KEY_MAX_LENGTH ? createHash("sha256").update(key).digest("hex") : key;
    }
    /**
     * Returns a shallow-cloned ModelInfo with pricing overridden for the given tier, if available.
     * If no tier or no overrides exist, the original ModelInfo is returned.
     */
    applyServiceTierPricing(info, tier) {
        if (!tier || tier === OpenAiServiceTier.Default)
            return info;
        // Find the tier with matching name in the tiers array
        const tierInfo = info.tiers?.find((t) => t.name === tier);
        if (!tierInfo)
            return info;
        return {
            ...info,
            inputPrice: tierInfo.inputPrice ?? info.inputPrice,
            outputPrice: tierInfo.outputPrice ?? info.outputPrice,
            cacheReadsPrice: tierInfo.cacheReadsPrice ?? info.cacheReadsPrice,
            cacheWritesPrice: tierInfo.cacheWritesPrice ?? info.cacheWritesPrice,
            // A service tier that overrides the write rate must also override the TTL
            // rate, otherwise a flex/priority 12h write bills at the standard-tier 12h
            // rate. Derived from the tier's own input price so the 2.5x ratio holds.
            cacheWritesPrice12h: tierInfo.cacheWritesPrice12h ??
                (tierInfo.inputPrice !== undefined ? tierInfo.inputPrice * CACHE_WRITE_MULTIPLIER_12H : undefined) ??
                info.cacheWritesPrice12h,
            cacheWritesPrice1h: tierInfo.cacheWritesPrice1h ??
                (tierInfo.inputPrice !== undefined ? tierInfo.inputPrice * CACHE_WRITE_MULTIPLIER_1H : undefined) ??
                info.cacheWritesPrice1h,
        };
    }
    getAllowedServiceTier(model) {
        const requestedTier = this.options.openAiNativeServiceTier;
        const allowedTierNames = new Set(model.info.tiers?.map(({ name }) => name).filter(Boolean));
        return requestedTier === OpenAiServiceTier.Default || (requestedTier && allowedTierNames.has(requestedTier))
            ? requestedTier
            : undefined;
    }
    // Removed isResponsesApiModel method as ALL models now use the Responses API
    /**
     * Resolves the model value sent on the wire. An optional custom deployment
     * name (for example an Azure AI Foundry deployment) replaces the catalog
     * model id in outbound Responses API requests, while getModel() keeps the
     * catalog model for capabilities, pricing, and metadata.
     */
    getOutboundModelId(model) {
        const deploymentName = this.options.openAiNativeDeploymentName?.trim();
        return deploymentName ? deploymentName : model.id;
    }
    getModel() {
        const modelId = this.options.apiModelId;
        const id = modelId && modelId in openAiNativeModels ? modelId : openAiNativeDefaultModelId;
        const info = openAiNativeModels[id];
        const params = getModelParams({
            format: "openai",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: OPENAI_NATIVE_DEFAULT_TEMPERATURE,
        });
        // Reasoning effort inclusion is handled by getModelParams/getOpenAiReasoning.
        // Do not re-compute or filter efforts here.
        // The o3 models are named like "o3-mini-[reasoning-effort]", which are
        // not valid model ids, so we need to strip the suffix.
        return { id: id.startsWith("o3-mini") ? "o3-mini" : id, info, ...params, verbosity: params.verbosity };
    }
    /**
     * Extracts encrypted_content and id from the first reasoning item in the output array.
     * This is the minimal data needed for stateless API continuity.
     *
     * @returns Object with encrypted_content and id, or undefined if not available
     */
    getEncryptedContent() {
        if (!this.lastResponseOutput)
            return undefined;
        // Find the first reasoning item with encrypted_content
        const reasoningItem = this.lastResponseOutput.find((item) => item.type === "reasoning" && item.encrypted_content);
        if (!reasoningItem?.encrypted_content)
            return undefined;
        return {
            encrypted_content: reasoningItem.encrypted_content,
            ...(reasoningItem.id ? { id: reasoningItem.id } : {}),
        };
    }
    getResponseId() {
        return this.lastResponseId;
    }
    /**
     * Completes a prompt using the Responses API (non-streaming).
     *
     * The request signal is built request-locally from the caller's abort
     * signal and optional timeout (mergeAbortSignalAndTimeout),
     * so cancellations never touch this.abortController, which streaming
     * requests own. Cancellations are classified from the error alone via
     * isRequestAborted (the SDK's own APIUserAbortError never satisfies the
     * contract) and normalized with createAbortError, so callers can identify
     * them and terminal SDK errors are never misreported as cancellations.
     *
     * @param prompt - The user prompt to complete
     * @param options - Optional abortSignal/timeoutMs controlling the request
     * @returns The completed text content
     */
    async completePrompt(prompt, options) {
        // Request-local abort signal: merges the external abort signal with an optional
        // timeout without touching this.abortController (owned by streaming requests).
        const requestSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs) ?? new AbortController().signal;
        try {
            const model = this.getModel();
            const { verbosity } = model;
            // Resolve reasoning effort for models that support it
            const reasoningEffort = this.getReasoningEffort(model);
            // Build request body for Responses API
            const requestBody = {
                model: this.getOutboundModelId(model),
                input: [
                    {
                        role: "user",
                        content: [{ type: "input_text", text: prompt }],
                    },
                ],
                stream: false, // Non-streaming for completePrompt
                store: false, // Don't store prompt completions
                // Only include encrypted reasoning content when reasoning effort is set
                ...(reasoningEffort ? { include: ["reasoning.encrypted_content"] } : {}),
            };
            // Include service tier if selected and supported
            const serviceTier = this.getAllowedServiceTier(model);
            if (serviceTier) {
                requestBody[SERVICE_TIER_KEY] = serviceTier;
            }
            // Cache routing affinity key. A caller that knows the task passes it, so repeated
            // completions for one task share a bucket across handler instances; otherwise the
            // handler session id scopes the key to this instance.
            const promptCacheKey = this.getPromptCacheKey(model, options?.taskId ? { taskId: options.taskId } : undefined);
            if (promptCacheKey) {
                requestBody.prompt_cache_key = promptCacheKey;
            }
            // Add reasoning if supported
            if (reasoningEffort) {
                requestBody.reasoning = {
                    effort: reasoningEffort,
                    ...(this.options.enableResponsesReasoningSummary ? { summary: "auto" } : {}),
                };
            }
            // Only include temperature if the model supports it
            if (model.info.supportsTemperature !== false) {
                requestBody.temperature = this.options.modelTemperature ?? OPENAI_NATIVE_DEFAULT_TEMPERATURE;
            }
            // Include max_output_tokens if available
            if (model.maxTokens) {
                requestBody.max_output_tokens = model.maxTokens;
            }
            // Include text.verbosity only when the model explicitly supports it
            if (model.info.supportsVerbosity === true) {
                requestBody.text = { verbosity: verbosity || "medium" };
            }
            // Enable extended prompt cache retention for eligible models
            const promptCacheRetention = this.getPromptCacheRetention(model);
            if (promptCacheRetention) {
                requestBody.prompt_cache_retention = promptCacheRetention;
            }
            // Make the non-streaming request
            const response = await this.client.responses.create(requestBody, {
                signal: requestSignal,
                timeout: getRequestTimeoutMs(options?.timeoutMs),
            });
            // Extract text from the response
            if (response?.output && Array.isArray(response.output)) {
                for (const outputItem of response.output) {
                    if (outputItem.type === "message" && outputItem.content) {
                        for (const content of outputItem.content) {
                            if (content.type === "output_text" && content.text) {
                                return content.text;
                            }
                        }
                    }
                }
            }
            // Fallback: check for direct text in response
            if (response?.text) {
                return response.text;
            }
            return "";
        }
        catch (error) {
            // Normalize cancellations to the contract AbortError before anything
            // Normalize cancellations to the contract AbortError before anything
            // else. Cancellation is classified from the error alone — never from
            // requestSignal — because the locked OpenAI SDK raises APIUserAbortError
            // (or its "Request was aborted." message) when requestSignal aborts,
            // and a signal that aborts after a terminal SDK error must not turn
            // that error into a cancellation. The raw SDK abort error does not
            // satisfy the Task's abort contract, so it is normalized instead of
            // rethrown; terminal errors keep the telemetry + wrapping below.
            if (isRequestAborted(error)) {
                // A deadline that fired is not a caller cancellation, and the merged signal keeps the
                // TimeoutError reason when its own timeout aborted first: report that as a timeout so
                // callers can tell a deadline from a stop.
                const abortReason = requestSignal?.reason;
                if (abortReason?.name === "TimeoutError") {
                    throw createTimeoutError(this.providerName, "completion request");
                }
                throw createAbortError(this.providerName);
            }
            const errorModel = this.getModel();
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, errorModel.id, "completePrompt");
            TelemetryService.instance.captureException(apiError);
            if (error instanceof Error) {
                throw new Error(`OpenAI Native completion error: ${error.message}`);
            }
            throw error;
        }
    }
}
//# sourceMappingURL=openai-native.js.map