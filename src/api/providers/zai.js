import { internationalZAiDefaultModelId, mainlandZAiDefaultModelId, ZAI_DEFAULT_TEMPERATURE, zaiApiLineConfigs, getZAiModels, } from "@roo-code/types";
import { getModelMaxOutputTokens } from "../../shared/api";
import { convertToZAiFormat } from "../transform/zai-format";
import { BaseOpenAiCompatibleProvider } from "./base-openai-compatible-provider";
import { NOT_PROVIDED } from "./constants";
import { handleOpenAIError } from "./utils/error-handler";
/**
 * GLM-5.3+ models default `thinking.clear_thinking` to false (Preserved Thinking)
 * on every endpoint starting with GLM-5.4, and on the Coding Plan endpoint for
 * GLM-5.3. Zoo Code must send it explicitly so reasoning_content is kept in
 * context; see https://docs.z.ai/guides/capabilities/thinking-mode
 */
const isGlm53Model = (model) => model === "glm-5.3" || model === "glm-5.3-flash" || model === "glm-5.3-flashx" || model === "glm-5.4";
export class ZAiHandler extends BaseOpenAiCompatibleProvider {
    constructor(options) {
        const apiLine = options.zaiApiLine ?? "international_coding";
        const isChina = zaiApiLineConfigs[apiLine].isChina;
        const models = getZAiModels(apiLine);
        const defaultModelId = (isChina ? mainlandZAiDefaultModelId : internationalZAiDefaultModelId);
        super({
            ...options,
            providerName: "Z.ai",
            baseURL: zaiApiLineConfigs[apiLine].baseUrl,
            apiKey: options.zaiApiKey ?? NOT_PROVIDED,
            defaultProviderModelId: defaultModelId,
            providerModels: models,
            defaultTemperature: ZAI_DEFAULT_TEMPERATURE,
        });
    }
    /**
     * Override createStream to handle GLM thinking-capable models.
     * These models have thinking enabled by default in the API, so we need to
     * explicitly send { type: "disabled" } when the user turns off reasoning.
     */
    createStream(systemPrompt, messages, metadata, requestOptions) {
        const { info } = this.getModel();
        // Check if this is a model with thinking support (e.g. GLM-4.7, GLM-5)
        const isThinkingModel = Array.isArray(info.supportsReasoningEffort);
        if (isThinkingModel) {
            // Create the stream with our custom thinking parameter
            return this.createStreamWithThinking(systemPrompt, messages, metadata);
        }
        // For non-thinking models, use the default behavior
        return super.createStream(systemPrompt, messages, metadata, requestOptions);
    }
    /**
     * Creates a stream with explicit thinking control for GLM thinking-capable models.
     */
    createStreamWithThinking(systemPrompt, messages, metadata) {
        const { id: model, info } = this.getModel();
        const { reasoningEffort, useReasoning } = this.getReasoningSettings(info, metadata);
        const max_tokens = this.options.modelMaxTokens ||
            (getModelMaxOutputTokens({
                modelId: model,
                model: info,
                settings: this.options,
                format: "openai",
            }) ??
                undefined);
        const temperature = this.options.modelTemperature ?? info.defaultTemperature ?? this.defaultTemperature;
        // Use Z.ai format to preserve reasoning_content and merge post-tool text into tool messages
        const convertedMessages = convertToZAiFormat(messages, { mergeToolResultText: true });
        const params = {
            model,
            max_tokens,
            temperature,
            messages: [{ role: "system", content: systemPrompt }, ...convertedMessages],
            stream: true,
            stream_options: { include_usage: true },
            // Models with required reasoning stay enabled even when an old setting requests disable.
            thinking: useReasoning
                ? { type: "enabled", ...(isGlm53Model(model) && { clear_thinking: false }) }
                : { type: "disabled" },
            reasoning_effort: reasoningEffort,
            tools: this.convertToolsForOpenAI(metadata?.tools),
            tool_choice: metadata?.tool_choice,
            parallel_tool_calls: metadata?.parallelToolCalls ?? true,
        };
        try {
            return this.client.chat.completions.create(params);
        }
        catch (error) {
            throw handleOpenAIError(error, this.providerName);
        }
    }
    getReasoningSettings(info, metadata) {
        // Fall back to the model default when the resolved effort isn't supported by the model.
        const supported = info.supportsReasoningEffort;
        const raw = this.options.enableReasoningEffort === false
            ? undefined
            : (this.options.reasoningEffort ?? metadata?.reasoningEffort ?? info.reasoningEffort);
        const requiresReasoning = info.requiredReasoningEffort === true;
        const effort = requiresReasoning && (!raw || raw === "disable")
            ? info.reasoningEffort
            : raw && Array.isArray(supported) && !supported.includes(raw)
                ? info.reasoningEffort
                : raw;
        const reasoningEffort = effort && effort !== "disable" ? effort : undefined;
        return { reasoningEffort, useReasoning: requiresReasoning || reasoningEffort !== undefined };
    }
    async completePrompt(prompt, options) {
        const { id: model, info } = this.getModel();
        if (!isGlm53Model(model)) {
            return super.completePrompt(prompt, options);
        }
        const { reasoningEffort } = this.getReasoningSettings(info);
        const params = {
            model,
            messages: [{ role: "user", content: prompt }],
            temperature: this.options.modelTemperature ?? info.defaultTemperature ?? this.defaultTemperature,
            thinking: { type: "enabled", clear_thinking: false },
            reasoning_effort: reasoningEffort,
        };
        try {
            const response = await this.client.chat.completions.create(params);
            return response.choices?.[0]?.message.content || "";
        }
        catch (error) {
            throw handleOpenAIError(error, this.providerName);
        }
    }
}
//# sourceMappingURL=zai.js.map