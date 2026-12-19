import { GoogleGenAI, FunctionCallingConfigMode, } from "@google/genai";
import { geminiDefaultModelId, geminiModels, ApiProviderError, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { convertAnthropicMessageToGemini } from "../transform/gemini-format";
import { t } from "i18next";
import { getModelParams } from "../transform/model-params";
import { getGeminiReasoning } from "../transform/reasoning";
import { applyAdaptiveReasoningMetadata } from "../transform/auto-reasoning";
import { BaseProvider } from "./base-provider";
import { NOT_PROVIDED } from "./constants";
import { parseVertexJsonCredentials } from "./utils/vertex-credentials";
import { createAbortError, hasUsableTimeout, isRequestAborted, throwIfAborted, toSdkTimeoutMs, } from "./utils/abort-signal";
import { RequestConfigBuilder } from "./config-builder/request-config-builder";
import { createTimeoutError } from "./utils/request-timeout";
// Gemini documents function declaration schemas as a selected OpenAPI-style
// subset with single-value `type` plus `nullable`. In practice, third-party
// MCP schemas often include broader JSON Schema metadata/composition that has
// produced opaque INVALID_ARGUMENT responses. Keep the outbound schema narrow.
const GEMINI_SCHEMA_COMPATIBILITY_DROP_KEYS = new Set([
    "$schema",
    "$id",
    "$defs",
    "additionalProperties",
    "default",
    "definitions",
]);
function sanitizeSchemaForGemini(schema, defs, activeRefs = new Set()) {
    if (!schema || typeof schema !== "object") {
        return schema;
    }
    if (Array.isArray(schema)) {
        return schema.map((item) => sanitizeSchemaForGemini(item, defs, activeRefs));
    }
    const source = schema;
    // Extract $defs / definitions from the root schema on the first call so
    // they can be used to resolve $ref entries encountered deeper in the tree.
    const resolvedDefs = defs ?? (source.$defs ?? source.definitions);
    // Resolve local JSON Pointer $ref before any other processing.
    // Without this, dropping $defs leaves dangling references that Gemini rejects.
    if (typeof source.$ref === "string" && resolvedDefs) {
        const match = source.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
        if (match) {
            const resolved = resolvedDefs[match[1]];
            if (resolved !== undefined) {
                // Recursive MCP schemas are valid JSON Schema but not something Gemini
                // can consume directly. Stop at the recursive edge so we still send a
                // finite, serializable schema instead of overflowing the stack.
                if (activeRefs.has(match[1])) {
                    return {};
                }
                activeRefs.add(match[1]);
                try {
                    return sanitizeSchemaForGemini(resolved, resolvedDefs, activeRefs);
                }
                finally {
                    activeRefs.delete(match[1]);
                }
            }
        }
    }
    const result = {};
    let nullable = source.nullable === true;
    const composition = source.anyOf ?? source.oneOf;
    if (Array.isArray(composition)) {
        const variants = composition.filter((variant) => {
            return variant && typeof variant === "object" && !Array.isArray(variant)
                ? variant.type !== "null"
                : true;
        });
        nullable = nullable || variants.length < composition.length;
        Object.assign(result, sanitizeSchemaForGemini(variants[0] ?? {}, resolvedDefs, activeRefs));
    }
    if (Array.isArray(source.allOf)) {
        for (const variant of source.allOf) {
            const sanitized = sanitizeSchemaForGemini(variant, resolvedDefs, activeRefs);
            if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
                const s = sanitized;
                // Deep-merge properties so later allOf fragments don't overwrite
                // earlier ones (last-write-wins Object.assign drops prior keys).
                if (s.properties && typeof s.properties === "object") {
                    result.properties = {
                        ...result.properties,
                        ...s.properties,
                    };
                }
                if (Array.isArray(s.required)) {
                    const existing = Array.isArray(result.required) ? result.required : [];
                    result.required = [...new Set([...existing, ...s.required])];
                }
                const { properties: _p, required: _r, ...rest } = s;
                Object.assign(result, rest);
            }
        }
    }
    for (const [key, value] of Object.entries(source)) {
        if (GEMINI_SCHEMA_COMPATIBILITY_DROP_KEYS.has(key) || key === "anyOf" || key === "oneOf" || key === "allOf") {
            continue;
        }
        if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
            // Iterate the property map directly so that property names that happen
            // to match schema keywords (e.g. "default", "additionalProperties") are
            // preserved as-is; only each property's schema value is sanitized.
            const sanitizedProperties = {};
            for (const [propName, propSchema] of Object.entries(value)) {
                sanitizedProperties[propName] = sanitizeSchemaForGemini(propSchema, resolvedDefs, activeRefs);
            }
            result.properties = {
                ...result.properties,
                ...sanitizedProperties,
            };
            continue;
        }
        if (key === "required" && Array.isArray(value)) {
            const existing = Array.isArray(result.required) ? result.required : [];
            result.required = [
                ...new Set([...existing, ...value.filter((item) => typeof item === "string")]),
            ];
            continue;
        }
        if (key === "type" && Array.isArray(value)) {
            const nonNullTypes = value.filter((item) => item !== "null");
            if (nonNullTypes.length > 0) {
                result.type = nonNullTypes[0];
            }
            nullable = nullable || nonNullTypes.length < value.length;
            continue;
        }
        result[key] = sanitizeSchemaForGemini(value, resolvedDefs, activeRefs);
    }
    if (nullable) {
        result.nullable = true;
    }
    return result;
}
// googleGeminiBaseUrl is user-editable and can reach non-HTTPS values (settings,
// imported profiles). The @google/genai client keeps API-key authentication for
// custom endpoints, so reject cleartext base URLs before any request — with a
// narrow loopback exception for local test proxies.
// A decimal octet is a 1-3 digit string; a non-numeric part also fails the
// range check, because Number() of a non-numeric string is NaN, which is not
// <= 255.
function isOctet(octet) {
    // Stryker disable next-line Regex,LogicalOperator,ConditionalExpression: equivalent mutants, new URL() rejects malformed or out-of-range octets before this check
    return /^\d{1,3}$/.test(octet) && Number(octet) <= 255;
}
// Only literal IPv4 loopback (127.0.0.0/8) qualifies: public hostnames may
// start with a "127." label (e.g. 127.example.test), which a prefix test would
// misclassify as loopback and allow cleartext. assertSecureGeminiBaseUrl has
// already parsed the URL and only reaches this for the HTTP exception, so the
// parsed hostname is passed directly; `new URL` keeps the brackets in IPv6
// hostnames, so `[::1]` is the loopback host form to compare against.
function isLoopbackHostname(hostname) {
    if (hostname === "localhost" || hostname === "[::1]") {
        return true;
    }
    const parts = hostname.split(".");
    // Stryker disable next-line ConditionalExpression: equivalent mutants, new URL() rejects non-numeric or out-of-range middle octets before this check
    return parts.length === 4 && parts[0] === "127" && isOctet(parts[1]) && isOctet(parts[2]) && isOctet(parts[3]);
}
// Throws an ApiProviderError when baseUrl is not HTTPS (loopback HTTP is the
// narrow exception, for local test proxies). The provider/model/operation
// arguments keep the structured error context consistent with the request-path
// ApiProviderError instances in this file.
function assertSecureGeminiBaseUrl(baseUrl, modelId, operation) {
    let parsed;
    try {
        parsed = new URL(baseUrl);
    }
    catch {
        throw new ApiProviderError("Invalid Google Gemini base URL (not a valid URL)", "Gemini", modelId, operation);
    }
    if (parsed.protocol === "https:") {
        return;
    }
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
        // Loopback endpoints (localhost/127.x/::1) are allowed for local test proxies.
        return;
    }
    throw new ApiProviderError("Google Gemini base URL must use HTTPS (or a loopback HTTP endpoint for local test proxies)", "Gemini", modelId, operation);
}
export class GeminiHandler extends BaseProvider {
    options;
    client;
    lastThoughtSignature;
    lastResponseId;
    providerName = "Gemini";
    constructor({ isVertex, ...options }) {
        super();
        this.options = options;
        const project = this.options.vertexProjectId ?? NOT_PROVIDED;
        const location = this.options.vertexRegion ?? NOT_PROVIDED;
        const apiKey = this.options.geminiApiKey ?? NOT_PROVIDED;
        const parsedVertexCredentials = parseVertexJsonCredentials(this.options.vertexJsonCredentials);
        this.client = parsedVertexCredentials
            ? new GoogleGenAI({
                vertexai: true,
                project,
                location,
                googleAuthOptions: {
                    credentials: parsedVertexCredentials,
                },
            })
            : this.options.vertexKeyFile
                ? new GoogleGenAI({
                    vertexai: true,
                    project,
                    location,
                    googleAuthOptions: { keyFile: this.options.vertexKeyFile },
                })
                : isVertex
                    ? new GoogleGenAI({ vertexai: true, project, location })
                    : new GoogleGenAI({ apiKey });
    }
    async *createMessage(systemInstruction, messages, metadata) {
        const { id: model, info, reasoning: baseThinkingConfig, maxTokens } = this.getModel();
        // Reset per-request metadata that we persist into apiConversationHistory.
        this.lastThoughtSignature = undefined;
        this.lastResponseId = undefined;
        // For hybrid/budget reasoning models (e.g. Gemini 2.5 Pro), respect user-configured
        // modelMaxTokens so the ThinkingBudget slider can control the cap. For effort-only or
        // standard models (like gemini-3-pro-preview), ignore any stale modelMaxTokens and
        // default to the model's computed maxTokens from getModelMaxOutputTokens.
        const isHybridReasoningModel = info.supportsReasoningBudget || info.requiredReasoningBudget;
        const thinkingConfig = !isHybridReasoningModel &&
            metadata?.reasoningEffort &&
            this.options.reasoningEffort === undefined &&
            this.options.enableReasoningEffort !== false
            ? (getGeminiReasoning({
                model: info,
                reasoningBudget: undefined,
                reasoningEffort: metadata.reasoningEffort,
                settings: applyAdaptiveReasoningMetadata(this.options, metadata),
            }) ?? baseThinkingConfig)
            : baseThinkingConfig;
        const maxOutputTokens = isHybridReasoningModel
            ? (this.options.modelMaxTokens ?? maxTokens ?? undefined)
            : (maxTokens ?? undefined);
        // Gemini 3 validates thought signatures for tool/function calling steps.
        // We must round-trip the signature when tools are in use, even if the user chose
        // a minimal thinking level (or thinkingConfig is otherwise absent).
        const includeThoughtSignatures = Boolean(thinkingConfig) || Boolean(metadata?.tools?.length);
        const geminiMessages = messages.filter((message) => {
            const meta = message;
            if (meta.type === "reasoning") {
                return false;
            }
            return true;
        });
        // Build a map of tool IDs to names from previous messages
        // This is needed because Anthropic's tool_result blocks only contain the ID,
        // but Gemini requires the name in functionResponse
        const toolIdToName = new Map();
        for (const message of messages) {
            if (Array.isArray(message.content)) {
                for (const block of message.content) {
                    if (block.type === "tool_use") {
                        toolIdToName.set(block.id, block.name);
                    }
                }
            }
        }
        const contents = geminiMessages
            .map((message) => convertAnthropicMessageToGemini(message, { includeThoughtSignatures, toolIdToName }))
            .flat();
        // Gemini rejects requests that end with a model turn, including on Vertex.
        // Keep the history and request a continuation with a nonempty user turn.
        if (contents.at(-1)?.role === "model") {
            contents.push({ role: "user", parts: [{ text: "Please continue." }] });
        }
        // Tools are always present (minimum ALWAYS_AVAILABLE_TOOLS).
        // Google built-in tools (Grounding, URL Context) are mutually exclusive
        // with function declarations in the Gemini API, so we always use
        // function declarations when tools are provided.
        const functionDeclarations = (metadata?.tools ?? []).map((tool) => ({
            name: tool.function.name,
            description: tool.function.description,
            parametersJsonSchema: sanitizeSchemaForGemini(tool.function.parameters),
        }));
        const availableFunctionNameSet = new Set(functionDeclarations.map((declaration) => declaration.name));
        const tools = [
            {
                functionDeclarations,
            },
        ];
        // Determine temperature respecting model capabilities and defaults:
        // - If supportsTemperature is explicitly false, ignore user overrides
        //   and pin to the model's defaultTemperature (or omit if undefined).
        // - Otherwise, allow the user setting to override, falling back to model default,
        //   then to 1 for Gemini provider default.
        const supportsTemperature = info.supportsTemperature !== false;
        const temperatureConfig = supportsTemperature
            ? (this.options.modelTemperature ?? info.defaultTemperature ?? 1)
            : info.defaultTemperature;
        // Reject cleartext (non-loopback) base URLs before building the request so the
        // API key is never sent over an insecure endpoint.
        if (this.options.googleGeminiBaseUrl) {
            assertSecureGeminiBaseUrl(this.options.googleGeminiBaseUrl, model, "createMessage");
        }
        const config = {
            systemInstruction,
            httpOptions: this.options.googleGeminiBaseUrl ? { baseUrl: this.options.googleGeminiBaseUrl } : undefined,
            thinkingConfig,
            maxOutputTokens,
            temperature: temperatureConfig,
            ...(tools.length > 0 ? { tools } : {}),
        };
        // Do not pass metadata.allowedFunctionNames to Gemini. Live API testing showed
        // that allowedFunctionNames triggers a generic 400 INVALID_ARGUMENT at 26 or more
        // names. It can also
        // reject prior function calls if their names are absent from the current
        // allowed list. We still pass all declarations for history compatibility;
        // mode/tool restrictions are enforced by the tool execution layer.
        if (metadata?.tool_choice) {
            const choice = metadata.tool_choice;
            let mode;
            let allowedFunctionNames;
            if (choice === "auto") {
                mode = FunctionCallingConfigMode.AUTO;
            }
            else if (choice === "none") {
                mode = FunctionCallingConfigMode.NONE;
            }
            else if (choice === "required") {
                // "required" means the model must call at least one tool; Gemini uses ANY for this.
                mode = FunctionCallingConfigMode.ANY;
            }
            else if (typeof choice === "object" && "function" in choice && choice.type === "function") {
                const selectedToolName = choice.function.name;
                if (availableFunctionNameSet.has(selectedToolName)) {
                    mode = FunctionCallingConfigMode.ANY;
                    allowedFunctionNames = [selectedToolName];
                }
                else {
                    mode = FunctionCallingConfigMode.AUTO;
                }
            }
            else {
                // Fall back to AUTO for unknown values to avoid unintentionally broadening tool access.
                mode = FunctionCallingConfigMode.AUTO;
            }
            config.toolConfig = {
                functionCallingConfig: {
                    mode,
                    ...(allowedFunctionNames ? { allowedFunctionNames } : {}),
                },
            };
        }
        // Fast-fail if the request was already aborted before building.
        throwIfAborted(metadata?.abortSignal);
        // The request-local controller is the provider-owned abort handle; the
        // signal the SDK receives merges it with the external Task signal
        // (AbortSignal.any inside RequestConfigBuilder), so external aborts
        // cancel the in-flight request without manual listener management.
        const requestBuilder = new RequestConfigBuilder();
        requestBuilder.addMergedSignal(new AbortController(), metadata);
        const requestSignal = requestBuilder.getOption("signal");
        const params = {
            model,
            contents,
            config: requestSignal ? { ...config, abortSignal: requestSignal } : config,
        };
        try {
            const result = await this.client.models.generateContentStream(params);
            let lastUsageMetadata;
            let pendingGroundingMetadata;
            let finalResponse;
            // Gemini provides no call ID, so one is synthesized here. The
            // request-unique component keeps persisted pending-action IDs (#1714)
            // distinct across requests even though the counter restarts at zero.
            const toolCallRequestId = crypto.randomUUID();
            let toolCallCounter = 0;
            for await (const chunk of result) {
                // Stop consuming buffered chunks once the request is aborted (the
                // SDK iterator may keep delivering buffered content after abort).
                if (requestSignal?.aborted) {
                    break;
                }
                // Track the final structured response (per SDK pattern: candidate.finishReason)
                if (chunk.candidates && chunk.candidates[0]?.finishReason) {
                    finalResponse = chunk;
                }
                // Process candidates and their parts to separate thoughts from content
                if (chunk.candidates && chunk.candidates.length > 0) {
                    const candidate = chunk.candidates[0];
                    if (candidate.groundingMetadata) {
                        pendingGroundingMetadata = candidate.groundingMetadata;
                    }
                    if (candidate.content && candidate.content.parts) {
                        for (const part of candidate.content.parts) {
                            // Capture thought signatures so they can be persisted into API history.
                            const thoughtSignature = part.thoughtSignature;
                            // Persist thought signatures so they can be round-tripped in the next step.
                            // Gemini 3 requires this during tool calling; other Gemini thinking models
                            // benefit from it for continuity.
                            if (includeThoughtSignatures && thoughtSignature) {
                                this.lastThoughtSignature = thoughtSignature;
                            }
                            if (part.thought) {
                                // This is a thinking/reasoning part
                                if (part.text) {
                                    // Re-check before emitting: the consumer may have aborted
                                    // while processing a previously yielded part of this chunk.
                                    throwIfAborted(requestSignal);
                                    yield { type: "reasoning", text: part.text };
                                }
                            }
                            else if (part.functionCall) {
                                // Gemini sends complete function calls in a single chunk
                                // Emit as partial chunks for consistent handling with NativeToolCallParser
                                const callId = `${part.functionCall.name}-${toolCallRequestId}-${toolCallCounter}`;
                                const args = JSON.stringify(part.functionCall.args);
                                // Emit name first
                                throwIfAborted(requestSignal);
                                yield {
                                    type: "tool_call_partial",
                                    index: toolCallCounter,
                                    id: callId,
                                    name: part.functionCall.name,
                                    arguments: undefined,
                                };
                                // Then emit arguments
                                throwIfAborted(requestSignal);
                                yield {
                                    type: "tool_call_partial",
                                    index: toolCallCounter,
                                    id: callId,
                                    name: undefined,
                                    arguments: args,
                                };
                                toolCallCounter++;
                            }
                            else {
                                // This is regular content
                                if (part.text) {
                                    throwIfAborted(requestSignal);
                                    yield { type: "text", text: part.text };
                                }
                            }
                        }
                    }
                }
                // Fallback to the original text property if no candidates structure
                // (no pre-yield guard here: this is the only yield of a fallback
                // chunk, and the top-of-loop check runs without a suspension point
                // before it).
                else if (chunk.text) {
                    yield { type: "text", text: chunk.text };
                }
                if (chunk.usageMetadata) {
                    lastUsageMetadata = chunk.usageMetadata;
                }
            }
            // An aborted request must surface as an AbortError, not as a normal
            // stream completion: the top-of-loop break (or a swallowed mid-stream
            // abort) ends the loop without throwing otherwise.
            throwIfAborted(requestSignal);
            if (finalResponse?.responseId) {
                // Capture responseId so Task.addToApiConversationHistory can store it
                // alongside the assistant message in api_history.json.
                this.lastResponseId = finalResponse.responseId;
            }
            if (pendingGroundingMetadata) {
                const sources = this.extractGroundingSources(pendingGroundingMetadata);
                if (sources.length > 0) {
                    yield { type: "grounding", sources };
                }
            }
            if (lastUsageMetadata) {
                const inputTokens = lastUsageMetadata.promptTokenCount ?? 0;
                const outputTokens = lastUsageMetadata.candidatesTokenCount ?? 0;
                const cacheReadTokens = lastUsageMetadata.cachedContentTokenCount;
                const reasoningTokens = lastUsageMetadata.thoughtsTokenCount;
                yield {
                    type: "usage",
                    inputTokens,
                    outputTokens,
                    cacheReadTokens,
                    reasoningTokens,
                    totalCost: this.calculateCost({
                        info,
                        inputTokens,
                        outputTokens,
                        cacheReadTokens,
                        reasoningTokens,
                    }),
                };
            }
        }
        catch (error) {
            // Aborted request: covers both the external signal and SDK-native
            // abort errors that may surface before the signal flag propagates.
            if (isRequestAborted(error, metadata?.abortSignal)) {
                throw createAbortError("Gemini");
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, model, "createMessage");
            TelemetryService.instance.captureException(apiError);
            if (error instanceof Error) {
                throw new Error(t("common:errors.gemini.generate_stream", { error: error.message }));
            }
            throw error;
        }
    }
    getModel() {
        const modelId = this.options.apiModelId;
        let id;
        let info;
        if (modelId && Object.hasOwn(geminiModels, modelId)) {
            id = modelId;
            info = geminiModels[modelId];
        }
        else if (modelId && modelId.toLowerCase().startsWith("gemini-")) {
            // Honor a custom/unlisted Gemini model id (e.g. a newly released model
            // not yet in `geminiModels`) instead of silently falling back to the
            // default. This mirrors the settings UI's "use custom model" option and
            // the `useSelectedModel` hook, which both keep the configured id. Ids
            // that don't look like Gemini models still fall back below.
            id = modelId;
            // Use the default model's structural info as a baseline, but drop the
            // pricing fields we can't verify for an unknown model so cost reporting
            // shows "unknown" (calculateCost returns undefined) instead of charging
            // the default model's rates against a different model.
            info = {
                ...geminiModels[geminiDefaultModelId],
                inputPrice: undefined,
                outputPrice: undefined,
                cacheReadsPrice: undefined,
                cacheWritesPrice: undefined,
                tiers: undefined,
            };
        }
        else {
            id = geminiDefaultModelId;
            info = geminiModels[geminiDefaultModelId];
        }
        const params = getModelParams({
            format: "gemini",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: info.defaultTemperature ?? 1,
        });
        // Gemini models perform better with the edit tool instead of apply_diff.
        info = {
            ...info,
            excludedTools: [...new Set([...(info.excludedTools || []), "apply_diff"])],
            includedTools: [...new Set([...(info.includedTools || []), "edit"])],
        };
        // The `:thinking` suffix indicates that the model is a "Hybrid"
        // reasoning model and that reasoning is required to be enabled.
        // The actual model ID honored by Gemini's API does not have this
        // suffix.
        return { id: id.endsWith(":thinking") ? id.replace(":thinking", "") : id, info, ...params };
    }
    extractGroundingSources(groundingMetadata) {
        const chunks = groundingMetadata?.groundingChunks;
        if (!chunks) {
            return [];
        }
        return chunks
            .map((chunk) => {
            const uri = chunk.web?.uri;
            const title = chunk.web?.title || uri || "Unknown Source";
            if (uri) {
                return {
                    title,
                    url: uri,
                };
            }
            return null;
        })
            .filter((source) => source !== null);
    }
    extractCitationsOnly(groundingMetadata) {
        const sources = this.extractGroundingSources(groundingMetadata);
        if (sources.length === 0) {
            return null;
        }
        const citationLinks = sources.map((source, i) => `[${i + 1}](${source.url})`);
        return citationLinks.join(", ");
    }
    async completePrompt(prompt, options) {
        // Fast-fail if the request was already aborted before building.
        throwIfAborted(options?.abortSignal);
        const { id: model, info } = this.getModel();
        // Per the abort-signal series contract, timeoutMs <= 0/non-finite means 'no
        // per-request timeout': the option is omitted entirely (some SDKs treat 0 as an
        // immediate timeout). The shared helper rounds fractions up and caps the delay at
        // the Node timer maximum.
        const requestTimeoutMs = hasUsableTimeout(options?.timeoutMs) ? toSdkTimeoutMs(options.timeoutMs) : undefined;
        try {
            const supportsTemperature = info.supportsTemperature !== false;
            const temperatureConfig = supportsTemperature
                ? (this.options.modelTemperature ?? info.defaultTemperature ?? 1)
                : info.defaultTemperature;
            const httpOpts = {};
            if (requestTimeoutMs !== undefined) {
                httpOpts.timeout = requestTimeoutMs;
            }
            if (this.options.googleGeminiBaseUrl) {
                httpOpts.baseUrl = this.options.googleGeminiBaseUrl;
            }
            // Reject cleartext (non-loopback) base URLs before building the request so the
            // API key is never sent over an insecure endpoint.
            if (this.options.googleGeminiBaseUrl) {
                // Stryker disable next-line StringLiteral: completePrompt's catch reads only .message from the thrown error before building its own telemetry error, so this operation argument is unobservable
                assertSecureGeminiBaseUrl(this.options.googleGeminiBaseUrl, model, "completePrompt");
            }
            const promptConfig = {
                httpOptions: Object.keys(httpOpts).length > 0 ? httpOpts : undefined,
                temperature: temperatureConfig,
            };
            // @google/genai expects request cancellation on config.abortSignal
            // (not httpOptions.signal), so the signal is passed directly to the config.
            if (options?.abortSignal) {
                promptConfig.abortSignal = options.abortSignal;
            }
            const request = {
                model,
                contents: [{ role: "user", parts: [{ text: prompt }] }],
                config: promptConfig,
            };
            const result = await this.client.models.generateContent(request);
            let text = result.text ?? "";
            const candidate = result.candidates?.[0];
            if (candidate?.groundingMetadata) {
                const citations = this.extractCitationsOnly(candidate.groundingMetadata);
                if (citations) {
                    text += `\n\n${t("common:errors.gemini.sources")} ${citations}`;
                }
            }
            return text;
        }
        catch (error) {
            // Aborted request: covers both the external signal and SDK-native
            // abort errors that may surface before the signal flag propagates.
            if (isRequestAborted(error, options?.abortSignal)) {
                // A live caller signal means this abort-shaped error is not a
                // cancellation: it is the configured per-request HTTP timeout
                // elapsing. Report it distinctly (same contract as the LiteLLM
                // unit) so a stalled request is not mistaken for a user stop.
                if (requestTimeoutMs !== undefined && !options?.abortSignal?.aborted) {
                    throw createTimeoutError("Gemini", "completion request");
                }
                throw createAbortError("Gemini");
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, model, "completePrompt");
            TelemetryService.instance.captureException(apiError);
            if (error instanceof Error) {
                throw new Error(t("common:errors.gemini.generate_complete_prompt", { error: error.message }));
            }
            throw error;
        }
    }
    getThoughtSignature() {
        return this.lastThoughtSignature;
    }
    getResponseId() {
        return this.lastResponseId;
    }
    calculateCost({ info, inputTokens, outputTokens, cacheReadTokens = 0, reasoningTokens = 0, }) {
        // For models with tiered pricing, prices might only be defined in tiers
        let inputPrice = info.inputPrice;
        let outputPrice = info.outputPrice;
        let cacheReadsPrice = info.cacheReadsPrice;
        // If there's tiered pricing then adjust the input and output token prices
        // based on the input tokens used.
        if (info.tiers) {
            const tier = info.tiers.find((tier) => inputTokens <= tier.contextWindow);
            if (tier) {
                inputPrice = tier.inputPrice ?? inputPrice;
                outputPrice = tier.outputPrice ?? outputPrice;
                cacheReadsPrice = tier.cacheReadsPrice ?? cacheReadsPrice;
            }
        }
        // Check if we have the required prices after considering tiers
        if (!inputPrice || !outputPrice) {
            return undefined;
        }
        // cacheReadsPrice is optional - if not defined, treat as 0
        if (!cacheReadsPrice) {
            cacheReadsPrice = 0;
        }
        // Subtract the cached input tokens from the total input tokens.
        const uncachedInputTokens = inputTokens - cacheReadTokens;
        // Bill both completion and reasoning ("thoughts") tokens as output.
        const billedOutputTokens = outputTokens + reasoningTokens;
        const cacheReadCost = cacheReadTokens > 0 ? cacheReadsPrice * (cacheReadTokens / 1_000_000) : 0;
        const inputTokensCost = inputPrice * (uncachedInputTokens / 1_000_000);
        const outputTokensCost = outputPrice * (billedOutputTokens / 1_000_000);
        const totalCost = inputTokensCost + outputTokensCost + cacheReadCost;
        const trace = {
            input: { price: inputPrice, tokens: uncachedInputTokens, cost: inputTokensCost },
            output: { price: outputPrice, tokens: billedOutputTokens, cost: outputTokensCost },
        };
        if (cacheReadTokens > 0) {
            trace.cacheRead = { price: cacheReadsPrice, tokens: cacheReadTokens, cost: cacheReadCost };
        }
        return totalCost;
    }
}
//# sourceMappingURL=gemini.js.map