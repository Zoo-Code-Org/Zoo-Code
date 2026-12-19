import OpenAI from "openai";
import { v7 as uuidv7 } from "uuid";
import { xaiDefaultModelId, xaiModels, ApiProviderError } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { convertToResponsesApiInput } from "../transform/responses-api-input";
import { processResponsesApiStream, createUsageNormalizer } from "../transform/responses-api-stream";
import { getModelParams } from "../transform/model-params";
import { getOpenAiReasoning } from "../transform/reasoning";
import { applyAdaptiveReasoningMetadata } from "../transform/auto-reasoning";
import { DEFAULT_HEADERS, NOT_PROVIDED } from "./constants";
import { BaseProvider } from "./base-provider";
import { bridgeExternalAbortSignal, createAbortError, hasUsableTimeout, toSdkTimeoutMs, isRequestAborted, } from "./utils/abort-signal";
import { handleOpenAIError } from "./utils/error-handler";
import { isMcpTool } from "../../utils/mcp-name";
const XAI_DEFAULT_TEMPERATURE = 0;
// Conservative length guard for `prompt_cache_key`: OpenAI's documented cap is 64
// chars; xAI does not document a bound for this field, so we apply the same cap.
// Task ids are uuid v7 (36 chars), so this never truncates in practice.
const XAI_MAX_PROMPT_CACHE_KEY_LENGTH = 64;
export class XAIHandler extends BaseProvider {
    options;
    client;
    providerName = "xAI";
    sessionId = uuidv7();
    constructor(options) {
        super();
        this.options = options;
        const apiKey = this.options.xaiApiKey ?? NOT_PROVIDED;
        this.client = new OpenAI({
            baseURL: "https://api.x.ai/v1",
            apiKey: apiKey,
            defaultHeaders: DEFAULT_HEADERS,
            timeout: this.timeoutMs,
        });
    }
    /**
     * Cache routing affinity key for the Responses API.
     *
     * xAI's prompt cache lives on individual servers, so every turn of one
     * conversation has to reach the same server to reuse it. For the Responses API
     * the documented lever is the body field `prompt_cache_key`; the
     * `x-grok-conv-id` header is the Chat Completions / gRPC equivalent and is not
     * read on this path.
     *
     * The task id is the longest-lived identifier available here: `Task.taskId` is
     * assigned once and restored from history on resume, so it survives restarts
     * and provider switches, which a per-handler session id does not. The handler
     * session id is the fallback for callers that send no task id, and is the sole
     * key for `completePrompt`, which carries no task metadata at all.
     *
     * Returns undefined (never an empty string) when there is nothing to key on or
     * when the model does not support prompt caching, so the field is omitted
     * rather than sent blank.
     */
    getPromptCacheKey(model, taskId) {
        if (!model.info.supportsPromptCache) {
            return undefined;
        }
        const key = taskId || this.sessionId;
        if (!key) {
            return undefined;
        }
        return key.length > XAI_MAX_PROMPT_CACHE_KEY_LENGTH ? key.slice(0, XAI_MAX_PROMPT_CACHE_KEY_LENGTH) : key;
    }
    getModel() {
        const id = this.options.apiModelId && this.options.apiModelId in xaiModels
            ? this.options.apiModelId
            : xaiDefaultModelId;
        const info = xaiModels[id];
        const params = getModelParams({
            format: "openai",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: XAI_DEFAULT_TEMPERATURE,
        });
        return { id, info, ...params };
    }
    /**
     * Map a Chat Completions tool choice to the Responses API shape so TypeScript
     * validates the provider payload (the APIs use different object forms for the
     * named-tool choices: Chat Completions nests the name under `function`/`custom`,
     * Responses API puts it at the top level). String options (auto/required/none)
     * are identical in both APIs and pass through unchanged. `allowed_tools`
     * entries keep their allowlist mode, but Chat Completions function references
     * ({ type: "function", function: { name } }) are flattened to the Responses
     * API shape ({ type: "function", name }); other entry types pass through
     * unchanged.
     */
    mapToolChoice(toolChoice) {
        if (typeof toolChoice === "string") {
            return toolChoice;
        }
        switch (toolChoice.type) {
            case "function":
                return { type: "function", name: toolChoice.function.name };
            case "custom":
                return { type: "custom", name: toolChoice.custom.name };
            case "allowed_tools":
                return {
                    type: "allowed_tools",
                    mode: toolChoice.allowed_tools.mode,
                    tools: toolChoice.allowed_tools.tools.map((entry) => {
                        // Chat Completions allowlist entries nest the function reference
                        // ({ type: "function", function: { name } }); the Responses API
                        // expects the name at the top level ({ type: "function", name }).
                        // The Chat Completions type allows open records, so a function
                        // entry can arrive malformed (missing or non-string name).
                        // Forwarding it unchanged would send the nested Chat Completions
                        // shape to the Responses API, which cannot express that allowlist
                        // entry, and how xAI handles the malformed payload is unspecified;
                        // reject it at the boundary instead.
                        if (entry["type"] === "function") {
                            const functionRef = entry["function"];
                            const name = functionRef != null && typeof functionRef === "object"
                                ? functionRef["name"]
                                : undefined;
                            if (typeof name !== "string") {
                                throw new Error('xAI: allowed_tools entry of type "function" is missing a valid function name');
                            }
                            return { type: "function", name };
                        }
                        return entry;
                    }),
                };
        }
    }
    /**
     * Convert tools from OpenAI Chat Completions format to Responses API format.
     * Chat Completions: { type: "function", function: { name, description, parameters } }
     * Responses API: { type: "function", name, description, parameters }
     *
     * Uses base provider's convertToolSchemaForOpenAI() for schema hardening
     * (additionalProperties: false, ensureAllRequired) and handles MCP tools.
     */
    mapResponseTools(tools) {
        const converted = this.convertToolsForOpenAI(tools);
        if (!converted?.length) {
            return undefined;
        }
        return converted
            .filter((tool) => tool?.type === "function")
            .map((tool) => {
            const isMcp = isMcpTool(tool.function.name);
            return {
                type: "function",
                name: tool.function.name,
                description: tool.function.description,
                parameters: isMcp
                    ? tool.function.parameters
                    : this.convertToolSchemaForOpenAI(tool.function.parameters),
                strict: !isMcp,
            };
        });
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const model = this.getModel();
        // Convert directly from Anthropic format to Responses API input format
        const input = convertToResponsesApiInput(messages);
        const responseTools = this.mapResponseTools(metadata?.tools);
        const toolChoice = metadata?.tool_choice;
        const parallelToolCalls = metadata?.parallelToolCalls;
        // Build request options
        const requestBody = {
            model: model.id,
            instructions: systemPrompt,
            input: input,
            stream: true,
            store: false, // Don't store responses server-side for privacy
            include: ["reasoning.encrypted_content"],
        };
        // Route every turn of this task to the server holding its cache.
        const promptCacheKey = this.getPromptCacheKey(model, metadata?.taskId);
        if (promptCacheKey) {
            requestBody.prompt_cache_key = promptCacheKey;
        }
        // Model params are always resolved by getModel(); send them unconditionally.
        requestBody.max_output_tokens = model.maxTokens;
        requestBody.temperature = model.temperature;
        if (responseTools) {
            requestBody.tools = responseTools;
            // Metadata carries a Chat Completions tool choice; the Responses API
            // uses its own shape, so map it explicitly instead of casting.
            requestBody.tool_choice = this.mapToolChoice(toolChoice === undefined ? "auto" : toolChoice);
            requestBody.parallel_tool_calls = parallelToolCalls ?? true;
        }
        // Pass reasoning effort for models that support it (e.g., grok-4.5, grok-3-mini).
        // The xAI Responses API uses `reasoning: { effort }` format (not `reasoning_effort`
        // which is the Chat Completions format), so we convert from the OpenAI params shape.
        const adaptiveReasoning = metadata?.reasoningEffort &&
            this.options.reasoningEffort === undefined &&
            this.options.enableReasoningEffort !== false
            ? getOpenAiReasoning({
                model: model.info,
                reasoningBudget: undefined,
                reasoningEffort: metadata.reasoningEffort,
                settings: applyAdaptiveReasoningMetadata(this.options, metadata),
            })
            : undefined;
        const resolvedReasoning = adaptiveReasoning ?? model.reasoning;
        if (resolvedReasoning) {
            requestBody.reasoning = { effort: resolvedReasoning.reasoning_effort };
        }
        // Bridge the external abort signal only after every throw-prone part of the request
        // construction (notably mapToolChoice, which rejects malformed allowed_tools entries)
        // has run: the bridge's cleanup covers the request below, not construction failures,
        // so registering earlier would leak a listener on metadata.abortSignal.
        const externalAbortSignal = metadata?.abortSignal;
        const { signal: abortSignal, dispose: removeExternalAbortListener } = bridgeExternalAbortSignal(externalAbortSignal);
        try {
            let stream;
            try {
                stream = (await this.client.responses.create(requestBody, abortSignal ? { signal: abortSignal } : undefined));
            }
            catch (error) {
                // Normalize cancellations to the contract error: the OpenAI SDK's
                // APIUserAbortError carries name "Error" and message "Request was
                // aborted.", so rethrowing it raw would leak a non-conforming shape to
                // the caller's AbortError guard.
                if (isRequestAborted(error, abortSignal)) {
                    throw createAbortError(this.providerName);
                }
                const errorMessage = error instanceof Error ? error.message : String(error);
                const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "createMessage");
                TelemetryService.instance.captureException(apiError);
                throw handleOpenAIError(error, this.providerName);
            }
            const normalizeUsage = createUsageNormalizer();
            try {
                yield* processResponsesApiStream(stream, normalizeUsage);
            }
            catch (error) {
                // An abort landing after responses.create resolved surfaces here as
                // the SDK's APIUserAbortError thrown from stream iteration (name
                // "Error", message "Request was aborted."), outside the create
                // catch above. Normalize it to the contract AbortError too, so
                // callers never classify a cancellation as a provider failure.
                if (isRequestAborted(error, abortSignal)) {
                    throw createAbortError(this.providerName);
                }
                throw error;
            }
        }
        finally {
            // Release the listener once the stream is consumed, whether the
            // request completed, failed, or the generator was closed early.
            removeExternalAbortListener?.();
        }
    }
    async completePrompt(prompt, options) {
        const model = this.getModel();
        try {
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
            const promptCacheKey = this.getPromptCacheKey(model);
            const response = await this.client.responses.create({
                model: model.id,
                input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
                store: false,
                // A completion is its own cache scope: no task metadata exists on
                // this path, so the handler session id is the whole key.
                ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
            }, Object.keys(requestOptions).length > 0 ? requestOptions : undefined);
            // output_text is a convenience field on the Responses API response
            return response.output_text || "";
        }
        catch (error) {
            // Normalize cancellations to the contract error: the OpenAI SDK's
            // APIUserAbortError carries name "Error" and message "Request was
            // aborted.", so rethrowing it raw would leak a non-conforming shape to
            // the caller's AbortError guard.
            if (isRequestAborted(error, options?.abortSignal)) {
                throw createAbortError(this.providerName);
            }
            const errorMessage = error instanceof Error ? error.message : String(error);
            const apiError = new ApiProviderError(errorMessage, this.providerName, model.id, "completePrompt");
            TelemetryService.instance.captureException(apiError);
            throw handleOpenAIError(error, this.providerName);
        }
    }
}
//# sourceMappingURL=xai.js.map