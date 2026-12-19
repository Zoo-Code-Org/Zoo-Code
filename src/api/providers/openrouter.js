import OpenAI from "openai";
import { z } from "zod";
import { ApiProviderError, openRouterDefaultModelId, openRouterDefaultModelInfo, OPENROUTER_DEFAULT_PROVIDER_NAME, OPEN_ROUTER_PROMPT_CACHING_MODELS, DEEP_SEEK_DEFAULT_TEMPERATURE, providerIdentifiers, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { convertToOpenAiMessages, sanitizeGeminiMessages, consolidateReasoningDetails, } from "../transform/openai-format";
import { normalizeMistralToolCallId } from "../transform/mistral-format";
import { convertToR1Format } from "../transform/r1-format";
import { addCacheBreakpoints as addAnthropicCacheBreakpoints } from "../transform/caching/anthropic";
import { addCacheBreakpoints as addGeminiCacheBreakpoints } from "../transform/caching/gemini";
import { resolveCacheTtl } from "../transform/caching/ttl";
import { getOpenRouterReasoning } from "../transform/reasoning";
import { getModelParams } from "../transform/model-params";
import { applyAdaptiveReasoningMetadata } from "../transform/auto-reasoning";
import { extractCacheReadTokens } from "./utils/usage-tokens";
import { getModels } from "./fetchers/modelCache";
import { getModelEndpoints } from "./fetchers/modelEndpointCache";
import { applyOpenRouterMoonshotK3Profile, getOpenRouterModels } from "./fetchers/openrouter";
import { DEFAULT_HEADERS, NOT_PROVIDED } from "./constants";
import { BaseProvider } from "./base-provider";
import { handleOpenAIError } from "./utils/error-handler";
import { generateImageWithProvider } from "./utils/image-generation";
import { applyRouterToolPreferences } from "./utils/router-tool-preferences";
// Normalized copy of the static prompt-caching allowlist for the fallback
// lookup (#2502). Aliases are stripped of their leading `~` and dots in
// version numbers are replaced with hyphens, so a request id and an allowlist
// entry match regardless of which spelling each side uses (e.g.
// `anthropic/claude-3.5-sonnet` vs `anthropic/claude-3-5-sonnet`). Built once
// at module load; the resolved ModelInfo remains the primary authority.
function normalizePromptCacheId(id) {
    return id.replace(/^~/, "").replace(/\./g, "-");
}
const OPEN_ROUTER_PROMPT_CACHING_MODELS_NORMALIZED = new Set(Array.from(OPEN_ROUTER_PROMPT_CACHING_MODELS, normalizePromptCacheId));
// Zod schema for OpenRouter error response structure (for caught exceptions)
const OpenRouterErrorResponseSchema = z.object({
    error: z
        .object({
        message: z.string().optional(),
        code: z.number().optional(),
        metadata: z
            .object({
            raw: z.string().optional(),
        })
            .optional(),
    })
        .optional(),
});
/**
 * Helper function to parse and extract error message from metadata.raw
 * metadata.raw is often a JSON encoded string that may contain .message or .error fields
 * Example structures:
 * - {"message": "Error text"}
 * - {"error": "Error text"}
 * - {"error": {"message": "Error text"}}
 * - {"type":"error","error":{"type":"invalid_request_error","message":"tools: Tool names must be unique."}}
 */
function extractErrorFromMetadataRaw(raw) {
    if (!raw) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(raw);
        // Check for common error message fields
        if (typeof parsed === "object" && parsed !== null) {
            // Check for direct message field
            if (typeof parsed.message === "string") {
                return parsed.message;
            }
            // Check for nested error.message field (e.g., Anthropic error format)
            if (typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.message === "string") {
                return parsed.error.message;
            }
            // Check for error as a string
            if (typeof parsed.error === "string") {
                return parsed.error;
            }
        }
        // If we can't extract a specific field, return the raw string
        return raw;
    }
    catch {
        // If it's not valid JSON, return as-is
        return raw;
    }
}
export class OpenRouterHandler extends BaseProvider {
    options;
    client;
    models = {};
    endpoints = {};
    currentReasoningDetails = [];
    constructor(options) {
        super();
        this.options = options;
        const baseURL = this.options.openRouterBaseUrl || "https://openrouter.ai/api/v1";
        const apiKey = this.options.openRouterApiKey ?? NOT_PROVIDED;
        this.client = new OpenAI({ baseURL, apiKey, defaultHeaders: DEFAULT_HEADERS, timeout: this.timeoutMs });
    }
    getModelCacheScope() {
        return { urlScoped: false, keyScoped: false, authScoped: false };
    }
    async fetchModels(_options, signal) {
        const fetchOpts = signal ? [{ signal }] : [];
        return getOpenRouterModels(this.options, ...fetchOpts);
    }
    /**
     * Whether the user pinned a concrete OpenRouter upstream provider. The
     * "[default]" sentinel means "let OpenRouter choose", so it behaves like no
     * selection at all.
     */
    get hasSpecificProvider() {
        return (Boolean(this.options.openRouterSpecificProvider) &&
            this.options.openRouterSpecificProvider !== OPENROUTER_DEFAULT_PROVIDER_NAME);
    }
    async ensureModelFetched(signal) {
        await this.ensureCatalogLoaded(async () => {
            await this.fetchModel();
            // fetchModel() returns model info, not the catalog, so report emptiness
            // from the catalogs it assigned: an empty response must stay retryable.
            // With a specific provider selected, the endpoint catalog is what
            // getModel() uses, so an empty endpoint response is a failed load even
            // when the model-level catalog arrived.
            const hasModels = Object.keys(this.models).length > 0;
            const hasEndpoints = Object.keys(this.endpoints).length > 0;
            return hasModels && (!this.hasSpecificProvider || hasEndpoints);
        }, signal);
    }
    getReasoningDetails() {
        return this.currentReasoningDetails.length > 0 ? this.currentReasoningDetails : undefined;
    }
    /**
     * Handle OpenRouter streaming error response and report to telemetry.
     * OpenRouter may include metadata.raw with the actual upstream provider error.
     * This method is the single capture point for mid-stream OpenRouter errors:
     * it throws the same ApiProviderError instance it captured, and
     * TelemetryService#captureException marks that instance, so an enclosing
     * catch that captures the re-thrown error is a no-op instead of a second
     * $exception event (issue #513, Bug 4).
     * The error now exposes status and the ApiProviderError name.
     * Retry messages can use status to show the localized error body.
     * @param error The error object (not wrapped - receives the error directly)
     */
    handleStreamingError(error, modelId, operation) {
        const rawErrorMessage = extractErrorFromMetadataRaw(error?.metadata?.raw) || error?.message || "Unknown error";
        const apiError = Object.assign(new ApiProviderError(error?.code === undefined
            ? rawErrorMessage
            : `${providerIdentifiers.openrouter} API Error ${error.code}: ${rawErrorMessage}`, providerIdentifiers.openrouter, modelId, operation, error?.code), { status: error?.code, error });
        TelemetryService.instance.captureException(apiError);
        throw apiError;
    }
    async *createMessage(systemPrompt, messages, metadata) {
        const model = await this.fetchModel();
        let { id: modelId, maxTokens, temperature, topP, reasoning } = model;
        if (metadata?.reasoningEffort &&
            this.options.reasoningEffort === undefined &&
            this.options.enableReasoningEffort !== false &&
            !model.info.supportsReasoningBudget) {
            reasoning =
                getOpenRouterReasoning({
                    model: model.info,
                    reasoningBudget: model.reasoningBudget,
                    reasoningEffort: metadata.reasoningEffort,
                    settings: applyAdaptiveReasoningMetadata(this.options, metadata),
                }) ?? reasoning;
        }
        // Reset reasoning_details accumulator for this request
        this.currentReasoningDetails = [];
        // OpenRouter sends reasoning tokens by default for Gemini 2.5 Pro models
        // even if you don't request them. This is not the default for
        // other providers (including Gemini), so we need to explicitly disable
        // them unless the user has explicitly configured reasoning.
        // Note: Gemini 3 models use reasoning_details format with thought signatures,
        // but we handle this via skip_thought_signature_validator injection below.
        if ((modelId === "google/gemini-2.5-pro-preview" || modelId === "google/gemini-2.5-pro") &&
            typeof reasoning === "undefined") {
            reasoning = { exclude: true };
        }
        // Convert Anthropic messages to OpenAI format.
        // Pass normalization function for Mistral compatibility (requires 9-char alphanumeric IDs)
        const isMistral = modelId.toLowerCase().includes("mistral");
        let openAiMessages = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages, isMistral ? { normalizeToolCallId: normalizeMistralToolCallId } : undefined),
        ];
        // DeepSeek highly recommends using user instead of system role.
        const isR1 = modelId.startsWith("deepseek/deepseek-r1") || modelId === "perplexity/sonar-reasoning";
        if (isR1) {
            // R1 format folds the system prompt into the first user message.
            openAiMessages = convertToR1Format([{ role: "user", content: systemPrompt }, ...messages]);
        }
        // Process reasoning_details when switching models to Gemini.
        const isGemini = modelId.startsWith("google/gemini");
        // For Gemini models with native protocol:
        // 1. Sanitize messages to handle thought signature validation issues.
        //    This must happen BEFORE fake encrypted block injection to avoid injecting for
        //    tool calls that will be dropped due to missing/mismatched reasoning_details.
        // 2. Inject fake reasoning.encrypted block for tool calls without existing encrypted reasoning.
        //    This is required when switching from other models to Gemini to satisfy API validation.
        //    Per OpenRouter documentation (conversation with Toven, Nov 2025):
        //    - Create ONE reasoning_details entry per assistant message with tool calls
        //    - Set `id` to the FIRST tool call's ID from the tool_calls array
        //    - Set `data` to "skip_thought_signature_validator" to bypass signature validation
        //    - Set `index` to 0
        // See: https://github.com/cline/cline/issues/8214
        if (isGemini) {
            // Step 1: Sanitize messages - filter out tool calls with missing/mismatched reasoning_details
            openAiMessages = sanitizeGeminiMessages(openAiMessages, modelId);
            // Step 2: Inject fake reasoning.encrypted block for tool calls that survived sanitization
            openAiMessages = openAiMessages.map((msg) => {
                if (msg.role === "assistant") {
                    const toolCalls = msg.tool_calls;
                    const existingDetails = msg.reasoning_details;
                    // Only inject if there are tool calls and no existing encrypted reasoning
                    if (toolCalls && toolCalls.length > 0) {
                        const hasEncrypted = existingDetails?.some((d) => d.type === "reasoning.encrypted") ?? false;
                        if (!hasEncrypted) {
                            // Create ONE fake encrypted block with the FIRST tool call's ID
                            // This is the documented format from OpenRouter for skipping thought signature validation
                            const fakeEncrypted = {
                                type: "reasoning.encrypted",
                                data: "skip_thought_signature_validator",
                                id: toolCalls[0].id,
                                format: "google-gemini-v1",
                                index: 0,
                            };
                            return {
                                ...msg,
                                reasoning_details: [...(existingDetails ?? []), fakeEncrypted],
                            };
                        }
                    }
                }
                return msg;
            });
        }
        // https://openrouter.ai/docs/features/prompt-caching
        // The static allowlist is a compatibility fallback for records cached
        // before the fetcher started deriving `supportsPromptCache` from the
        // model's `input_cache_read` pricing. The resolved ModelInfo is the
        // authority, so new and renamed model ids (e.g.
        // `anthropic/claude-opus-4.8`) are cacheable without a code change
        // (#2502). The fallback compares the normalized id (dots and `~`
        // aliases folded) against the normalized allowlist, so both dot and
        // hyphen spellings of a version number match in either direction.
        if (model.info.supportsPromptCache === true ||
            OPEN_ROUTER_PROMPT_CACHING_MODELS_NORMALIZED.has(normalizePromptCacheId(modelId))) {
            // OpenRouter aliases can be prefixed with `~` (e.g.
            // `~google/gemini-*-latest`), so the provider prefix must be read
            // after stripping it, or these ids would fall through to the
            // Anthropic breaker.
            const bareModelId = modelId.replace(/^~/, "");
            if (bareModelId.startsWith("google")) {
                // Gemini markers keep their default TTL: ADR-0006 scopes the knob to
                // Anthropic-shaped markers only, and Gemini has no 1h class.
                addGeminiCacheBreakpoints(systemPrompt, openAiMessages);
            }
            else if (!isR1) {
                // Capability comes from the resolved ModelInfo, never from the id.
                // R1 is excluded: the Anthropic breaker overwrites messages[0],
                // which holds the folded system prompt plus the first user turn,
                // and restoring it re-inserts the system prompt twice (or drops
                // both when the first user content is a multimodal array).
                // DeepSeek-recommended user-role folding stays untouched.
                addAnthropicCacheBreakpoints(systemPrompt, openAiMessages, resolveCacheTtl(this.options, model.info));
            }
        }
        // https://openrouter.ai/docs/transforms
        const completionParams = {
            model: modelId,
            // OpenRouter recommends a stable `session_id` for agent workflows so
            // sticky routing pins consecutive turns of one task to the same
            // endpoint, letting cache affinity form after the first request
            // instead of only after a detected cache hit (#1277).
            ...(metadata?.taskId && { session_id: metadata.taskId }),
            ...(maxTokens && maxTokens > 0 && { max_tokens: maxTokens }),
            temperature,
            top_p: topP,
            messages: openAiMessages,
            stream: true,
            // Only include provider if openRouterSpecificProvider is not "[default]".
            ...(this.options.openRouterSpecificProvider &&
                this.options.openRouterSpecificProvider !== OPENROUTER_DEFAULT_PROVIDER_NAME && {
                provider: {
                    order: [this.options.openRouterSpecificProvider],
                    only: [this.options.openRouterSpecificProvider],
                    allow_fallbacks: false,
                },
            }),
            ...(reasoning && { reasoning }),
            tools: this.convertToolsForOpenAI(metadata?.tools),
            tool_choice: metadata?.tool_choice,
        };
        // Add Anthropic beta header for fine-grained tool streaming when using Anthropic models
        const requestOptions = modelId.startsWith("anthropic/")
            ? { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } }
            : undefined;
        let stream;
        try {
            stream = await this.client.chat.completions.create(completionParams, requestOptions);
        }
        catch (error) {
            // Try to parse as OpenRouter error structure using Zod
            const parseResult = OpenRouterErrorResponseSchema.safeParse(error);
            if (parseResult.success && parseResult.data.error) {
                const openRouterError = parseResult.data;
                const rawString = openRouterError.error?.metadata?.raw;
                const parsedError = extractErrorFromMetadataRaw(rawString);
                const rawErrorMessage = parsedError || openRouterError.error?.message || "Unknown error";
                const apiError = Object.assign(new ApiProviderError(rawErrorMessage, providerIdentifiers.openrouter, modelId, "createMessage", openRouterError.error?.code), {
                    status: openRouterError.error?.code,
                    error: openRouterError.error,
                });
                TelemetryService.instance.captureException(apiError);
                throw handleOpenAIError(error, providerIdentifiers.openrouter);
            }
            else {
                // Fallback for non-OpenRouter errors
                const errorMessage = error instanceof Error ? error.message : String(error);
                const apiError = new ApiProviderError(errorMessage, providerIdentifiers.openrouter, modelId, "createMessage");
                TelemetryService.instance.captureException(apiError);
                throw handleOpenAIError(error, providerIdentifiers.openrouter);
            }
        }
        let lastUsage = undefined;
        // Accumulator for reasoning_details FROM the API.
        // We preserve the original shape of reasoning_details to prevent malformed responses.
        const reasoningDetailsAccumulator = new Map();
        // Track whether we've yielded displayable text from reasoning_details.
        // When reasoning_details has displayable content (reasoning.text or reasoning.summary),
        // we skip yielding the top-level reasoning field to avoid duplicate display.
        let hasYieldedReasoningFromDetails = false;
        const activeToolCallIds = new Set();
        for await (const chunk of stream) {
            // OpenRouter returns an error object instead of the OpenAI SDK throwing an error.
            if ("error" in chunk) {
                this.handleStreamingError(chunk.error, modelId, "createMessage");
            }
            const delta = chunk.choices[0]?.delta;
            const finishReason = chunk.choices[0]?.finish_reason;
            if (delta) {
                // Handle reasoning_details array format (used by Gemini 3, Claude, OpenAI o-series, etc.)
                // See: https://openrouter.ai/docs/use-cases/reasoning-tokens#preserving-reasoning-blocks
                // Priority: Check for reasoning_details first, as it's the newer format
                const deltaWithReasoning = delta;
                if (deltaWithReasoning.reasoning_details && Array.isArray(deltaWithReasoning.reasoning_details)) {
                    for (const detail of deltaWithReasoning.reasoning_details) {
                        const index = detail.index ?? 0;
                        const key = `${detail.type}-${index}`;
                        const existing = reasoningDetailsAccumulator.get(key);
                        if (existing) {
                            // Accumulate text/summary/data for existing reasoning detail
                            if (detail.text !== undefined) {
                                existing.text = (existing.text || "") + detail.text;
                            }
                            if (detail.summary !== undefined) {
                                existing.summary = (existing.summary || "") + detail.summary;
                            }
                            if (detail.data !== undefined) {
                                existing.data = (existing.data || "") + detail.data;
                            }
                            // Update other fields if provided
                            if (detail.id !== undefined)
                                existing.id = detail.id;
                            if (detail.format !== undefined)
                                existing.format = detail.format;
                            if (detail.signature !== undefined)
                                existing.signature = detail.signature;
                        }
                        else {
                            // Start new reasoning detail accumulation
                            reasoningDetailsAccumulator.set(key, {
                                type: detail.type,
                                text: detail.text,
                                summary: detail.summary,
                                data: detail.data,
                                id: detail.id,
                                format: detail.format,
                                signature: detail.signature,
                                index,
                            });
                        }
                        // Yield text for display (still fragmented for live streaming)
                        // Only reasoning.text and reasoning.summary have displayable content
                        // reasoning.encrypted is intentionally skipped as it contains redacted content
                        let reasoningText;
                        if (detail.type === "reasoning.text" && typeof detail.text === "string") {
                            reasoningText = detail.text;
                        }
                        else if (detail.type === "reasoning.summary" && typeof detail.summary === "string") {
                            reasoningText = detail.summary;
                        }
                        if (reasoningText) {
                            hasYieldedReasoningFromDetails = true;
                            yield { type: "reasoning", text: reasoningText };
                        }
                    }
                }
                // Handle top-level reasoning field for UI display.
                // Skip if we've already yielded from reasoning_details to avoid duplicate display.
                if ("reasoning" in delta && delta.reasoning && typeof delta.reasoning === "string") {
                    if (!hasYieldedReasoningFromDetails) {
                        yield { type: "reasoning", text: delta.reasoning };
                    }
                }
                // Emit raw tool call chunks - NativeToolCallParser handles state management
                if ("tool_calls" in delta && Array.isArray(delta.tool_calls)) {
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
                if (delta.content) {
                    yield { type: "text", text: delta.content };
                }
            }
            // Process finish_reason to emit tool_call_end events
            // This ensures tool calls are finalized even if the stream doesn't properly close
            if (finishReason === "tool_calls") {
                for (const id of activeToolCallIds) {
                    yield { type: "tool_call_end", id };
                }
                activeToolCallIds.clear();
            }
            if (chunk.usage) {
                lastUsage = chunk.usage;
            }
        }
        // After streaming completes, consolidate and store reasoning_details from the API.
        // This filters out corrupted encrypted blocks (missing `data`) and consolidates by index.
        if (reasoningDetailsAccumulator.size > 0) {
            const rawDetails = Array.from(reasoningDetailsAccumulator.values());
            this.currentReasoningDetails = consolidateReasoningDetails(rawDetails);
        }
        if (lastUsage) {
            yield {
                type: "usage",
                inputTokens: lastUsage.prompt_tokens || 0,
                outputTokens: lastUsage.completion_tokens || 0,
                cacheReadTokens: extractCacheReadTokens(lastUsage),
                cacheWriteTokens: lastUsage.prompt_tokens_details?.cache_write_tokens,
                reasoningTokens: lastUsage.completion_tokens_details?.reasoning_tokens,
                // BYOK inference is billed separately. Other routes include it in cost.
                totalCost: (lastUsage.cost ?? 0) +
                    (lastUsage.is_byok === true ? (lastUsage.cost_details?.upstream_inference_cost ?? 0) : 0),
            };
        }
    }
    async fetchModel() {
        const [models, endpoints] = await Promise.all([
            getModels({ provider: providerIdentifiers.openrouter }, this),
            getModelEndpoints({
                router: providerIdentifiers.openrouter,
                modelId: this.options.openRouterModelId,
                endpoint: this.options.openRouterSpecificProvider,
            }, this),
        ]);
        this.models = models;
        this.endpoints = endpoints;
        return this.getModel();
    }
    getModel() {
        const id = this.options.openRouterModelId ?? openRouterDefaultModelId;
        let info = this.models[id] ?? openRouterDefaultModelInfo;
        // If a specific provider is requested, use the endpoint for that provider.
        if (this.options.openRouterSpecificProvider && this.endpoints[this.options.openRouterSpecificProvider]) {
            info = this.endpoints[this.options.openRouterSpecificProvider];
        }
        // Re-apply the Moonshot K3 profile at consumption time: model records are
        // persisted in the model cache, so records cached before the profile existed
        // still carry the fabricated max_tokens value and a boolean
        // supportsReasoningEffort with no default effort.
        info = applyOpenRouterMoonshotK3Profile(id, info);
        // Apply tool preferences for models accessed through routers (OpenAI, Gemini)
        info = applyRouterToolPreferences(id, info);
        const isDeepSeekR1 = id.startsWith("deepseek/deepseek-r1") || id === "perplexity/sonar-reasoning";
        const params = getModelParams({
            format: "openrouter",
            modelId: id,
            model: info,
            settings: this.options,
            defaultTemperature: isDeepSeekR1 ? DEEP_SEEK_DEFAULT_TEMPERATURE : 0,
        });
        return { id, info, topP: isDeepSeekR1 ? 0.95 : undefined, ...params };
    }
    async completePrompt(prompt, _options) {
        const { id: modelId, maxTokens, temperature, reasoning } = await this.fetchModel();
        const completionParams = {
            model: modelId,
            max_tokens: maxTokens,
            temperature,
            messages: [{ role: "user", content: prompt }],
            stream: false,
            // Only include provider if openRouterSpecificProvider is not "[default]".
            ...(this.options.openRouterSpecificProvider &&
                this.options.openRouterSpecificProvider !== OPENROUTER_DEFAULT_PROVIDER_NAME && {
                provider: {
                    order: [this.options.openRouterSpecificProvider],
                    only: [this.options.openRouterSpecificProvider],
                    allow_fallbacks: false,
                },
            }),
            ...(reasoning && { reasoning }),
        };
        // Add Anthropic beta header for fine-grained tool streaming when using Anthropic models
        const requestOptions = modelId.startsWith("anthropic/")
            ? { headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } }
            : undefined;
        let response;
        try {
            response = await this.client.chat.completions.create(completionParams, requestOptions);
        }
        catch (error) {
            // Try to parse as OpenRouter error structure using Zod
            const parseResult = OpenRouterErrorResponseSchema.safeParse(error);
            if (parseResult.success && parseResult.data.error) {
                const openRouterError = parseResult.data;
                const rawString = openRouterError.error?.metadata?.raw;
                const parsedError = extractErrorFromMetadataRaw(rawString);
                const rawErrorMessage = parsedError || openRouterError.error?.message || "Unknown error";
                const apiError = Object.assign(new ApiProviderError(rawErrorMessage, providerIdentifiers.openrouter, modelId, "completePrompt", openRouterError.error?.code), {
                    status: openRouterError.error?.code,
                    error: openRouterError.error,
                });
                TelemetryService.instance.captureException(apiError);
                throw handleOpenAIError(error, providerIdentifiers.openrouter);
            }
            else {
                // Fallback for non-OpenRouter errors
                const errorMessage = error instanceof Error ? error.message : String(error);
                const apiError = new ApiProviderError(errorMessage, providerIdentifiers.openrouter, modelId, "completePrompt");
                TelemetryService.instance.captureException(apiError);
                throw handleOpenAIError(error, providerIdentifiers.openrouter);
            }
        }
        if ("error" in response) {
            this.handleStreamingError(response.error, modelId, "completePrompt");
        }
        const completion = response;
        return completion.choices[0]?.message?.content || "";
    }
    /**
     * Generate an image using OpenRouter's image generation API (chat completions with modalities)
     * Note: OpenRouter only supports the chat completions approach, not the /images/generations endpoint
     * @param prompt The text prompt for image generation
     * @param model The model to use for generation
     * @param apiKey The OpenRouter API key (must be explicitly provided)
     * @param inputImage Optional base64 encoded input image data URL
     * @returns The generated image data and format, or an error
     */
    async generateImage(prompt, model, apiKey, inputImage) {
        if (!apiKey) {
            return {
                success: false,
                error: "OpenRouter API key is required for image generation",
            };
        }
        const baseURL = this.options.openRouterBaseUrl || "https://openrouter.ai/api/v1";
        // OpenRouter only supports chat completions approach for image generation
        return generateImageWithProvider({
            baseURL,
            authToken: apiKey,
            model,
            prompt,
            inputImage,
        });
    }
}
//# sourceMappingURL=openrouter.js.map