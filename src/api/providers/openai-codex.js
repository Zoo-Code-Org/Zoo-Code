import * as os from "os";
import { v7 as uuidv7 } from "uuid";
import OpenAI from "openai";
import { OPEN_AI_CODEX_SERVICE_TIER_KEY, OpenAiCodexServiceTier, openAiCodexDefaultModelId, openAiCodexModels, SERVICE_TIER_KEY, ApiProviderError, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { Package } from "../../shared/package";
import { getModelParams } from "../transform/model-params";
import { BaseProvider } from "./base-provider";
import { isMcpTool } from "../../utils/mcp-name";
import { sanitizeOpenAiCallId } from "../../utils/tool-id";
import { openAiCodexOAuthManager } from "../../integrations/openai-codex/oauth";
import { recordProviderRateLimitHeaders, unwrapWithRateLimitHeaders } from "./utils/rate-limit-tracker";
import { t } from "../../i18n";
import { createAbortError, isRequestAborted, mergeAbortSignalAndTimeout, rejectOnAbort, throwIfAborted, } from "./utils/abort-signal";
/**
 * OpenAI Codex base URL for API requests
 * Per the implementation guide: requests are routed to chatgpt.com/backend-api/codex
 */
const CODEX_API_BASE_URL = "https://chatgpt.com/backend-api/codex";
const LUNA_MODEL_ID = "gpt-5.6-luna";
const LUNA_CODEX_VERSION = "0.144.0";
const RESPONSES_LITE_MODEL_IDS = new Set([
    LUNA_MODEL_ID,
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.3-astra",
]);
/**
 * A refusal is streamed as text so the chat still shows why the model declined, but it is not part
 * of the answer: the Responses API keeps refusals out of `output_text`. `completePrompt` relies on
 * this prefix to tell the two apart, so both refusal branches must emit it.
 */
const REFUSAL_TEXT_PREFIX = "[Refusal] ";
const getOpenAiCodexServiceTier = (options) => options[OPEN_AI_CODEX_SERVICE_TIER_KEY] === OpenAiCodexServiceTier.Priority
    ? OpenAiCodexServiceTier.Priority
    : undefined;
function stripInputImageDetail(value) {
    if (Array.isArray(value)) {
        return value.map(stripInputImageDetail);
    }
    if (!value || typeof value !== "object") {
        return value;
    }
    return Object.fromEntries(Object.entries(value)
        .filter(([key]) => value.type !== "input_image" || key !== "detail")
        .map(([key, child]) => [key, stripInputImageDetail(child)]));
}
export function transformResponsesLiteBody(requestBody, effectiveSessionId) {
    if (!Array.isArray(requestBody.input)) {
        throw new Error("Invalid Responses Lite request: input must be an array.");
    }
    if (requestBody.tools !== undefined && !Array.isArray(requestBody.tools)) {
        throw new Error("Invalid Responses Lite request: tools must be an array when provided.");
    }
    if (requestBody.instructions !== undefined && typeof requestBody.instructions !== "string") {
        throw new Error("Invalid Responses Lite request: instructions must be a string when provided.");
    }
    const { tools, instructions, ...rest } = requestBody;
    const transformedInput = stripInputImageDetail(requestBody.input);
    const reasoning = requestBody.reasoning && typeof requestBody.reasoning === "object" && !Array.isArray(requestBody.reasoning)
        ? requestBody.reasoning
        : {};
    return {
        ...rest,
        input: [
            { type: "additional_tools", role: "developer", tools: tools ?? [] },
            ...(typeof instructions === "string" && instructions.length > 0
                ? [
                    {
                        type: "message",
                        role: "developer",
                        content: [{ type: "input_text", text: instructions }],
                    },
                ]
                : []),
            ...transformedInput,
        ],
        // Responses Lite requires these exact values, so they intentionally
        // override any caller-supplied tool_choice or parallel_tool_calls.
        tool_choice: "auto",
        parallel_tool_calls: false,
        prompt_cache_key: effectiveSessionId,
        // Responses Lite requires reasoning context "all_turns"; this intentionally
        // overwrites any context value already present in the incoming reasoning config.
        reasoning: { ...reasoning, context: "all_turns" },
    };
}
/**
 * OpenAiCodexHandler - Uses OpenAI Responses API with OAuth authentication
 *
 * Key differences from OpenAiNativeHandler:
 * - Uses OAuth Bearer tokens instead of API keys
 * - Routes requests to Codex backend (chatgpt.com/backend-api/codex)
 * - Subscription-based pricing (no per-token costs)
 * - Limited model subset
 * - Custom headers for Codex backend
 */
export class OpenAiCodexHandler extends BaseProvider {
    options;
    providerName = "OpenAI Codex";
    client;
    // Complete response output array
    lastResponseOutput;
    // Last top-level response id
    lastResponseId;
    // Session ID for the Codex API (persists for the lifetime of the handler)
    sessionId;
    /**
     * Some Codex/Responses streams emit tool-call argument deltas without stable call id/name.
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
    // Tracks whether the SDK stream produced an event, which is the point where the service has
    // accepted the request and its output is already with the caller. Neither transport may be
    // replayed after that: doing so appends a second generation to the first.
    sawSdkEventInCurrentResponse = false;
    // Event types handled by the shared event processor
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
        // Generate a new session ID for standalone handler usage (fallback)
        this.sessionId = uuidv7();
    }
    normalizeUsage(usage, _model) {
        if (!usage)
            return undefined;
        const inputDetails = usage.input_tokens_details ?? usage.prompt_tokens_details;
        const hasCachedTokens = typeof inputDetails?.cached_tokens === "number";
        const hasCacheMissTokens = typeof inputDetails?.cache_miss_tokens === "number";
        const cachedFromDetails = hasCachedTokens ? inputDetails.cached_tokens : 0;
        const missFromDetails = hasCacheMissTokens ? inputDetails.cache_miss_tokens : 0;
        let totalInputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
        if (totalInputTokens === 0 && inputDetails && (cachedFromDetails > 0 || missFromDetails > 0)) {
            totalInputTokens = cachedFromDetails + missFromDetails;
        }
        const totalOutputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
        const cacheWriteTokens = usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? 0;
        const cacheReadTokens = usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cached_tokens ?? cachedFromDetails ?? 0;
        const reasoningTokens = typeof usage.output_tokens_details?.reasoning_tokens === "number"
            ? usage.output_tokens_details.reasoning_tokens
            : undefined;
        // Subscription-based: no per-token costs
        const out = {
            type: "usage",
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            cacheWriteTokens,
            cacheReadTokens,
            ...(typeof reasoningTokens === "number" ? { reasoningTokens } : {}),
            totalCost: 0, // Subscription-based pricing
        };
        return out;
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const model = this.getModel();
        yield* this.handleResponsesApiMessage(model, systemPrompt, messages, metadata, metadata?.abortSignal);
    }
    async *handleResponsesApiMessage(model, systemPrompt, messages, metadata, abortSignal) {
        // Reset state for this request
        this.lastResponseOutput = undefined;
        this.lastResponseId = undefined;
        this.pendingToolCallId = undefined;
        this.pendingToolCallName = undefined;
        this.sawTextOutputInCurrentResponse = false;
        this.sawTextDeltaInCurrentResponse = false;
        this.sawSdkEventInCurrentResponse = false;
        this.streamedToolCallIds.clear();
        // Get access token from OAuth manager
        // The lookup can await credential loading, token refresh, and persistence: race it against
        // the caller's signal so a cancelled request settles immediately instead of hanging on a
        // lookup that no longer matters.
        let accessToken;
        try {
            if (abortSignal) {
                accessToken = await rejectOnAbort(openAiCodexOAuthManager.getAccessToken(), abortSignal, this.providerName);
            }
            else {
                accessToken = await openAiCodexOAuthManager.getAccessToken();
            }
        }
        catch (error) {
            // An abort landing while the lookup is pending must surface as the shared abort
            // contract, not as an authentication failure.
            // Stryker disable next-line ConditionalExpression: the false mutant needs an abort inside a microtask window no test can schedule; the non-abort-failure regression kills the true mutant
            if (isRequestAborted(error, abortSignal)) {
                throw createAbortError(this.providerName);
            }
            throw error;
        }
        if (!accessToken) {
            throw new Error(t("common:errors.openAiCodex.notAuthenticated", {
                defaultValue: "Not authenticated with OpenAI Codex. Please sign in using the OpenAI Codex OAuth flow.",
            }));
        }
        // Resolve reasoning effort
        const reasoningEffort = this.getReasoningEffort(model, metadata);
        // Format conversation
        const formattedInput = this.formatFullConversation(systemPrompt, messages);
        // Build request body
        // Per the implementation guide: Codex backend may reject some parameters
        // Notably: max_output_tokens and prompt_cache_retention may be rejected
        const effectiveSessionId = metadata?.taskId || this.sessionId;
        const baseRequestBody = this.buildRequestBody(model, formattedInput, systemPrompt, reasoningEffort, metadata);
        let requestBody;
        try {
            requestBody = RESPONSES_LITE_MODEL_IDS.has(model.id)
                ? this.buildResponsesLiteRequestBody(baseRequestBody, effectiveSessionId)
                : baseRequestBody;
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            TelemetryService.instance.captureException(new ApiProviderError(message, this.providerName, model.id, "createMessage"));
            throw error;
        }
        // Make the request with retry on auth failure
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                yield* this.executeRequest(requestBody, model, accessToken, effectiveSessionId, abortSignal);
                return;
            }
            catch (error) {
                // The caller's cancellation wins over the retry: force-refreshing a token for a
                // request that is already gone would spend a network round trip on a dead request
                // and surface the cancellation as an authentication failure.
                if (abortSignal?.aborted) {
                    throw createAbortError(this.providerName);
                }
                const message = error instanceof Error ? error.message : String(error);
                const isAuthFailure = /unauthorized|invalid token|not authenticated|authentication|401/i.test(message);
                // Retrying is only safe while nothing has come back yet. Once the SDK has emitted,
                // the service has accepted the request, so a refreshed-token retry would replay it
                // and append a second generation to output the caller already has.
                if (attempt === 0 && isAuthFailure && !this.sawSdkEventInCurrentResponse) {
                    // Force refresh the token for retry. Race the refresh against the caller's
                    // signal: an abort landing while the OAuth operation is pending must settle
                    // the request with the shared abort contract instead of leaving createMessage
                    // suspended until the refresh settles and then surfacing the authentication
                    // failure of a request that no longer exists.
                    const refreshPromise = openAiCodexOAuthManager.forceRefreshAccessToken();
                    const refreshed = abortSignal
                        ? await rejectOnAbort(refreshPromise, abortSignal, this.providerName)
                        : await refreshPromise;
                    if (!refreshed) {
                        throw new Error(t("common:errors.openAiCodex.notAuthenticated", {
                            defaultValue: "Not authenticated with OpenAI Codex. Please sign in using the OpenAI Codex OAuth flow.",
                        }));
                    }
                    accessToken = refreshed;
                    continue;
                }
                throw error;
            }
        }
    }
    buildResponsesLiteRequestBody(baseRequestBody, effectiveSessionId) {
        return transformResponsesLiteBody(baseRequestBody, effectiveSessionId);
    }
    buildRequestBody(model, formattedInput, systemPrompt, reasoningEffort, metadata) {
        const ensureAllRequired = (schema) => {
            if (!schema || typeof schema !== "object" || schema.type !== "object") {
                return schema;
            }
            const result = { ...schema };
            if (result.additionalProperties !== false) {
                result.additionalProperties = false;
            }
            if (result.properties) {
                const allKeys = Object.keys(result.properties);
                result.required = allKeys;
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
        const ensureAdditionalPropertiesFalse = (schema) => {
            if (!schema || typeof schema !== "object" || schema.type !== "object") {
                return schema;
            }
            const result = { ...schema };
            if (result.additionalProperties !== false) {
                result.additionalProperties = false;
            }
            if (result.properties) {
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
        // Per the implementation guide: Codex backend may reject max_output_tokens
        // and prompt_cache_retention, so we omit them
        const serviceTier = getOpenAiCodexServiceTier(this.options);
        const body = {
            model: model.id,
            input: formattedInput,
            stream: true,
            store: false,
            instructions: systemPrompt,
            ...(serviceTier ? { [SERVICE_TIER_KEY]: serviceTier } : {}),
            // Only include encrypted reasoning content when reasoning effort is set
            ...(reasoningEffort ? { include: ["reasoning.encrypted_content"] } : {}),
            ...(reasoningEffort
                ? {
                    reasoning: {
                        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
                        summary: "auto",
                    },
                }
                : {}),
            tools: (metadata?.tools ?? [])
                .filter((tool) => tool.type === "function")
                .map((tool) => {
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
            body.text = { verbosity: model.verbosity || "medium" };
        }
        return body;
    }
    async *executeRequest(requestBody, model, accessToken, effectiveSessionId, abortSignal) {
        // Request-local controller: a stale abort arriving after this request finishes must never
        // reach the controller of a later request, so the bridge listener captures this controller
        // directly.
        const abortController = new AbortController();
        // A caller's signal has to be linked rather than used directly, since both transports below
        // abort through the request controller. Without this the signal never reaches the wire.
        const abortFromCaller = () => abortController.abort();
        if (abortSignal) {
            if (abortSignal.aborted) {
                abortController.abort();
            }
            else {
                abortSignal.addEventListener("abort", abortFromCaller, { once: true });
            }
        }
        try {
            // Prefer OpenAI SDK streaming (same approach as openai-native) so event handling
            // is consistent across providers.
            try {
                // Get ChatGPT account ID for organization subscriptions
                // The account lookup has the same gap as the token fetch: the request-local
                // controller is already bridged to the caller's signal, so racing against it
                // settles a cancelled request immediately instead of waiting on a dead lookup.
                const accountId = await rejectOnAbort(openAiCodexOAuthManager.getAccountId(), abortController.signal, this.providerName);
                // Build Codex-specific headers. Authorization is provided by the SDK apiKey.
                const codexHeaders = this.buildCodexHeaders(model, effectiveSessionId, accountId);
                // Allow tests to inject a client. If none is injected, create one for this request.
                const client = this.client ??
                    new OpenAI({
                        apiKey: accessToken,
                        baseURL: CODEX_API_BASE_URL,
                        defaultHeaders: codexHeaders,
                        timeout: this.timeoutMs,
                    });
                const stream = (await unwrapWithRateLimitHeaders(this.providerName, client.responses.create(requestBody, {
                    signal: abortController.signal,
                    // If the SDK supports per-request overrides, ensure headers are present.
                    headers: codexHeaders,
                })));
                if (typeof stream?.[Symbol.asyncIterator] !== "function") {
                    throw new Error("OpenAI SDK did not return an AsyncIterable for Responses API streaming. Falling back to SSE.");
                }
                for await (const event of stream) {
                    if (abortController.signal.aborted) {
                        break;
                    }
                    // Set before the event is processed, not after: `processEvent` also mutates
                    // response state, so a throw from it must not replay either.
                    this.sawSdkEventInCurrentResponse = true;
                    for await (const outChunk of this.processEvent(event, model)) {
                        // The top-of-loop check covers the wire; this one covers the buffered chunks
                        // processEvent still emits for an event whose processing raced the abort. A break would let
                        // the event loop pull the stream once more before its top check sees the abort, so hand
                        // back the abort contract immediately instead.
                        if (abortController.signal.aborted)
                            throw createAbortError(this.providerName);
                        if (outChunk.type === "text") {
                            this.sawTextOutputInCurrentResponse = true;
                        }
                        yield outChunk;
                    }
                }
            }
            catch (sdkErr) {
                // The fallback is only for an SDK that could not be used at all. Once the stream has
                // emitted, the request has been accepted and its output is already with the caller,
                // so replaying it over SSE would append a second generation to the first.
                //
                // A cancellation is not a transport failure either. Falling back would spend a
                // second request on an already-aborted signal and report the cancellation as a
                // connection error.
                if (this.sawSdkEventInCurrentResponse || abortController.signal.aborted) {
                    throw sdkErr;
                }
                // Fallback to manual SSE via fetch (Codex backend).
                yield* this.makeCodexRequest(requestBody, model, accessToken, effectiveSessionId, abortController.signal);
            }
        }
        finally {
            abortSignal?.removeEventListener("abort", abortFromCaller);
        }
    }
    formatFullConversation(_systemPrompt, messages) {
        const formattedInput = [];
        for (const message of messages) {
            // Check if this is a reasoning item
            if (message.type === "reasoning") {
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
                if (content.length > 0) {
                    formattedInput.push({ role: "user", content });
                }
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
                if (content.length > 0) {
                    formattedInput.push({ role: "assistant", content });
                }
                if (toolCalls.length > 0) {
                    formattedInput.push(...toolCalls);
                }
            }
        }
        return formattedInput;
    }
    async *makeCodexRequest(requestBody, model, accessToken, effectiveSessionId, abortSignal) {
        // Per the implementation guide: route to Codex backend with Bearer token
        const url = `${CODEX_API_BASE_URL}/responses`;
        // Get ChatGPT account ID for organization subscriptions
        // The signal here is the request-local controller the caller's abort is bridged into, so a
        // cancellation lands in the lookup and settles it before the fallback fetch would start.
        const accountId = await rejectOnAbort(openAiCodexOAuthManager.getAccountId(), abortSignal, this.providerName);
        // Build headers with required Codex-specific fields
        const headers = {
            ...this.buildCodexHeaders(model, effectiveSessionId, accountId),
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessToken}`,
        };
        try {
            const response = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(requestBody),
                signal: abortSignal,
            });
            if (!response.ok) {
                const errorText = await response.text();
                let errorMessage = t("common:errors.api.apiRequestFailed", { status: response.status });
                let errorDetails = "";
                try {
                    const errorJson = JSON.parse(errorText);
                    if (errorJson.error?.message) {
                        errorDetails = errorJson.error.message;
                    }
                    else if (errorJson.message) {
                        errorDetails = errorJson.message;
                    }
                    else if (errorJson.detail) {
                        errorDetails = errorJson.detail;
                    }
                    else {
                        errorDetails = errorText;
                    }
                }
                catch {
                    errorDetails = errorText;
                }
                switch (response.status) {
                    case 400:
                        errorMessage = t("common:errors.openAiCodex.invalidRequest");
                        break;
                    case 401:
                        errorMessage = t("common:errors.openAiCodex.authenticationFailed");
                        break;
                    case 403:
                        errorMessage = t("common:errors.openAiCodex.accessDenied");
                        break;
                    case 404:
                        errorMessage = t("common:errors.openAiCodex.endpointNotFound");
                        break;
                    case 429:
                        errorMessage = t("common:errors.openAiCodex.rateLimitExceeded");
                        break;
                    case 500:
                    case 502:
                    case 503:
                        errorMessage = t("common:errors.openAiCodex.serviceError");
                        break;
                    default:
                        errorMessage = t("common:errors.openAiCodex.genericError", { status: response.status });
                }
                if (errorDetails) {
                    errorMessage += ` - ${errorDetails}`;
                }
                throw new Error(errorMessage);
            }
            recordProviderRateLimitHeaders(this.providerName, response.headers);
            if (!response.body) {
                throw new Error(t("common:errors.openAiCodex.noResponseBody"));
            }
            yield* this.handleStreamResponse(response.body, model, abortSignal);
        }
        catch (error) {
            // The caller cancelled, so this is not a transport fault: hand back the shared abort
            // contract instead of reporting the caller's own cancellation to telemetry or wrapping it
            // as a connection failure.
            if (abortSignal.aborted) {
                throw createAbortError(this.providerName);
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "createMessage");
            TelemetryService.instance.captureException(apiError);
            if (error instanceof Error) {
                if (error.message.includes("Codex API")) {
                    throw error;
                }
                throw new Error(t("common:errors.openAiCodex.connectionFailed", { message: error.message }));
            }
            throw new Error(t("common:errors.openAiCodex.unexpectedConnectionError"));
        }
    }
    async *handleStreamResponse(body, model, abortSignal) {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let hasContent = false;
        try {
            while (true) {
                if (abortSignal.aborted) {
                    break;
                }
                const { done, value } = await reader.read();
                if (done)
                    break;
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
                            // Capture response metadata
                            if (parsed.response?.output && Array.isArray(parsed.response.output)) {
                                this.lastResponseOutput = parsed.response.output;
                            }
                            if (parsed.response?.id) {
                                this.lastResponseId = parsed.response.id;
                            }
                            // Delegate standard event types
                            if (parsed?.type && this.coreHandledEventTypes.has(parsed.type)) {
                                // Capture tool call identity from output_item events so we can
                                // emit tool_call_partial for subsequent function_call_arguments.delta events
                                if (parsed.type === "response.output_item.added" ||
                                    parsed.type === "response.output_item.done") {
                                    const item = parsed.item;
                                    if (item && (item.type === "function_call" || item.type === "tool_call")) {
                                        const callId = item.call_id || item.tool_call_id || item.id;
                                        const name = item.name || item.function?.name || item.function_name;
                                        if (typeof callId === "string" && callId.length > 0) {
                                            this.pendingToolCallId = callId;
                                            this.pendingToolCallName = typeof name === "string" ? name : undefined;
                                        }
                                    }
                                }
                                // Some Codex streams only return tool calls (no text). Treat tool output as content.
                                if (parsed.type === "response.function_call_arguments.delta" ||
                                    parsed.type === "response.tool_call_arguments.delta" ||
                                    parsed.type === "response.output_item.added" ||
                                    parsed.type === "response.output_item.done") {
                                    hasContent = true;
                                }
                                for await (const outChunk of this.processEvent(parsed, model)) {
                                    // A cancellation landing while processEvent is still emitting must not stream the
                                    // event's remaining buffered chunks, so hand back the abort contract immediately.
                                    if (abortSignal.aborted)
                                        throw createAbortError(this.providerName);
                                    if (outChunk.type === "text" || outChunk.type === "reasoning") {
                                        hasContent = true;
                                        if (outChunk.type === "text") {
                                            this.sawTextOutputInCurrentResponse = true;
                                        }
                                    }
                                    yield outChunk;
                                }
                                continue;
                            }
                            // Handle complete response
                            if (parsed.response && parsed.response.output && Array.isArray(parsed.response.output)) {
                                for (const outputItem of parsed.response.output) {
                                    if (outputItem.type === "text" && outputItem.content) {
                                        for (const content of outputItem.content) {
                                            if (content.type === "text" && content.text) {
                                                hasContent = true;
                                                this.sawTextOutputInCurrentResponse = true;
                                                if (abortSignal.aborted)
                                                    break;
                                                yield { type: "text", text: content.text };
                                            }
                                        }
                                    }
                                    if (outputItem.type === "reasoning" && Array.isArray(outputItem.summary)) {
                                        for (const summary of outputItem.summary) {
                                            if (summary?.type === "summary_text" && typeof summary.text === "string") {
                                                hasContent = true;
                                                if (abortSignal.aborted)
                                                    break;
                                                yield { type: "reasoning", text: summary.text };
                                            }
                                        }
                                    }
                                }
                                if (parsed.response.usage) {
                                    const usageData = this.normalizeUsage(parsed.response.usage, model);
                                    if (usageData) {
                                        if (abortSignal.aborted)
                                            break;
                                        yield usageData;
                                    }
                                }
                            }
                            else if (parsed.type === "response.text.delta" ||
                                parsed.type === "response.output_text.delta") {
                                if (parsed.delta) {
                                    hasContent = true;
                                    this.sawTextOutputInCurrentResponse = true;
                                    yield { type: "text", text: parsed.delta };
                                }
                            }
                            else if ((parsed.type === "response.text.done" || parsed.type === "response.output_text.done") &&
                                !hasContent) {
                                const doneText = typeof parsed.text === "string"
                                    ? parsed.text
                                    : typeof parsed.output_text === "string"
                                        ? parsed.output_text
                                        : typeof parsed.delta === "string"
                                            ? parsed.delta
                                            : undefined;
                                if (doneText) {
                                    hasContent = true;
                                    this.sawTextOutputInCurrentResponse = true;
                                    yield { type: "text", text: doneText };
                                }
                            }
                            else if (parsed.type === "response.reasoning.delta" ||
                                parsed.type === "response.reasoning_text.delta") {
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield { type: "reasoning", text: parsed.delta };
                                }
                            }
                            else if (parsed.type === "response.reasoning_summary.delta" ||
                                parsed.type === "response.reasoning_summary_text.delta") {
                                if (parsed.delta) {
                                    hasContent = true;
                                    yield { type: "reasoning", text: parsed.delta };
                                }
                            }
                            else if (parsed.type === "response.refusal.delta") {
                                if (parsed.delta) {
                                    hasContent = true;
                                    this.sawTextOutputInCurrentResponse = true;
                                    yield { type: "text", text: `${REFUSAL_TEXT_PREFIX}${parsed.delta}` };
                                }
                            }
                            else if (parsed.type === "response.output_item.added") {
                                if (parsed.item) {
                                    if (parsed.item.type === "text" && parsed.item.text) {
                                        hasContent = true;
                                        this.sawTextOutputInCurrentResponse = true;
                                        yield { type: "text", text: parsed.item.text };
                                    }
                                    else if (parsed.item.type === "reasoning" && parsed.item.text) {
                                        hasContent = true;
                                        yield { type: "reasoning", text: parsed.item.text };
                                    }
                                    else if (parsed.item.type === "message" && parsed.item.content) {
                                        for (const content of parsed.item.content) {
                                            if (content.type === "text" && content.text) {
                                                hasContent = true;
                                                this.sawTextOutputInCurrentResponse = true;
                                                yield { type: "text", text: content.text };
                                            }
                                        }
                                    }
                                }
                            }
                            else if (parsed.type === "response.error" || parsed.type === "error") {
                                if (parsed.error || parsed.message) {
                                    throw new Error(t("common:errors.openAiCodex.apiError", {
                                        message: parsed.error?.message || parsed.message || "Unknown error",
                                    }));
                                }
                            }
                            else if (parsed.type === "response.failed") {
                                if (parsed.error || parsed.message) {
                                    throw new Error(t("common:errors.openAiCodex.responseFailed", {
                                        message: parsed.error?.message || parsed.message || "Unknown failure",
                                    }));
                                }
                            }
                            else if (parsed.type === "response.completed" || parsed.type === "response.done") {
                                if (parsed.response?.output && Array.isArray(parsed.response.output)) {
                                    this.lastResponseOutput = parsed.response.output;
                                }
                                if (parsed.response?.id) {
                                    this.lastResponseId = parsed.response.id;
                                }
                                if (!hasContent &&
                                    parsed.response &&
                                    parsed.response.output &&
                                    Array.isArray(parsed.response.output)) {
                                    for (const outputItem of parsed.response.output) {
                                        if (outputItem.type === "message" && outputItem.content) {
                                            for (const content of outputItem.content) {
                                                if (content.type === "output_text" && content.text) {
                                                    hasContent = true;
                                                    this.sawTextOutputInCurrentResponse = true;
                                                    yield { type: "text", text: content.text };
                                                }
                                            }
                                        }
                                        if (outputItem.type === "reasoning" && Array.isArray(outputItem.summary)) {
                                            for (const summary of outputItem.summary) {
                                                if (summary?.type === "summary_text" &&
                                                    typeof summary.text === "string") {
                                                    hasContent = true;
                                                    yield { type: "reasoning", text: summary.text };
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            else if (parsed.choices?.[0]?.delta?.content) {
                                hasContent = true;
                                this.sawTextOutputInCurrentResponse = true;
                                if (abortSignal.aborted)
                                    break;
                                yield { type: "text", text: parsed.choices[0].delta.content };
                            }
                            else if (parsed.item &&
                                typeof parsed.item.text === "string" &&
                                parsed.item.text.length > 0) {
                                hasContent = true;
                                this.sawTextOutputInCurrentResponse = true;
                                if (abortSignal.aborted)
                                    break;
                                yield { type: "text", text: parsed.item.text };
                            }
                            else if (parsed.usage) {
                                const usageData = this.normalizeUsage(parsed.usage, model);
                                if (usageData) {
                                    if (abortSignal.aborted)
                                        break;
                                    yield usageData;
                                }
                            }
                        }
                        catch (e) {
                            if (!(e instanceof SyntaxError)) {
                                throw e;
                            }
                        }
                    }
                    else if (line.trim() && !line.startsWith(":")) {
                        try {
                            const parsed = JSON.parse(line);
                            if (parsed.content || parsed.text || parsed.message) {
                                hasContent = true;
                                this.sawTextOutputInCurrentResponse = true;
                                if (abortSignal.aborted)
                                    break;
                                yield { type: "text", text: parsed.content || parsed.text || parsed.message };
                            }
                        }
                        catch {
                            // Not JSON, ignore
                        }
                    }
                }
            }
        }
        catch (error) {
            // The caller cancelled while the fallback stream was being read: that is not a
            // stream-processing failure, so hand back the shared abort contract instead of reporting
            // the caller's own cancellation to telemetry.
            if (abortSignal.aborted) {
                throw createAbortError(this.providerName);
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "createMessage");
            TelemetryService.instance.captureException(apiError);
            if (error instanceof Error) {
                throw new Error(t("common:errors.openAiCodex.streamProcessingError", { message: error.message }));
            }
            throw new Error(t("common:errors.openAiCodex.unexpectedStreamError"));
        }
        finally {
            reader.releaseLock();
        }
    }
    async *processEvent(event, model) {
        if (event?.response?.output && Array.isArray(event.response.output)) {
            this.lastResponseOutput = event.response.output;
        }
        if (event?.response?.id) {
            this.lastResponseId = event.response.id;
        }
        // Handle text deltas
        if (event?.type === "response.text.delta" || event?.type === "response.output_text.delta") {
            if (event?.delta) {
                this.sawTextDeltaInCurrentResponse = true;
                this.sawTextOutputInCurrentResponse = true;
                yield { type: "text", text: event.delta };
            }
            return;
        }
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
        // Handle reasoning deltas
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
                yield { type: "text", text: `${REFUSAL_TEXT_PREFIX}${event.delta}` };
            }
            return;
        }
        // Handle tool/function call deltas
        if (event?.type === "response.tool_call_arguments.delta" ||
            event?.type === "response.function_call_arguments.delta") {
            const callId = event.call_id || event.tool_call_id || event.id || this.pendingToolCallId;
            const name = event.name || event.function_name || this.pendingToolCallName;
            const args = event.delta || event.arguments;
            // Codex/Responses may stream tool-call arguments, but these delta events are not guaranteed
            // to include a stable id/name. Avoid emitting incomplete tool_call_partial chunks because
            // NativeToolCallParser requires a name to start a call.
            if (typeof callId === "string" && callId.length > 0 && typeof name === "string" && name.length > 0) {
                this.streamedToolCallIds.add(callId);
                yield {
                    type: "tool_call_partial",
                    index: event.index ?? 0,
                    id: callId,
                    name,
                    arguments: typeof args === "string" ? args : "",
                };
            }
            return;
        }
        // Handle tool/function call completion
        if (event?.type === "response.tool_call_arguments.done" ||
            event?.type === "response.function_call_arguments.done") {
            return;
        }
        // Handle output item events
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
                // for function_call/tool_call items. The streaming path handles tool calls via:
                // 1. tool_call_partial events during argument deltas
                // 2. NativeToolCallParser.finalizeRawChunks() at stream end emitting tool_call_end
                // 3. NativeToolCallParser.finalizeStreamingToolCall() creating the final ToolUse
                // Emitting tool_call here would cause duplicate tool rendering.
            }
            return;
        }
        // Handle completion events
        if (event?.type === "response.done" || event?.type === "response.completed") {
            // Some Codex variants only provide assistant text in the final completed payload.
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
        // Fallbacks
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
        const reasoningDisabled = configured === "disable" || configured === "none" || this.options.enableReasoningEffort === false;
        if (reasoningDisabled && !model.info.requiredReasoningEffort)
            return undefined;
        if (Array.isArray(supported)) {
            if (!reasoningDisabled && configured && supported.includes(configured))
                return configured;
            return fallback && fallback !== "none" && supported.includes(fallback) ? fallback : undefined;
        }
        const selected = configured === "disable" ? fallback : (configured ?? fallback);
        return selected && selected !== "none" ? selected : undefined;
    }
    buildCodexHeaders(model, effectiveSessionId, accountId) {
        const usesResponsesLite = RESPONSES_LITE_MODEL_IDS.has(model.id);
        return {
            originator: "zoo-code",
            session_id: effectiveSessionId,
            "User-Agent": `zoo-code/${Package.version} (${os.platform()} ${os.release()}; ${os.arch()}) node/${process.version.slice(1)}`,
            ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
            ...(usesResponsesLite
                ? {
                    "session-id": effectiveSessionId,
                    "x-openai-internal-codex-responses-lite": "true",
                }
                : {}),
            ...(model.id === LUNA_MODEL_ID
                ? {
                    "x-session-affinity": effectiveSessionId,
                    version: LUNA_CODEX_VERSION,
                }
                : {}),
        };
    }
    getModel() {
        const modelId = this.options.apiModelId;
        const id = modelId && modelId in openAiCodexModels ? modelId : openAiCodexDefaultModelId;
        const info = openAiCodexModels[id];
        const params = getModelParams({
            format: "openai",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: 0,
        });
        return { id, info, ...params };
    }
    getEncryptedContent() {
        if (!this.lastResponseOutput)
            return undefined;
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
     * The Codex subscription endpoint only accepts streaming requests - a body with `stream: false`
     * is rejected with `Stream must be set to true` - so a one-shot completion is the streaming
     * request with its text chunks joined back together.
     *
     * Going through `handleResponsesApiMessage` rather than issuing its own request is what keeps
     * the OAuth refresh-and-retry, the SDK-then-SSE fallback, the Luna body and the service tier
     * from having to be duplicated here.
     */
    async completePrompt(prompt, options) {
        // Fast-fail if the caller's stop signal already fired before we started: a cancelled
        // request must not spend the OAuth setup (token and account fetch) or an SDK request on
        // a completion that is already gone.
        throwIfAborted(options?.abortSignal);
        // Merge an optional timeout into the caller's abort signal so a timeout cancels the
        // completion the same way an external abort does (timeoutMs <= 0 disables it).
        const requestSignal = mergeAbortSignalAndTimeout(options?.abortSignal, options?.timeoutMs);
        try {
            const model = this.getModel();
            // Only the answer is wanted. Reasoning is deliberately dropped rather than concatenated:
            // the prompt enhancer writes this straight into the input box.
            let text = "";
            const stream = this.handleResponsesApiMessage(model, "", [{ role: "user", content: prompt }], 
            // `taskId` is required, and resolves to the same session id this used to send
            // directly, so `prompt_cache_key` is unchanged.
            { taskId: this.sessionId }, requestSignal);
            for await (const chunk of stream) {
                // A buffered chunk can still be pulled in the window between the abort and the
                // inner generator's own stop, so break here: post-abort output must never be
                // joined into the completion.
                // Stryker disable next-line ConditionalExpression: the false mutant needs an abort inside the yield-hop microtask window no test can schedule; the multi-chunk happy paths kill the true mutant
                if (requestSignal?.aborted) {
                    break;
                }
                // Refusals are streamed as text for the chat, but they are not output: the
                // non-streaming request this replaced read `output_text`, which never carries them.
                // Keeping them would paste "[Refusal] ..." into the input box as if it were an answer.
                if (chunk.type === "text" && !chunk.text.startsWith(REFUSAL_TEXT_PREFIX)) {
                    text += chunk.text;
                }
            }
            // Both transports end quietly on abort - they break out of their loops rather than
            // throwing - so returning here would report a cancelled generation as a finished one and
            // hand the caller whatever partial text had arrived.
            if (requestSignal?.aborted) {
                throw createAbortError(this.providerName);
            }
            return text;
        }
        catch (error) {
            // Cancelling is the caller's own doing, not a provider failure, so it is neither
            // reported to telemetry nor relabelled as a completion error: a timed-out or
            // cancelled request is normalized to the shared abort contract whether the stream
            // ended quietly or the request threw.
            if (isRequestAborted(error, requestSignal)) {
                throw createAbortError(this.providerName);
            }
            const errorModel = this.getModel();
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, errorModel.id, "completePrompt");
            TelemetryService.instance.captureException(apiError);
            if (error instanceof Error) {
                throw new Error(t("common:errors.openAiCodex.completionError", { message: error.message }));
            }
            throw error;
        }
    }
}
//# sourceMappingURL=openai-codex.js.map