import axios from "axios";
import { buildApiHandler } from "../../../api";
import { RequestyHandler } from "../../../api/providers/requesty";
import { kimiCodeAuthMethodSchema, providerIdentifiers, retiredProviderIdentifiers, RouterModelsMessageType, } from "@roo-code/types";
import { webviewMessageHandler } from "../webviewMessageHandler";
const [kimiCodeOAuthAuthMethod, kimiCodeApiKeyAuthMethod] = kimiCodeAuthMethodSchema.options;
const { getKimiCodeAccessTokenMock } = vi.hoisted(() => ({
    getKimiCodeAccessTokenMock: vi.fn(),
}));
vi.mock("../../../integrations/kimi-code/oauth", () => ({
    kimiCodeOAuthManager: {
        getAccessToken: getKimiCodeAccessTokenMock,
    },
}));
// Mock vscode (minimal)
vi.mock("vscode", () => ({
    window: {
        showErrorMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        showInformationMessage: vi.fn(),
    },
    workspace: {
        workspaceFolders: undefined,
        getConfiguration: vi.fn(() => ({
            get: vi.fn(),
            update: vi.fn(),
        })),
    },
    env: {
        clipboard: { writeText: vi.fn() },
        openExternal: vi.fn(),
    },
    commands: {
        executeCommand: vi.fn(),
    },
    Uri: {
        parse: vi.fn((s) => ({ toString: () => s })),
        file: vi.fn((p) => ({ fsPath: p })),
    },
    ConfigurationTarget: {
        Global: 1,
        Workspace: 2,
        WorkspaceFolder: 3,
    },
}));
vi.mock("axios");
// Mock modelCache getModels/flushModels used by the handler
const getModelsMock = vi.fn();
const flushModelsMock = vi.fn();
vi.mock("../../../api/providers/fetchers/modelCache", () => ({
    getModels: (...args) => getModelsMock(...args),
    flushModels: (...args) => flushModelsMock(...args),
}));
// Real handlers eagerly fetch models in their constructors, so use lightweight doubles.
// One double per provider lets tests assert each call receives its own provider's handler.
const { handlersByProvider } = vi.hoisted(() => ({
    handlersByProvider: new Map(),
}));
vi.mock("../../../api", () => ({
    buildApiHandler: vi.fn((configuration) => {
        const providerName = configuration.apiProvider;
        let handler = handlersByProvider.get(providerName);
        if (!handler) {
            handler = {
                providerName,
                getModel: vi.fn().mockReturnValue({ id: "claude-3-sonnet" }),
            };
            handlersByProvider.set(providerName, handler);
        }
        return handler;
    }),
}));
const handlerForProvider = (providerName) => {
    const handler = handlersByProvider.get(providerName);
    if (!handler) {
        throw new Error(`buildApiHandler was never called for provider "${providerName}"`);
    }
    return handler;
};
describe("webviewMessageHandler - requestRouterModels provider filter", () => {
    let mockProvider;
    afterEach(() => {
        // Every model-cache call must receive its own provider's handler.
        for (const [options, handler] of getModelsMock.mock.calls) {
            expect(handler).toBe(handlerForProvider(options.provider));
        }
        for (const [options, handler] of flushModelsMock.mock.calls) {
            expect(handler).toBe(handlerForProvider(options.provider));
        }
    });
    beforeEach(() => {
        vi.clearAllMocks();
        handlersByProvider.clear();
        mockProvider = {
            // Only methods used by this code path
            postMessageToWebview: vi.fn(),
            getState: vi.fn().mockResolvedValue({ apiConfiguration: {} }),
            contextProxy: {
                getValue: vi.fn(),
                setValue: vi.fn(),
                globalStorageUri: { fsPath: "/mock/storage" },
            },
            log: vi.fn(),
        };
        // Default mock: return distinct model maps per provider so we can verify keys
        getModelsMock.mockImplementation(async (options) => {
            switch (options?.provider) {
                case providerIdentifiers.openrouter:
                    return { "openrouter/qwen2.5": { contextWindow: 32768, supportsPromptCache: false } };
                case providerIdentifiers.requesty:
                    return { "requesty/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.vercelAiGateway:
                    return { "vercel/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.litellm:
                    return { "litellm/model": { contextWindow: 8192, supportsPromptCache: false } };
                default:
                    return {};
            }
        });
    });
    it.each([
        { baseUrl: "https://custom.example:bad/v1", valid: false },
        { baseUrl: "https://username-only@custom.example/v1", valid: false },
        { baseUrl: "https://:password-only@custom.example/v1", valid: false },
        { baseUrl: "https://router.custom.example/v1", valid: true },
    ])("replies to a Requesty refresh with the real handler: $baseUrl", async ({ baseUrl, valid }) => {
        const factory = vi.mocked(buildApiHandler);
        const originalFactory = factory.getMockImplementation();
        const originalGetModels = getModelsMock.getMockImplementation();
        const originalFlushModels = flushModelsMock.getMockImplementation();
        if (!originalFactory)
            throw new Error("Missing handler factory");
        const requesty = new RequestyHandler({ requestyBaseUrl: baseUrl, requestyApiKey: "custom-key" });
        const actualCache = await vi.importActual("../../../api/providers/fetchers/modelCache");
        const log = vi.spyOn(console, "error").mockImplementation(() => { });
        const options = { provider: providerIdentifiers.requesty, baseUrl, apiKey: "custom-key" };
        factory.mockImplementation((configuration) => {
            if (configuration.apiProvider !== providerIdentifiers.requesty)
                throw new Error("Unexpected provider");
            handlersByProvider.set(providerIdentifiers.requesty, requesty);
            return requesty;
        });
        getModelsMock.mockImplementation(actualCache.getModels);
        flushModelsMock.mockImplementation(actualCache.flushModels);
        vi.mocked(axios.get).mockResolvedValue({
            data: {
                data: [
                    {
                        id: "custom/model",
                        context_window: 8192,
                        max_output_tokens: 4096,
                        input_price: "0",
                        output_price: "0",
                        supports_caching: false,
                        supports_vision: false,
                    },
                ],
            },
        });
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                apiProvider: providerIdentifiers.requesty,
                requestyBaseUrl: baseUrl,
                requestyApiKey: "custom-key",
            },
        });
        try {
            if (valid) {
                vi.mocked(axios.get).mockResolvedValueOnce({
                    data: {
                        data: [
                            {
                                id: "stale/model",
                                context_window: 8192,
                                max_output_tokens: 4096,
                                input_price: "0",
                                output_price: "0",
                            },
                        ],
                    },
                });
                expect(await actualCache.getModels(options, requesty)).toHaveProperty("stale/model");
            }
            await webviewMessageHandler(mockProvider, {
                type: RouterModelsMessageType.requestRouterModels,
                values: { provider: providerIdentifiers.requesty, refresh: true },
            });
            expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(expect.objectContaining({
                type: RouterModelsMessageType.routerModels,
                routerModels: expect.objectContaining({
                    requesty: valid ? expect.objectContaining({ "custom/model": expect.any(Object) }) : {},
                }),
            }));
            if (valid) {
                expect(axios.get).toHaveBeenCalledWith("https://router.custom.example/v1/models", expect.objectContaining({ headers: { Authorization: "Bearer custom-key" } }));
            }
            else {
                expect(axios.get).not.toHaveBeenCalled();
                expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith(expect.objectContaining({
                    type: RouterModelsMessageType.singleRouterModelFetchResponse,
                    success: false,
                    error: "Invalid Requesty base URL setting",
                }));
            }
            const logged = log.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
            expect(logged).not.toContain(baseUrl);
            expect(logged).not.toContain("username-only");
            expect(logged).not.toContain("password-only");
        }
        finally {
            await actualCache.flushModels(options, requesty, false);
            log.mockRestore();
            if (originalGetModels)
                getModelsMock.mockImplementation(originalGetModels);
            else
                getModelsMock.mockReset();
            if (originalFlushModels)
                flushModelsMock.mockImplementation(originalFlushModels);
            else
                flushModelsMock.mockReset();
            factory.mockImplementation(originalFactory);
        }
    });
    it("returns explicit removal error for requestRooModels", async () => {
        await webviewMessageHandler(mockProvider, { type: "requestRooModels" });
        expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: RouterModelsMessageType.singleRouterModelFetchResponse,
            success: false,
            error: "Roo Code Router has been removed. Please select and configure a different provider.",
            values: { provider: retiredProviderIdentifiers.roo },
        });
    });
    it("defaults to aggregate fetching when no provider filter is sent", async () => {
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        const call = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.routerModels);
        expect(call).toBeTruthy();
        const routerModels = call[0].routerModels;
        // Aggregate handler initializes many known routers - ensure a few expected keys exist
        expect(routerModels).toHaveProperty(providerIdentifiers.openrouter);
        expect(routerModels).toHaveProperty(providerIdentifiers.requesty);
        expect(routerModels).toHaveProperty(providerIdentifiers.deepseek);
        expect(routerModels).toHaveProperty(providerIdentifiers.moonshot);
        expect(routerModels.deepseek).toEqual({});
        expect(routerModels.moonshot).toEqual({});
        expect(getModelsMock).not.toHaveBeenCalledWith(expect.objectContaining({ provider: providerIdentifiers.deepseek }), expect.anything());
        expect(getModelsMock).not.toHaveBeenCalledWith(expect.objectContaining({ provider: providerIdentifiers.moonshot }), expect.anything());
    });
    it("fetches DeepSeek models when stored DeepSeek credentials exist", async () => {
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                deepSeekApiKey: "stored-deepseek-key",
                deepSeekBaseUrl: "https://deepseek.example.com",
            },
        });
        getModelsMock.mockImplementation(async (options) => {
            if (options?.provider === providerIdentifiers.deepseek) {
                return { "deepseek-v4-flash": { contextWindow: 1_000_000, supportsPromptCache: true } };
            }
            switch (options?.provider) {
                case providerIdentifiers.openrouter:
                    return { "openrouter/qwen2.5": { contextWindow: 32768, supportsPromptCache: false } };
                case providerIdentifiers.requesty:
                    return { "requesty/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.vercelAiGateway:
                    return { "vercel/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.litellm:
                    return { "litellm/model": { contextWindow: 8192, supportsPromptCache: false } };
                default:
                    return {};
            }
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        expect(getModelsMock).toHaveBeenCalledWith({
            provider: providerIdentifiers.deepseek,
            apiKey: "stored-deepseek-key",
            baseUrl: "https://deepseek.example.com",
        }, handlerForProvider(providerIdentifiers.deepseek));
        const call = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.routerModels);
        expect(call).toBeTruthy();
        expect(call[0].routerModels.deepseek).toEqual({
            "deepseek-v4-flash": { contextWindow: 1_000_000, supportsPromptCache: true },
        });
    });
    it("posts a DeepSeek provider error and keeps an empty aggregate entry when DeepSeek fetch fails", async () => {
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                deepSeekApiKey: "stored-deepseek-key",
            },
        });
        getModelsMock.mockImplementation(async (options) => {
            if (options?.provider === providerIdentifiers.deepseek) {
                throw new Error("DeepSeek API error");
            }
            switch (options?.provider) {
                case providerIdentifiers.openrouter:
                    return { "openrouter/qwen2.5": { contextWindow: 32768, supportsPromptCache: false } };
                case providerIdentifiers.requesty:
                    return { "requesty/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.vercelAiGateway:
                    return { "vercel/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.litellm:
                    return { "litellm/model": { contextWindow: 8192, supportsPromptCache: false } };
                default:
                    return {};
            }
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: RouterModelsMessageType.singleRouterModelFetchResponse,
            success: false,
            error: "DeepSeek API error",
            values: { provider: providerIdentifiers.deepseek },
        });
        const call = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.routerModels);
        expect(call).toBeTruthy();
        expect(call[0].routerModels.deepseek).toEqual({});
    });
    it("supports filtering another single provider ('openrouter')", async () => {
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: { provider: providerIdentifiers.openrouter },
        });
        const call = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.routerModels);
        expect(call).toBeTruthy();
        const routerModels = call[0].routerModels;
        const keys = Object.keys(routerModels);
        expect(keys).toEqual([providerIdentifiers.openrouter]);
        expect(Object.keys(routerModels.openrouter || {})).toContain("openrouter/qwen2.5");
        const providersCalled = getModelsMock.mock.calls.map((c) => c[0]?.provider);
        expect(providersCalled).toEqual([providerIdentifiers.openrouter]);
        expect(getModelsMock.mock.calls[0][1]).toBe(handlerForProvider(providerIdentifiers.openrouter));
    });
    it("filters to Kimi Code and dispatches an explicit API key without reading the OAuth token", async () => {
        const kimiModels = { "kimi-for-coding": { contextWindow: 262_144, supportsPromptCache: true } };
        getModelsMock.mockResolvedValue(kimiModels);
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: {
                provider: providerIdentifiers.kimiCode,
                kimiCodeAuthMethod: kimiCodeApiKeyAuthMethod,
                kimiCodeApiKey: "preview-kimi-api-key",
            },
        });
        expect(getKimiCodeAccessTokenMock).not.toHaveBeenCalled();
        expect(getModelsMock).toHaveBeenCalledTimes(1);
        expect(getModelsMock).toHaveBeenCalledWith({
            provider: providerIdentifiers.kimiCode,
            apiKey: "preview-kimi-api-key",
        }, handlerForProvider(providerIdentifiers.kimiCode));
        const response = mockProvider.postMessageToWebview.mock.calls.find((call) => call[0]?.type === RouterModelsMessageType.routerModels);
        expect(response).toBeDefined();
        if (!response)
            throw new Error("Expected routerModels response");
        expect(response[0].routerModels).toEqual({ [providerIdentifiers.kimiCode]: kimiModels });
    });
    it("filters to Kimi Code and dispatches the OAuth access token", async () => {
        getKimiCodeAccessTokenMock.mockResolvedValue("kimi-oauth-token");
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: {
                provider: providerIdentifiers.kimiCode,
                kimiCodeAuthMethod: kimiCodeOAuthAuthMethod,
            },
        });
        expect(getKimiCodeAccessTokenMock).toHaveBeenCalledTimes(1);
        expect(getModelsMock).toHaveBeenCalledTimes(1);
        expect(getModelsMock).toHaveBeenCalledWith({
            provider: providerIdentifiers.kimiCode,
            apiKey: "kimi-oauth-token",
        }, handlerForProvider(providerIdentifiers.kimiCode));
    });
    it("excludes Kimi Code from model fetching when OAuth has no access token", async () => {
        getKimiCodeAccessTokenMock.mockResolvedValue(null);
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: {
                provider: providerIdentifiers.kimiCode,
                kimiCodeAuthMethod: kimiCodeOAuthAuthMethod,
            },
        });
        expect(getKimiCodeAccessTokenMock).toHaveBeenCalledTimes(1);
        expect(getModelsMock).not.toHaveBeenCalled();
        const response = mockProvider.postMessageToWebview.mock.calls.find((call) => call[0]?.type === RouterModelsMessageType.routerModels);
        expect(response).toBeDefined();
        if (!response)
            throw new Error("Expected routerModels response");
        expect(response[0].routerModels).toEqual({});
    });
    it("flushes cache when LiteLLM credentials are provided in message values", async () => {
        // Provide LiteLLM credentials via message.values (simulating Refresh Models button)
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: {
                litellmApiKey: "test-api-key",
                litellmBaseUrl: "http://localhost:4000",
            },
        });
        // flushModels should have been called for litellm with refresh=true and credentials
        expect(flushModelsMock).toHaveBeenCalledWith({ provider: providerIdentifiers.litellm, apiKey: "test-api-key", baseUrl: "http://localhost:4000" }, handlerForProvider(providerIdentifiers.litellm), true);
        // getModels should have been called with the provided credentials
        const litellmCalls = getModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.litellm);
        expect(litellmCalls.length).toBe(1);
        expect(litellmCalls[0][0]).toEqual({
            provider: providerIdentifiers.litellm,
            apiKey: "test-api-key",
            baseUrl: "http://localhost:4000",
        });
        expect(litellmCalls[0][1]).toBe(handlerForProvider(providerIdentifiers.litellm));
    });
    it("does not flush cache when using stored LiteLLM credentials", async () => {
        // Provide stored credentials via apiConfiguration
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                litellmApiKey: "stored-api-key",
                litellmBaseUrl: "http://stored:4000",
            },
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        // flushModels should NOT have been called for litellm
        const litellmFlushCalls = flushModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.litellm);
        expect(litellmFlushCalls.length).toBe(0);
        // getModels should still have been called with stored credentials
        const litellmCalls = getModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.litellm);
        expect(litellmCalls.length).toBe(1);
        expect(litellmCalls[0][0]).toEqual({
            provider: providerIdentifiers.litellm,
            apiKey: "stored-api-key",
            baseUrl: "http://stored:4000",
        });
    });
    it("flushes and fetches Poe models with explicit unsaved credentials", async () => {
        const poeModels = { "claude-sonnet": { contextWindow: 200_000, supportsPromptCache: false } };
        getModelsMock.mockImplementation(async (options) => options.provider === providerIdentifiers.poe ? poeModels : {});
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: {
                poeApiKey: "new-poe-key",
                poeBaseUrl: "https://poe.example.com/v1",
            },
        });
        const poeOptions = {
            provider: providerIdentifiers.poe,
            apiKey: "new-poe-key",
            baseUrl: "https://poe.example.com/v1",
        };
        expect(flushModelsMock).toHaveBeenCalledWith(poeOptions, handlerForProvider(providerIdentifiers.poe), true);
        expect(getModelsMock).toHaveBeenCalledWith(poeOptions, handlerForProvider(providerIdentifiers.poe));
        const response = mockProvider.postMessageToWebview.mock.calls.find((call) => call[0]?.type === RouterModelsMessageType.routerModels);
        expect(response).toBeDefined();
        if (!response)
            throw new Error("Expected routerModels response");
        expect(response[0].routerModels.poe).toEqual(poeModels);
    });
    it("flushes DeepSeek models when an unsaved base URL is paired with the stored API key", async () => {
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                deepSeekApiKey: "stored-deepseek-key",
                deepSeekBaseUrl: "https://stored.deepseek.example.com",
            },
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: { deepSeekBaseUrl: "https://preview.deepseek.example.com" },
        });
        const deepSeekOptions = {
            provider: providerIdentifiers.deepseek,
            apiKey: "stored-deepseek-key",
            baseUrl: "https://preview.deepseek.example.com",
        };
        expect(flushModelsMock).toHaveBeenCalledWith(deepSeekOptions, handlerForProvider(providerIdentifiers.deepseek), true);
        expect(getModelsMock).toHaveBeenCalledWith(deepSeekOptions, handlerForProvider(providerIdentifiers.deepseek));
    });
    it("fetches Moonshot models when stored Moonshot credentials exist", async () => {
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                moonshotApiKey: "stored-moonshot-key",
                moonshotBaseUrl: "https://api.moonshot.ai/v1",
            },
        });
        getModelsMock.mockImplementation(async (options) => {
            if (options?.provider === providerIdentifiers.moonshot) {
                return { "kimi-k2-0905-preview": { contextWindow: 262144, supportsPromptCache: true } };
            }
            switch (options?.provider) {
                case providerIdentifiers.openrouter:
                    return { "openrouter/qwen2.5": { contextWindow: 32768, supportsPromptCache: false } };
                case providerIdentifiers.requesty:
                    return { "requesty/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.vercelAiGateway:
                    return { "vercel/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.litellm:
                    return { "litellm/model": { contextWindow: 8192, supportsPromptCache: false } };
                default:
                    return {};
            }
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        expect(getModelsMock).toHaveBeenCalledWith({
            provider: providerIdentifiers.moonshot,
            apiKey: "stored-moonshot-key",
            baseUrl: "https://api.moonshot.ai/v1",
        }, handlerForProvider(providerIdentifiers.moonshot));
        const call = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.routerModels);
        expect(call).toBeTruthy();
        expect(call[0].routerModels.moonshot).toEqual({
            "kimi-k2-0905-preview": { contextWindow: 262144, supportsPromptCache: true },
        });
    });
    it("flushes Moonshot cache when explicit apiKey provided via message values", async () => {
        getModelsMock.mockResolvedValue({
            "kimi-k2-0905-preview": { contextWindow: 262144, supportsPromptCache: true },
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
            values: {
                moonshotApiKey: "new-moonshot-key",
                moonshotBaseUrl: "https://api.moonshot.cn/v1",
            },
        });
        // flushModels should have been called for moonshot
        const moonshotFlushCalls = flushModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.moonshot);
        expect(moonshotFlushCalls.length).toBe(1);
        expect(moonshotFlushCalls[0][0]).toEqual({
            provider: providerIdentifiers.moonshot,
            apiKey: "new-moonshot-key",
            baseUrl: "https://api.moonshot.cn/v1",
        });
        // getModels should use the provided credentials
        const moonshotCalls = getModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.moonshot);
        expect(moonshotCalls.length).toBe(1);
        expect(moonshotCalls[0][0]).toEqual({
            provider: providerIdentifiers.moonshot,
            apiKey: "new-moonshot-key",
            baseUrl: "https://api.moonshot.cn/v1",
        });
    });
    it("does not flush Moonshot cache when using stored credentials", async () => {
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                moonshotApiKey: "stored-moonshot-key",
            },
        });
        getModelsMock.mockImplementation(async (options) => {
            if (options?.provider === providerIdentifiers.moonshot) {
                return { "kimi-k2-0905-preview": { contextWindow: 262144, supportsPromptCache: true } };
            }
            switch (options?.provider) {
                case providerIdentifiers.openrouter:
                    return { "openrouter/qwen2.5": { contextWindow: 32768, supportsPromptCache: false } };
                case providerIdentifiers.requesty:
                    return { "requesty/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.vercelAiGateway:
                    return { "vercel/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.litellm:
                    return { "litellm/model": { contextWindow: 8192, supportsPromptCache: false } };
                default:
                    return {};
            }
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        // flushModels should NOT have been called for moonshot
        const moonshotFlushCalls = flushModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.moonshot);
        expect(moonshotFlushCalls.length).toBe(0);
        // getModels should still have been called with stored credentials
        const moonshotCalls = getModelsMock.mock.calls.filter((c) => c[0]?.provider === providerIdentifiers.moonshot);
        expect(moonshotCalls.length).toBe(1);
        expect(moonshotCalls[0][0]).toEqual({
            provider: providerIdentifiers.moonshot,
            apiKey: "stored-moonshot-key",
            baseUrl: undefined,
        });
    });
    it("posts a Moonshot provider error and keeps an empty aggregate entry when fetch fails", async () => {
        mockProvider.getState.mockResolvedValue({
            apiConfiguration: {
                moonshotApiKey: "stored-moonshot-key",
            },
        });
        getModelsMock.mockImplementation(async (options) => {
            if (options?.provider === providerIdentifiers.moonshot) {
                throw new Error("Moonshot API error");
            }
            switch (options?.provider) {
                case providerIdentifiers.openrouter:
                    return { "openrouter/qwen2.5": { contextWindow: 32768, supportsPromptCache: false } };
                case providerIdentifiers.requesty:
                    return { "requesty/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.vercelAiGateway:
                    return { "vercel/model": { contextWindow: 8192, supportsPromptCache: false } };
                case providerIdentifiers.litellm:
                    return { "litellm/model": { contextWindow: 8192, supportsPromptCache: false } };
                default:
                    return {};
            }
        });
        await webviewMessageHandler(mockProvider, {
            type: RouterModelsMessageType.requestRouterModels,
        });
        // Should have posted an error for moonshot
        const errorCall = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.singleRouterModelFetchResponse &&
            c[0]?.values?.provider === providerIdentifiers.moonshot);
        expect(errorCall).toBeTruthy();
        expect(errorCall[0].success).toBe(false);
        // Aggregate entry should still be empty
        const call = mockProvider.postMessageToWebview.mock.calls.find((c) => c[0]?.type === RouterModelsMessageType.routerModels);
        expect(call).toBeTruthy();
        expect(call[0].routerModels.moonshot).toEqual({});
    });
});
//# sourceMappingURL=webviewMessageHandler.routerModels.spec.js.map