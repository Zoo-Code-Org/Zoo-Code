import { KIMI_CODE_BASE_URL, kimiCodeDefaultModelId, kimiCodeDefaultModelInfo, providerIdentifiers, } from "@roo-code/types";
import { kimiCodeOAuthManager } from "../../integrations/kimi-code/oauth";
import { getModelParams } from "../transform/model-params";
import { OpenAiHandler } from "./openai";
import { NOT_PROVIDED } from "./constants";
import { getModels } from "./fetchers/modelCache";
import { getKimiCodeModels } from "./fetchers/kimi-code";
const OAUTH_AUTH_METHOD = "oauth";
const API_KEY_AUTH_METHOD = "api-key";
function getHttpStatus(error) {
    if (!error || typeof error !== "object")
        return undefined;
    const candidate = error;
    return typeof candidate.status === "number"
        ? candidate.status
        : typeof candidate.cause?.status === "number"
            ? candidate.cause.status
            : undefined;
}
export class KimiCodeHandler extends OpenAiHandler {
    kimiOptions;
    models = {};
    modelDiscoveryAttempted = false;
    constructor(options) {
        super({
            ...options,
            openAiUseResponsesApi: false,
            // Kimi Code has no "Include max output tokens" control, so a value left
            // in the profile by OpenAI Compatible must not opt it in by default.
            includeMaxTokens: options.includeMaxTokens === true,
            openAiBaseUrl: KIMI_CODE_BASE_URL,
            openAiApiKey: options.kimiCodeApiKey ?? NOT_PROVIDED,
            openAiModelId: options.apiModelId ?? kimiCodeDefaultModelId,
            openAiStreamingEnabled: true,
        });
        this.kimiOptions = options;
    }
    getModelCacheScope() {
        return { urlScoped: false, keyScoped: true, authScoped: true };
    }
    async fetchModels(options) {
        return getKimiCodeModels(options.apiKey);
    }
    async resolveAccessToken(forceRefresh = false) {
        if ((this.kimiOptions.kimiCodeAuthMethod ?? OAUTH_AUTH_METHOD) === API_KEY_AUTH_METHOD) {
            if (!this.kimiOptions.kimiCodeApiKey)
                throw new Error("Kimi Code API key is required");
            return this.kimiOptions.kimiCodeApiKey;
        }
        const token = forceRefresh
            ? await kimiCodeOAuthManager.forceRefreshAccessToken()
            : await kimiCodeOAuthManager.getAccessToken();
        if (!token)
            throw new Error("Not authenticated with Kimi Code. Sign in from provider settings.");
        return token;
    }
    async prepareRequest(forceRefresh = false) {
        const accessToken = await this.resolveAccessToken(forceRefresh);
        this.client.apiKey = accessToken;
        if (!this.modelDiscoveryAttempted) {
            this.modelDiscoveryAttempted = true;
            try {
                this.models = await getModels({ provider: providerIdentifiers.kimiCode, apiKey: accessToken }, this);
            }
            catch (error) {
                // Model discovery is best-effort; preserve the configured ID and fallback metadata.
                console.debug("[KimiCode] Model discovery failed; using fallback model metadata", {
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
    }
    canRefreshOAuth() {
        return (this.kimiOptions.kimiCodeAuthMethod ?? OAUTH_AUTH_METHOD) === OAUTH_AUTH_METHOD;
    }
    async *createMessage(systemPrompt, messages, metadata) {
        await this.prepareRequest();
        try {
            yield* super.createMessage(systemPrompt, messages, metadata);
        }
        catch (error) {
            if (getHttpStatus(error) !== 401 || !this.canRefreshOAuth())
                throw error;
            await this.prepareRequest(true);
            yield* super.createMessage(systemPrompt, messages, metadata);
        }
    }
    async completePrompt(prompt) {
        await this.prepareRequest();
        try {
            return await super.completePrompt(prompt);
        }
        catch (error) {
            if (getHttpStatus(error) !== 401 || !this.canRefreshOAuth())
                throw error;
            await this.prepareRequest(true);
            return super.completePrompt(prompt);
        }
    }
    hasExplicitReasoningSelection() {
        return this.kimiOptions.reasoningEffort !== undefined;
    }
    getModel() {
        const id = this.kimiOptions.apiModelId || kimiCodeDefaultModelId;
        const info = this.models[id] ?? kimiCodeDefaultModelInfo;
        const params = getModelParams({
            format: "openai",
            modelId: id,
            model: info,
            settings: this.kimiOptions,
            defaultTemperature: 0,
        });
        return { id, info, ...params };
    }
}
//# sourceMappingURL=kimi-code.js.map