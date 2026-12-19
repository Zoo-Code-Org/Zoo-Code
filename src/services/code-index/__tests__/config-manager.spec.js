// npx vitest services/code-index/__tests__/config-manager.spec.ts
import { CodeIndexConfigManager } from "../config-manager";
import { clearAllMocks } from "../../../test-utils/reset";
// Mock ContextProxy
vi.mock("../../../core/config/ContextProxy");
// Mock embeddingModels module
vi.mock("../../../shared/embeddingModels");
// Import mocked functions
import { getDefaultModelId, getModelDimension, getModelScoreThreshold } from "../../../shared/embeddingModels";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
// Type the mocked functions
const mockedGetDefaultModelId = vi.mocked(getDefaultModelId);
const mockedGetModelDimension = vi.mocked(getModelDimension);
const mockedGetModelScoreThreshold = vi.mocked(getModelScoreThreshold);
describe("CodeIndexConfigManager", () => {
    let mockContextProxy;
    let configManager;
    beforeEach(() => {
        // Reset mocks
        clearAllMocks();
        // Setup mock ContextProxy
        mockContextProxy = {
            getGlobalState: vi.fn(),
            getSecret: vi.fn().mockReturnValue(undefined),
            refreshSecrets: vi.fn().mockResolvedValue(undefined),
            updateGlobalState: vi.fn(),
        };
        configManager = new CodeIndexConfigManager(mockContextProxy);
    });
    // Helper function to setup secret mocking
    const setupSecretMocks = (secrets) => {
        // Mock sync secret access
        mockContextProxy.getSecret.mockImplementation((key) => {
            return secrets[key] || undefined;
        });
        // Mock refreshSecrets to update the getSecret mock with new values
        mockContextProxy.refreshSecrets.mockImplementation(async () => {
            // In real implementation, this would refresh from VSCode storage
            // For tests, we just keep the existing mock behavior
        });
    };
    describe("constructor", () => {
        it("should initialize with ContextProxy", () => {
            expect(configManager).toBeDefined();
            expect(configManager.isFeatureEnabled).toBe(false);
            expect(configManager.currentEmbedderProvider).toBe("openai");
        });
        it("returns the original context proxy", () => {
            expect(configManager.getContextProxy()).toBe(mockContextProxy);
        });
        it("loads Bedrock as the embedder provider with its optional profile", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.bedrock,
                codebaseIndexEmbedderModelId: "amazon.titan-embed-text-v2:0",
                codebaseIndexBedrockRegion: "eu-west-1",
                codebaseIndexBedrockProfile: "development",
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.getConfig()).toMatchObject({
                embedderProvider: providerIdentifiers.bedrock,
                modelId: "amazon.titan-embed-text-v2:0",
                bedrockOptions: { region: "eu-west-1", profile: "development" },
                isConfigured: true,
            });
        });
    });
    describe("model dimension parsing", () => {
        it.each([
            { raw: undefined, expected: undefined, warns: false },
            { raw: null, expected: undefined, warns: false },
            { raw: 1536, expected: 1536, warns: false },
            { raw: "768", expected: 768, warns: false },
            { raw: 0, expected: undefined, warns: true },
            { raw: -1, expected: undefined, warns: true },
            { raw: "invalid", expected: undefined, warns: true },
            { raw: NaN, expected: undefined, warns: true },
        ])("parses $raw with warning=$warns", async ({ raw, expected, warns }) => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
            try {
                mockContextProxy.getGlobalState.mockReturnValue({ codebaseIndexEmbedderModelDimension: raw });
                const { currentConfig } = await configManager.loadConfiguration();
                expect(currentConfig.modelDimension).toBe(expected);
                expect(warn).toHaveBeenCalledTimes(warns ? 1 : 0);
                if (warns) {
                    expect(warn).toHaveBeenCalledWith(`Invalid codebaseIndexEmbedderModelDimension value: ${raw}. Must be a positive number.`);
                }
            }
            finally {
                warn.mockRestore();
            }
        });
    });
    describe("isFeatureEnabled", () => {
        it("should return false when codebaseIndexEnabled is false", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: false,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            // Re-create instance to load the configuration
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isFeatureEnabled).toBe(false);
        });
        it("should return true when codebaseIndexEnabled is true", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            // Re-create instance to load the configuration
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isFeatureEnabled).toBe(true);
        });
        it("should default to false when codebaseIndexEnabled is not set", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({});
            mockContextProxy.getSecret.mockReturnValue(undefined);
            // Re-create instance to load the configuration
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isFeatureEnabled).toBe(false);
        });
    });
    describe("loadConfiguration", () => {
        it("does not mark the synchronous constructor snapshot as loaded", () => {
            expect(configManager.isConfigurationLoaded).toBe(false);
        });
        it("marks disabled configuration loaded only after secrets refresh completes", async () => {
            let finishRefresh;
            mockContextProxy.refreshSecrets.mockReturnValue(new Promise((resolve) => {
                finishRefresh = resolve;
            }));
            const loading = configManager.loadConfiguration();
            expect(configManager.isConfigurationLoaded).toBe(false);
            finishRefresh();
            await loading;
            expect(configManager.isConfigurationLoaded).toBe(true);
            expect(configManager.isFeatureEnabled).toBe(false);
        });
        it("marks enabled but unconfigured settings as loaded", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({ codebaseIndexEnabled: true });
            await configManager.loadConfiguration();
            expect(configManager.isConfigurationLoaded).toBe(true);
            expect(configManager.isFeatureEnabled).toBe(true);
            expect(configManager.isFeatureConfigured).toBe(false);
        });
        it.each(["secrets", "configuration", "restart", "payload"])("retains the last successful load state when %s fails", async (stage) => {
            const error = new Error(`${stage} failed`);
            const failNextLoad = () => {
                if (stage === "secrets") {
                    mockContextProxy.refreshSecrets.mockRejectedValueOnce(error);
                }
                else if (stage === "configuration") {
                    mockContextProxy.getGlobalState.mockImplementationOnce(() => {
                        throw error;
                    });
                }
                else if (stage === "restart") {
                    vi.spyOn(configManager, "doesConfigChangeRequireRestart").mockImplementationOnce(() => {
                        throw error;
                    });
                }
                else {
                    vi.spyOn(configManager, "currentSearchMinScore", "get").mockImplementationOnce(() => {
                        throw error;
                    });
                }
            };
            failNextLoad();
            await expect(configManager.loadConfiguration()).rejects.toThrow(error);
            expect(configManager.isConfigurationLoaded).toBe(false);
            await configManager.loadConfiguration();
            expect(configManager.isConfigurationLoaded).toBe(true);
            failNextLoad();
            await expect(configManager.loadConfiguration()).rejects.toThrow(error);
            expect(configManager.isConfigurationLoaded).toBe(true);
        });
        it("should load default configuration when no state exists", async () => {
            mockContextProxy.getGlobalState.mockReturnValue(undefined);
            mockContextProxy.getSecret.mockReturnValue(undefined);
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig).toEqual({
                isConfigured: false,
                embedderProvider: providerIdentifiers.openai,
                modelId: undefined,
                openAiOptions: { openAiNativeApiKey: "" },
                ollamaOptions: { ollamaBaseUrl: "" },
                bedrockOptions: { region: "us-east-1", profile: undefined },
                qdrantUrl: "http://localhost:6333",
                qdrantApiKey: "",
                searchMinScore: 0.4,
                searchMaxResults: 50,
            });
            expect(result.requiresRestart).toBe(false);
        });
        it("should load configuration from globalState and secrets", async () => {
            const mockGlobalState = {
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderBaseUrl: "",
                codebaseIndexEmbedderModelId: "text-embedding-3-large",
            };
            mockContextProxy.getGlobalState.mockReturnValue(mockGlobalState);
            // Mock both sync and async secret access
            setupSecretMocks({
                codeIndexOpenAiKey: "test-openai-key",
                codeIndexQdrantApiKey: "test-qdrant-key",
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig).toMatchObject({
                isConfigured: true,
                embedderProvider: providerIdentifiers.openai,
                modelId: "text-embedding-3-large",
                openAiOptions: { openAiNativeApiKey: "test-openai-key" },
                ollamaOptions: { ollamaBaseUrl: "" },
                qdrantUrl: "http://qdrant.local",
                qdrantApiKey: "test-qdrant-key",
                searchMinScore: 0.4,
            });
        });
        it("should load OpenAI Compatible configuration from globalState and secrets", async () => {
            const mockGlobalState = {
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: "openai-compatible",
                codebaseIndexEmbedderBaseUrl: "",
                codebaseIndexEmbedderModelId: "text-embedding-3-large",
                codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
            };
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig")
                    return mockGlobalState;
                return undefined;
            });
            setupSecretMocks({
                codeIndexQdrantApiKey: "test-qdrant-key",
                codebaseIndexOpenAiCompatibleApiKey: "test-openai-compatible-key",
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig).toMatchObject({
                isConfigured: true,
                embedderProvider: "openai-compatible",
                modelId: "text-embedding-3-large",
                openAiOptions: { openAiNativeApiKey: "" },
                ollamaOptions: { ollamaBaseUrl: "" },
                openAiCompatibleOptions: {
                    baseUrl: "https://api.example.com/v1",
                    apiKey: "test-openai-compatible-key",
                },
                qdrantUrl: "http://qdrant.local",
                qdrantApiKey: "test-qdrant-key",
                searchMinScore: 0.4,
            });
        });
        it("should load OpenAI Compatible configuration with modelDimension from globalState", async () => {
            const mockGlobalState = {
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: "openai-compatible",
                codebaseIndexEmbedderBaseUrl: "",
                codebaseIndexEmbedderModelId: "custom-model",
                codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                codebaseIndexEmbedderModelDimension: 1024,
            };
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig")
                    return mockGlobalState;
                return undefined;
            });
            setupSecretMocks({
                codeIndexQdrantApiKey: "test-qdrant-key",
                codebaseIndexOpenAiCompatibleApiKey: "test-openai-compatible-key",
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig).toMatchObject({
                isConfigured: true,
                embedderProvider: "openai-compatible",
                modelId: "custom-model",
                modelDimension: 1024,
                openAiOptions: { openAiNativeApiKey: "" },
                ollamaOptions: { ollamaBaseUrl: "" },
                openAiCompatibleOptions: {
                    baseUrl: "https://api.example.com/v1",
                    apiKey: "test-openai-compatible-key",
                },
                qdrantUrl: "http://qdrant.local",
                qdrantApiKey: "test-qdrant-key",
                searchMinScore: 0.4,
            });
        });
        it("should handle missing modelDimension for OpenAI Compatible configuration", async () => {
            const mockGlobalState = {
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: "openai-compatible",
                codebaseIndexEmbedderBaseUrl: "",
                codebaseIndexEmbedderModelId: "custom-model",
                codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                // modelDimension is not set
            };
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig")
                    return mockGlobalState;
                return undefined;
            });
            setupSecretMocks({
                codeIndexQdrantApiKey: "test-qdrant-key",
                codebaseIndexOpenAiCompatibleApiKey: "test-openai-compatible-key",
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig).toMatchObject({
                isConfigured: true,
                embedderProvider: "openai-compatible",
                modelId: "custom-model",
                openAiOptions: { openAiNativeApiKey: "" },
                ollamaOptions: { ollamaBaseUrl: "" },
                openAiCompatibleOptions: {
                    baseUrl: "https://api.example.com/v1",
                    apiKey: "test-openai-compatible-key",
                    // modelDimension is undefined when not set
                },
                qdrantUrl: "http://qdrant.local",
                qdrantApiKey: "test-qdrant-key",
                searchMinScore: 0.4,
            });
        });
        it("should handle invalid modelDimension type for OpenAI Compatible configuration", async () => {
            const mockGlobalState = {
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: "openai-compatible",
                codebaseIndexEmbedderBaseUrl: "",
                codebaseIndexEmbedderModelId: "custom-model",
                codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                codebaseIndexEmbedderModelDimension: "invalid-dimension", // Invalid type
            };
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig")
                    return mockGlobalState;
                return undefined;
            });
            setupSecretMocks({
                codeIndexQdrantApiKey: "test-qdrant-key",
                codebaseIndexOpenAiCompatibleApiKey: "test-openai-compatible-key",
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig).toMatchObject({
                isConfigured: true,
                embedderProvider: "openai-compatible",
                modelId: "custom-model",
                modelDimension: undefined, // Invalid dimension is converted to undefined
                openAiOptions: { openAiNativeApiKey: "" },
                ollamaOptions: { ollamaBaseUrl: "" },
                openAiCompatibleOptions: {
                    baseUrl: "https://api.example.com/v1",
                    apiKey: "test-openai-compatible-key",
                },
                geminiOptions: undefined,
                qdrantUrl: "http://qdrant.local",
                qdrantApiKey: "test-qdrant-key",
                searchMinScore: 0.4,
            });
        });
        it("should detect restart requirement when provider changes", async () => {
            // Initial state - properly configured
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-large",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-openai-key",
            });
            await configManager.loadConfiguration();
            // Change provider
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                codebaseIndexEmbedderBaseUrl: "http://ollama.local",
                codebaseIndexEmbedderModelId: "nomic-embed-text",
            });
            const result = await configManager.loadConfiguration();
            expect(result.requiresRestart).toBe(true);
        });
        it("should detect restart requirement when vector dimensions change", async () => {
            // Initial state with text-embedding-3-small (1536D)
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-small",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
                codeIndexQdrantApiKey: "test-key",
            });
            await configManager.loadConfiguration();
            // Change to text-embedding-3-large (3072D)
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-large",
            });
            const result = await configManager.loadConfiguration();
            expect(result.requiresRestart).toBe(true);
        });
        it("should NOT require restart when models have same dimensions", async () => {
            // Mock both models to have same dimension
            mockedGetModelDimension.mockImplementation((_provider, modelId) => {
                if (modelId === "text-embedding-3-small" || modelId === "text-embedding-ada-002") {
                    return 1536;
                }
                return undefined;
            });
            // Initial state with text-embedding-3-small (1536D)
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-small",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
            });
            await configManager.loadConfiguration();
            // Change to text-embedding-ada-002 (also 1536D)
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-ada-002",
            });
            const result = await configManager.loadConfiguration();
            expect(result.requiresRestart).toBe(false);
        });
        it("should detect restart requirement when transitioning to enabled+configured", async () => {
            // Initial state - enabled but not configured
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
            });
            await configManager.loadConfiguration();
            // Configure the feature
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-small",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
                codeIndexQdrantApiKey: "test-key",
            });
            const result = await configManager.loadConfiguration();
            expect(result.requiresRestart).toBe(true);
        });
        describe("simplified restart detection", () => {
            it("should detect restart requirement for API key changes", async () => {
                // Initial state
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "old-key",
                    codeIndexQdrantApiKey: "old-key",
                });
                await configManager.loadConfiguration();
                // Change API key
                setupSecretMocks({
                    codeIndexOpenAiKey: "new-key",
                    codeIndexQdrantApiKey: "old-key",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should detect restart requirement for Qdrant URL changes", async () => {
                // Initial state
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://old-qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "test-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Change Qdrant URL
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://new-qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should handle unknown model dimensions safely", async () => {
                // Initial state with known model
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "test-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Change to unknown model
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "unknown-model",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should handle Ollama configuration changes", async () => {
                // Initial state
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                    codebaseIndexEmbedderBaseUrl: "http://old-ollama.local",
                    codebaseIndexEmbedderModelId: "nomic-embed-text",
                });
                await configManager.loadConfiguration();
                // Change Ollama base URL
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                    codebaseIndexEmbedderBaseUrl: "http://new-ollama.local",
                    codebaseIndexEmbedderModelId: "nomic-embed-text",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should handle OpenAI Compatible configuration changes", async () => {
                // Initial state
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "text-embedding-3-small",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://old-api.example.com/v1",
                        };
                    }
                    return undefined;
                });
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "old-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Change OpenAI Compatible base URL
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "text-embedding-3-small",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://new-api.example.com/v1",
                        };
                    }
                    return undefined;
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should handle OpenAI Compatible API key changes", async () => {
                // Initial state
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "text-embedding-3-small",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                        };
                    }
                    return undefined;
                });
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "old-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Change OpenAI Compatible API key
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "new-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should handle OpenAI Compatible modelDimension changes", async () => {
                // Initial state with modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            codebaseIndexEmbedderModelDimension: 1024,
                        };
                    }
                    return undefined;
                });
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "test-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Change modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            codebaseIndexEmbedderModelDimension: 2048,
                        };
                    }
                    return undefined;
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should not require restart when modelDimension remains the same", async () => {
                // Initial state with modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            codebaseIndexEmbedderModelDimension: 1024,
                        };
                    }
                    return undefined;
                });
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "test-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Keep modelDimension the same, change unrelated setting
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            codebaseIndexEmbedderModelDimension: 1024,
                            codebaseIndexSearchMinScore: 0.5, // Changed unrelated setting
                        };
                    }
                    return undefined;
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(false);
            });
            it("should require restart when modelDimension is added", async () => {
                // Initial state without modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            // modelDimension not set initially
                        };
                    }
                    return undefined;
                });
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "test-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Add modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            codebaseIndexEmbedderModelDimension: 1024,
                        };
                    }
                    return undefined;
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should require restart when modelDimension is removed", async () => {
                // Initial state with modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            codebaseIndexEmbedderModelDimension: 1024,
                        };
                    }
                    return undefined;
                });
                setupSecretMocks({
                    codebaseIndexOpenAiCompatibleApiKey: "test-api-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Remove modelDimension
                mockContextProxy.getGlobalState.mockImplementation((key) => {
                    if (key === "codebaseIndexConfig") {
                        return {
                            codebaseIndexEnabled: true,
                            codebaseIndexQdrantUrl: "http://qdrant.local",
                            codebaseIndexEmbedderProvider: "openai-compatible",
                            codebaseIndexEmbedderModelId: "custom-model",
                            codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                            // modelDimension removed
                        };
                    }
                    return undefined;
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should require restart when enabled and provider changes even if unconfigured", async () => {
                // Initial state - enabled but not configured (missing API key)
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                });
                setupSecretMocks({});
                await configManager.loadConfiguration();
                // Still enabled but change provider while remaining unconfigured
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                    codebaseIndexEmbedderBaseUrl: "http://ollama.local",
                });
                const result = await configManager.loadConfiguration();
                // Should require restart because provider changed while enabled
                expect(result.requiresRestart).toBe(true);
            });
            it("should not require restart when unconfigured remains unconfigured", async () => {
                // Initial state - enabled but unconfigured (missing API key)
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                });
                setupSecretMocks({});
                await configManager.loadConfiguration();
                // Still unconfigured but change model
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-large",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(false);
            });
            describe("currentSearchMinScore priority system", () => {
                it("should return user-configured score when set", async () => {
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "text-embedding-3-small",
                        codebaseIndexSearchMinScore: 0.8, // User setting
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codeIndexOpenAiKey")
                            return "test-key";
                        return undefined;
                    });
                    await configManager.loadConfiguration();
                    expect(configManager.currentSearchMinScore).toBe(0.8);
                });
                it("should fall back to model-specific threshold when user setting is undefined", async () => {
                    // Mock the model score threshold
                    mockedGetModelScoreThreshold.mockImplementation((provider, modelId) => {
                        if (provider === providerIdentifiers.ollama && modelId === "nomic-embed-code") {
                            return 0.15;
                        }
                        return undefined;
                    });
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                        codebaseIndexEmbedderModelId: "nomic-embed-code",
                        // No codebaseIndexSearchMinScore - user hasn't configured it
                    });
                    await configManager.loadConfiguration();
                    // nomic-embed-code has a specific threshold of 0.15
                    expect(configManager.currentSearchMinScore).toBe(0.15);
                });
                it("should fall back to default DEFAULT_SEARCH_MIN_SCORE when neither user setting nor model threshold exists", async () => {
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "unknown-model", // Model not in profiles
                        // No codebaseIndexSearchMinScore
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codeIndexOpenAiKey")
                            return "test-key";
                        return undefined;
                    });
                    await configManager.loadConfiguration();
                    // Should fall back to default DEFAULT_SEARCH_MIN_SCORE (0.4)
                    expect(configManager.currentSearchMinScore).toBe(0.4);
                });
                it("should respect user setting of 0 (edge case)", async () => {
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                        codebaseIndexEmbedderModelId: "nomic-embed-code",
                        codebaseIndexSearchMinScore: 0, // User explicitly sets 0
                    });
                    await configManager.loadConfiguration();
                    // Should return 0, not fall back to model threshold (0.15)
                    expect(configManager.currentSearchMinScore).toBe(0);
                });
                it("should use model-specific threshold with openai-compatible provider", async () => {
                    // Mock the model score threshold
                    mockedGetModelScoreThreshold.mockImplementation((provider, modelId) => {
                        if (provider === "openai-compatible" && modelId === "nomic-embed-code") {
                            return 0.15;
                        }
                        return undefined;
                    });
                    mockContextProxy.getGlobalState.mockImplementation((key) => {
                        if (key === "codebaseIndexConfig") {
                            return {
                                codebaseIndexEnabled: true,
                                codebaseIndexQdrantUrl: "http://qdrant.local",
                                codebaseIndexEmbedderProvider: "openai-compatible",
                                codebaseIndexEmbedderModelId: "nomic-embed-code",
                                codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                                // No codebaseIndexSearchMinScore
                            };
                        }
                        return undefined;
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codebaseIndexOpenAiCompatibleApiKey")
                            return "test-api-key";
                        return undefined;
                    });
                    await configManager.loadConfiguration();
                    // openai-compatible provider also has nomic-embed-code with 0.15 threshold
                    expect(configManager.currentSearchMinScore).toBe(0.15);
                });
                it("should use default model ID when modelId is not specified", async () => {
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        // No modelId specified
                        // No codebaseIndexSearchMinScore
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codeIndexOpenAiKey")
                            return "test-key";
                        return undefined;
                    });
                    await configManager.loadConfiguration();
                    // Should use default model (text-embedding-3-small) threshold (0.4)
                    expect(configManager.currentSearchMinScore).toBe(0.4);
                });
                it("should handle priority correctly: user > model > default", async () => {
                    // Mock the model score threshold
                    mockedGetModelScoreThreshold.mockImplementation((provider, modelId) => {
                        if (provider === providerIdentifiers.ollama && modelId === "nomic-embed-code") {
                            return 0.15;
                        }
                        return undefined;
                    });
                    // Test 1: User setting takes precedence
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                        codebaseIndexEmbedderModelId: "nomic-embed-code", // Has 0.15 threshold
                        codebaseIndexSearchMinScore: 0.9, // User overrides
                    });
                    await configManager.loadConfiguration();
                    expect(configManager.currentSearchMinScore).toBe(0.9); // User setting wins
                    // Test 2: Model threshold when no user setting
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                        codebaseIndexEmbedderModelId: "nomic-embed-code",
                        // No user setting
                    });
                    const newManager = new CodeIndexConfigManager(mockContextProxy);
                    await newManager.loadConfiguration();
                    expect(newManager.currentSearchMinScore).toBe(0.15); // Model threshold
                    // Test 3: Default when neither exists
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "custom-unknown-model",
                        // No user setting, unknown model
                    });
                    const anotherManager = new CodeIndexConfigManager(mockContextProxy);
                    await anotherManager.loadConfiguration();
                    expect(anotherManager.currentSearchMinScore).toBe(0.4); // Default
                });
            });
            describe("currentSearchMaxResults", () => {
                it("should return user setting when provided, otherwise default", async () => {
                    // Test 1: User setting takes precedence
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "text-embedding-3-small",
                        codebaseIndexSearchMaxResults: 150, // User setting
                    });
                    await configManager.loadConfiguration();
                    expect(configManager.currentSearchMaxResults).toBe(150); // User setting
                    // Test 2: Default when no user setting
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "text-embedding-3-small",
                        // No user setting
                    });
                    const newManager = new CodeIndexConfigManager(mockContextProxy);
                    await newManager.loadConfiguration();
                    expect(newManager.currentSearchMaxResults).toBe(50); // Default (DEFAULT_MAX_SEARCH_RESULTS)
                    // Test 3: Boundary values
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "text-embedding-3-small",
                        codebaseIndexSearchMaxResults: 10, // Minimum allowed
                    });
                    const minManager = new CodeIndexConfigManager(mockContextProxy);
                    await minManager.loadConfiguration();
                    expect(minManager.currentSearchMaxResults).toBe(10);
                    // Test 4: Maximum value
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                        codebaseIndexEmbedderModelId: "text-embedding-3-small",
                        codebaseIndexSearchMaxResults: 200, // Maximum allowed
                    });
                    const maxManager = new CodeIndexConfigManager(mockContextProxy);
                    await maxManager.loadConfiguration();
                    expect(maxManager.currentSearchMaxResults).toBe(200);
                });
            });
        });
        describe("empty/missing API key handling", () => {
            it("should not require restart when API keys are consistently empty", async () => {
                // Initial state with no API keys (undefined from secrets)
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({});
                await configManager.loadConfiguration();
                // Change an unrelated setting while keeping API keys empty
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                    codebaseIndexSearchMinScore: 0.5, // Changed unrelated setting
                });
                const result = await configManager.loadConfiguration();
                // Should NOT require restart since API keys are consistently empty
                expect(result.requiresRestart).toBe(false);
            });
            it("should not require restart when API keys transition from undefined to empty string", async () => {
                // Initial state with undefined API keys
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true, // Always enabled now
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                });
                setupSecretMocks({});
                await configManager.loadConfiguration();
                // Change to empty string API keys (simulating what happens when secrets return "")
                setupSecretMocks({
                    codeIndexOpenAiKey: "",
                    codeIndexQdrantApiKey: "",
                });
                const result = await configManager.loadConfiguration();
                // Should NOT require restart since undefined and "" are both "empty"
                expect(result.requiresRestart).toBe(false);
            });
            it("should require restart when API key actually changes from empty to non-empty", async () => {
                // Initial state with empty API key
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "",
                    codeIndexQdrantApiKey: "",
                });
                await configManager.loadConfiguration();
                // Add actual API key
                setupSecretMocks({
                    codeIndexOpenAiKey: "actual-api-key",
                    codeIndexQdrantApiKey: "",
                });
                const result = await configManager.loadConfiguration();
                // Should require restart since we went from empty to actual key
                expect(result.requiresRestart).toBe(true);
            });
        });
        describe("getRestartInfo public method", () => {
            it("should provide restart info without loading configuration", async () => {
                // Setup initial state
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "test-key",
                    codeIndexQdrantApiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Create a mock previous config
                const mockPrevConfig = {
                    enabled: true,
                    configured: true,
                    embedderProvider: providerIdentifiers.openai,
                    modelId: "text-embedding-3-large", // Different model with different dimensions
                    openAiKey: "test-key",
                    ollamaBaseUrl: undefined,
                    qdrantUrl: "http://qdrant.local",
                    qdrantApiKey: undefined,
                };
                const requiresRestart = configManager.doesConfigChangeRequireRestart(mockPrevConfig);
                expect(requiresRestart).toBe(true);
            });
        });
        describe("semble provider configuration", () => {
            it("should load semble provider configuration", async () => {
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "semble",
                });
                mockContextProxy.getSecret.mockReturnValue(undefined);
                const result = await configManager.loadConfiguration();
                expect(result.currentConfig.embedderProvider).toBe("semble");
                expect(result.currentConfig.isConfigured).toBe(true);
            });
            it("should require restart when switching from openai to semble", async () => {
                // Initial state with OpenAI
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "test-key",
                });
                await configManager.loadConfiguration();
                // Switch to semble
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "semble",
                });
                mockContextProxy.getSecret.mockReturnValue(undefined);
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should require restart when switching from semble to openai", async () => {
                // Initial state with semble
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "semble",
                });
                mockContextProxy.getSecret.mockReturnValue(undefined);
                await configManager.loadConfiguration();
                // Switch to openai
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://qdrant.local",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                });
                setupSecretMocks({
                    codeIndexOpenAiKey: "test-key",
                });
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(true);
            });
            it("should not require restart when semble config stays the same", async () => {
                // Initial state with semble
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "semble",
                });
                mockContextProxy.getSecret.mockReturnValue(undefined);
                await configManager.loadConfiguration();
                // Same semble config again
                const result = await configManager.loadConfiguration();
                expect(result.requiresRestart).toBe(false);
            });
        });
    });
    describe("isConfigured", () => {
        it("should validate OpenAI configuration correctly", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
                codeIndexQdrantApiKey: "test-key",
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(true);
        });
        it("should validate Ollama configuration correctly", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                codebaseIndexEmbedderBaseUrl: "http://ollama.local",
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(true);
        });
        it("should validate OpenAI Compatible configuration correctly", async () => {
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig") {
                    return {
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: "openai-compatible",
                        codebaseIndexOpenAiCompatibleBaseUrl: "https://api.example.com/v1",
                    };
                }
                return undefined;
            });
            setupSecretMocks({
                codebaseIndexOpenAiCompatibleApiKey: "test-api-key",
                codeIndexQdrantApiKey: "test-key",
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(true);
        });
        it("should return false when OpenAI Compatible base URL is missing", async () => {
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig") {
                    return {
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: "openai-compatible",
                    };
                }
                if (key === "codebaseIndexOpenAiCompatibleBaseUrl")
                    return "";
                return undefined;
            });
            setupSecretMocks({
                codebaseIndexOpenAiCompatibleApiKey: "test-api-key",
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(false);
        });
        it("should return false when OpenAI Compatible API key is missing", async () => {
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig") {
                    return {
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: "openai-compatible",
                    };
                }
                if (key === "codebaseIndexOpenAiCompatibleBaseUrl")
                    return "https://api.example.com/v1";
                return undefined;
            });
            setupSecretMocks({
                codebaseIndexOpenAiCompatibleApiKey: "",
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(false);
        });
        it("should validate Gemini configuration correctly", async () => {
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig") {
                    return {
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.gemini,
                    };
                }
                return undefined;
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexGeminiApiKey")
                    return "test-gemini-key";
                return undefined;
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(true);
        });
        it("should return false when Gemini API key is missing", async () => {
            mockContextProxy.getGlobalState.mockImplementation((key) => {
                if (key === "codebaseIndexConfig") {
                    return {
                        codebaseIndexEnabled: true,
                        codebaseIndexQdrantUrl: "http://qdrant.local",
                        codebaseIndexEmbedderProvider: providerIdentifiers.gemini,
                    };
                }
                return undefined;
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexGeminiApiKey")
                    return "";
                return undefined;
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(false);
        });
        it("should return false when required values are missing", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
            });
            await configManager.loadConfiguration();
            expect(configManager.isFeatureConfigured).toBe(false);
        });
    });
    describe("getter properties", () => {
        beforeEach(async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-large",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-openai-key",
                codeIndexQdrantApiKey: "test-qdrant-key",
            });
            await configManager.loadConfiguration();
        });
        it("should return correct configuration via getConfig", () => {
            const config = configManager.getConfig();
            expect(config).toMatchObject({
                isConfigured: true,
                embedderProvider: providerIdentifiers.openai,
                modelId: "text-embedding-3-large",
                openAiOptions: { openAiNativeApiKey: "test-openai-key" },
                ollamaOptions: { ollamaBaseUrl: undefined },
                geminiOptions: undefined,
                openAiCompatibleOptions: undefined,
                qdrantUrl: "http://qdrant.local",
                qdrantApiKey: "test-qdrant-key",
                searchMinScore: 0.4,
                searchMaxResults: 50,
            });
        });
        it("should return correct feature enabled state", () => {
            expect(configManager.isFeatureEnabled).toBe(true);
        });
        it("should return correct embedder provider", () => {
            expect(configManager.currentEmbedderProvider).toBe("openai");
        });
        it("should return correct Qdrant configuration", () => {
            expect(configManager.qdrantConfig).toEqual({
                url: "http://qdrant.local",
                apiKey: "test-qdrant-key",
            });
        });
        it("should return correct model ID", () => {
            expect(configManager.currentModelId).toBe("text-embedding-3-large");
        });
    });
    describe("initialization and restart prevention", () => {
        it("should not require restart when configuration hasn't changed between calls", async () => {
            // Setup initial configuration - start with enabled and configured to avoid initial transition restart
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-small",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
            });
            // First load - this will initialize the config manager with current state
            await configManager.loadConfiguration();
            // Second load with same configuration - should not require restart
            const secondResult = await configManager.loadConfiguration();
            expect(secondResult.requiresRestart).toBe(false);
        });
        it("should properly initialize with current config to prevent false restarts", async () => {
            // Setup configuration
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true, // Always enabled now
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-small",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
            });
            // Create a new config manager (simulating what happens in CodeIndexManager.initialize)
            const newConfigManager = new CodeIndexConfigManager(mockContextProxy);
            // Load configuration - should not require restart since the manager should be initialized with current config
            const result = await newConfigManager.loadConfiguration();
            expect(result.requiresRestart).toBe(false);
        });
        it("should not require restart when settings are saved but code indexing config unchanged", async () => {
            // This test simulates the scenario where handleSettingsChange() is called
            // but code indexing settings haven't actually changed
            // Setup initial state - enabled and configured
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-3-small",
            });
            setupSecretMocks({
                codeIndexOpenAiKey: "test-key",
            });
            // First load to establish baseline
            await configManager.loadConfiguration();
            // Simulate external settings change where code indexing config hasn't changed
            // (this is what happens when other settings are saved)
            const result = await configManager.loadConfiguration();
            expect(result.requiresRestart).toBe(false);
        });
    });
    describe("doesConfigChangeRequireRestart", () => {
        it.each([
            { missing: "enabled", expected: true },
            { missing: "configured", expected: true },
            { missing: "embedderProvider", expected: false },
        ])("defaults missing previous $missing when comparing a ready configuration", async ({ missing, expected }) => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            setupSecretMocks({ codeIndexOpenAiKey: "test-key" });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const { configSnapshot } = await configManager.loadConfiguration();
            const previous = { ...configSnapshot };
            // Required in the type, but the comparison deliberately tolerates incomplete runtime snapshots.
            Reflect.deleteProperty(previous, missing);
            expect(configManager.doesConfigChangeRequireRestart(previous)).toBe(expected);
        });
        it("normalizes absent connection values on either side of a defensive comparison", () => {
            const previous = {
                enabled: true,
                configured: true,
                embedderProvider: providerIdentifiers.openai,
            };
            // Normal loads fill every connection value; exercise the helper's defensive defaults directly.
            expect(configManager["_hasConnectionSettingsChanged"](previous, { ...previous, openAiKey: "" })).toBe(false);
            expect(configManager["_hasConnectionSettingsChanged"]({ ...previous, openAiKey: "" }, previous)).toBe(false);
            expect(configManager["_hasConnectionSettingsChanged"](previous, { ...previous, qdrantApiKey: "new-key" })).toBe(true);
        });
        it("normalizes missing optional snapshot credentials in the previous load result", async () => {
            // The snapshot type permits absent credentials even though normal readers initialize them.
            configManager["config"] = Object.freeze({
                ...configManager["config"],
                openAiOptions: undefined,
                qdrantApiKey: undefined,
            });
            const { configSnapshot, requiresRestart } = await configManager.loadConfiguration();
            expect(configSnapshot.openAiKey).toBe("");
            expect(configSnapshot.qdrantApiKey).toBe("");
            expect(configSnapshot.configured).toBe(false);
            expect(requiresRestart).toBe(false);
        });
        it("should return true when enabling the feature", async () => {
            // Initial state: disabled
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: false,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            // Get the initial snapshot
            await configManager.loadConfiguration();
            // Update the internal state to enabled with proper configuration
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            // Load the new configuration - this will internally call doesConfigChangeRequireRestart
            const { requiresRestart } = await configManager.loadConfiguration();
            expect(requiresRestart).toBe(true);
        });
        it("should return true when disabling the feature", async () => {
            // Initial state: enabled and configured
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const previousSnapshot = {
                enabled: true,
                configured: true,
                embedderProvider: providerIdentifiers.openai,
                openAiKey: "test-key",
                qdrantUrl: "http://localhost:6333",
            };
            // Update to disabled
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: false,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            await configManager.loadConfiguration();
            const result = configManager.doesConfigChangeRequireRestart(previousSnapshot);
            expect(result).toBe(true);
        });
        it("should return false when enabled state does not change (both enabled)", async () => {
            // Initial state: enabled and configured
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            // Get initial configuration
            await configManager.loadConfiguration();
            // Load again with same config - should not require restart
            const { requiresRestart } = await configManager.loadConfiguration();
            expect(requiresRestart).toBe(false);
        });
        it("should return false when enabled state does not change (both disabled)", async () => {
            // Initial state: disabled
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: false,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const previousSnapshot = {
                enabled: false,
                configured: false,
                embedderProvider: providerIdentifiers.openai,
            };
            // Same config, still disabled
            const result = configManager.doesConfigChangeRequireRestart(previousSnapshot);
            expect(result).toBe(false);
        });
        it("should return true when provider changes while enabled", async () => {
            // Initial state: enabled with openai
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                codebaseIndexOllamaBaseUrl: "http://localhost:11434",
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const previousSnapshot = {
                enabled: true,
                configured: true,
                embedderProvider: providerIdentifiers.openai,
                openAiKey: "test-key",
                qdrantUrl: "http://localhost:6333",
            };
            const result = configManager.doesConfigChangeRequireRestart(previousSnapshot);
            expect(result).toBe(true);
        });
        it("should return false when provider changes while disabled", async () => {
            // Initial state: disabled with openai
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: false,
                codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const previousSnapshot = {
                enabled: false,
                configured: false,
                embedderProvider: providerIdentifiers.openai,
            };
            // Provider changed but feature is disabled
            const result = configManager.doesConfigChangeRequireRestart(previousSnapshot);
            expect(result).toBe(false);
        });
    });
    describe("loadConfiguration", () => {
        beforeEach(() => {
            // Set default mock behaviors
            mockedGetDefaultModelId.mockReturnValue("text-embedding-3-small");
            mockedGetModelDimension.mockReturnValue(undefined);
            mockedGetModelScoreThreshold.mockReturnValue(undefined);
        });
        it("should load configuration and return proper structure", async () => {
            const mockConfigValues = {
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexEmbedderModelId: "text-embedding-ada-002",
                codebaseIndexQdrantUrl: "http://localhost:6333",
                codebaseIndexSearchMinScore: 0.5,
                codebaseIndexSearchMaxResults: 20,
            };
            mockContextProxy.getGlobalState.mockReturnValue(mockConfigValues);
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                if (key === "codeIndexQdrantApiKey")
                    return "qdrant-key";
                return undefined;
            });
            const result = await configManager.loadConfiguration();
            // Verify the structure
            expect(result).toHaveProperty("configSnapshot");
            expect(result).toHaveProperty("currentConfig");
            expect(result).toHaveProperty("requiresRestart");
            // Verify current config reflects loaded values
            expect(result.currentConfig.embedderProvider).toBe("openai");
            expect(result.currentConfig.isConfigured).toBe(true);
        });
        it("should detect restart requirement when configuration changes", async () => {
            // Initial state: disabled
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: false,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            // Get initial state
            await configManager.loadConfiguration();
            // Change to enabled with proper configuration
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            const result = await configManager.loadConfiguration();
            expect(result.requiresRestart).toBe(true);
        });
    });
    describe("getConfig", () => {
        it("publishes frozen configuration and options for every provider", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
                codebaseIndexOpenAiCompatibleBaseUrl: "https://example.com/v1",
                codebaseIndexSearchMaxResults: 23,
            });
            mockContextProxy.getSecret.mockReturnValue("test-key");
            const { currentConfig } = await configManager.loadConfiguration();
            expect(currentConfig).toEqual(configManager.getConfig());
            expect(currentConfig.searchMaxResults).toBe(23);
            expect(Object.isFrozen(currentConfig)).toBe(true);
            expect(Reflect.set(currentConfig, "modelId", "changed")).toBe(false);
            for (const options of [
                currentConfig.openAiOptions,
                currentConfig.ollamaOptions,
                currentConfig.openAiCompatibleOptions,
                currentConfig.geminiOptions,
                currentConfig.mistralOptions,
                currentConfig.vercelAiGatewayOptions,
                currentConfig.bedrockOptions,
                currentConfig.openRouterOptions,
            ]) {
                expect(options).toBeDefined();
                if (!options)
                    throw new Error("Expected provider options");
                expect(Object.isFrozen(options)).toBe(true);
                for (const key of Object.keys(options)) {
                    expect(Reflect.set(options, key, "changed")).toBe(false);
                }
            }
            expect(configManager.getConfig()).toEqual(currentConfig);
        });
        it("preserves previously returned snapshots across reloads", async () => {
            mockContextProxy.getSecret.mockReturnValue("old-key");
            const { currentConfig: previous } = await configManager.loadConfiguration();
            mockContextProxy.getSecret.mockReturnValue("new-key");
            const { currentConfig: current, configSnapshot } = await configManager.loadConfiguration();
            expect(previous.openAiOptions?.openAiNativeApiKey).toBe("old-key");
            expect(current.openAiOptions?.openAiNativeApiKey).toBe("new-key");
            expect(current.openAiOptions).not.toBe(previous.openAiOptions);
            expect(configSnapshot.openAiKey).toBe("old-key");
        });
        it("keeps the current snapshot when building the next snapshot fails", async () => {
            const previous = configManager.getConfig();
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://changed:6333",
                get codebaseIndexEmbedderModelDimension() {
                    throw new Error("Invalid stored dimension");
                },
            });
            await expect(configManager.loadConfiguration()).rejects.toThrow("Invalid stored dimension");
            expect(configManager.getConfig()).toEqual(previous);
            expect(configManager.isFeatureEnabled).toBe(false);
            expect(configManager.getConfig().openAiOptions).toBe(previous.openAiOptions);
        });
        it("should return the current configuration", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const config = configManager.getConfig();
            expect(config).toHaveProperty("isConfigured");
            expect(config).toHaveProperty("embedderProvider");
            expect(config.embedderProvider).toBe("openai");
        });
    });
    describe("isConfigured", () => {
        it("should return true when OpenAI provider is properly configured", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(true);
        });
        it("should return false when OpenAI provider is missing API key", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should return true when Ollama provider is properly configured", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.ollama,
                codebaseIndexEmbedderBaseUrl: "http://localhost:11434",
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(true);
        });
        it("should return false when Qdrant URL is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openai,
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codeIndexOpenAiKey")
                    return "test-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should always return true for semble provider (no API keys or Qdrant needed)", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: "semble",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(true);
        });
        it("should return true for semble even without any other configuration", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: "semble",
                // No qdrant URL, no API keys
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(true);
            expect(configManager.isFeatureConfigured).toBe(true);
        });
        describe("currentModelDimension", () => {
            beforeEach(() => {
                clearAllMocks();
            });
            it("should return model's built-in dimension when available", async () => {
                // Mock getModelDimension to return a built-in dimension
                mockedGetModelDimension.mockReturnValue(1536);
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                    codebaseIndexEmbedderModelDimension: 2048, // Custom dimension should be ignored
                    codebaseIndexQdrantUrl: "http://localhost:6333",
                });
                mockContextProxy.getSecret.mockImplementation((key) => {
                    if (key === "codeIndexOpenAiKey")
                        return "test-key";
                    return undefined;
                });
                configManager = new CodeIndexConfigManager(mockContextProxy);
                await configManager.loadConfiguration();
                // Should return model's built-in dimension, not custom
                expect(configManager.currentModelDimension).toBe(1536);
                expect(mockedGetModelDimension).toHaveBeenCalledWith("openai", "text-embedding-3-small");
            });
            it("should use custom dimension only when model has no built-in dimension", async () => {
                // Mock getModelDimension to return undefined (no built-in dimension)
                mockedGetModelDimension.mockReturnValue(undefined);
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "openai-compatible",
                    codebaseIndexEmbedderModelId: "custom-model",
                    codebaseIndexEmbedderModelDimension: 2048, // Custom dimension should be used
                    codebaseIndexQdrantUrl: "http://localhost:6333",
                });
                mockContextProxy.getSecret.mockImplementation((key) => {
                    if (key === "codebaseIndexOpenAiCompatibleApiKey")
                        return "test-key";
                    return undefined;
                });
                configManager = new CodeIndexConfigManager(mockContextProxy);
                await configManager.loadConfiguration();
                // Should use custom dimension as fallback
                expect(configManager.currentModelDimension).toBe(2048);
                expect(mockedGetModelDimension).toHaveBeenCalledWith("openai-compatible", "custom-model");
            });
            it("should return undefined when neither model dimension nor custom dimension is available", async () => {
                // Mock getModelDimension to return undefined
                mockedGetModelDimension.mockReturnValue(undefined);
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "openai-compatible",
                    codebaseIndexEmbedderModelId: "unknown-model",
                    // No custom dimension set
                    codebaseIndexQdrantUrl: "http://localhost:6333",
                });
                mockContextProxy.getSecret.mockImplementation((key) => {
                    if (key === "codebaseIndexOpenAiCompatibleApiKey")
                        return "test-key";
                    return undefined;
                });
                configManager = new CodeIndexConfigManager(mockContextProxy);
                await configManager.loadConfiguration();
                // Should return undefined
                expect(configManager.currentModelDimension).toBe(undefined);
                expect(mockedGetModelDimension).toHaveBeenCalledWith("openai-compatible", "unknown-model");
            });
            it("should use default model ID when modelId is not specified", async () => {
                // Mock getDefaultModelId and getModelDimension
                mockedGetDefaultModelId.mockReturnValue("text-embedding-3-small");
                mockedGetModelDimension.mockReturnValue(1536);
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    // No modelId specified
                    codebaseIndexQdrantUrl: "http://localhost:6333",
                });
                mockContextProxy.getSecret.mockImplementation((key) => {
                    if (key === "codeIndexOpenAiKey")
                        return "test-key";
                    return undefined;
                });
                configManager = new CodeIndexConfigManager(mockContextProxy);
                await configManager.loadConfiguration();
                // Should use default model ID
                expect(configManager.currentModelDimension).toBe(1536);
                expect(mockedGetDefaultModelId).toHaveBeenCalledWith("openai");
                expect(mockedGetModelDimension).toHaveBeenCalledWith("openai", "text-embedding-3-small");
            });
            it("should ignore invalid custom dimension (0 or negative)", async () => {
                // Mock getModelDimension to return undefined
                mockedGetModelDimension.mockReturnValue(undefined);
                mockContextProxy.getGlobalState.mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexEmbedderProvider: "openai-compatible",
                    codebaseIndexEmbedderModelId: "custom-model",
                    codebaseIndexEmbedderModelDimension: 0, // Invalid dimension
                    codebaseIndexQdrantUrl: "http://localhost:6333",
                });
                mockContextProxy.getSecret.mockImplementation((key) => {
                    if (key === "codebaseIndexOpenAiCompatibleApiKey")
                        return "test-key";
                    return undefined;
                });
                configManager = new CodeIndexConfigManager(mockContextProxy);
                await configManager.loadConfiguration();
                // Should return undefined since custom dimension is invalid
                expect(configManager.currentModelDimension).toBe(undefined);
            });
            describe("OpenRouter provider dimension handling", () => {
                it("should correctly handle OpenRouter mistral model dimensions across restarts", async () => {
                    // Mock getModelDimension to return correct dimensions for OpenRouter models
                    mockedGetModelDimension.mockImplementation((provider, modelId) => {
                        if (provider === providerIdentifiers.openrouter) {
                            if (modelId === "mistralai/codestral-embed-2505")
                                return 1536;
                            if (modelId === "mistralai/mistral-embed-2312")
                                return 1024;
                            if (modelId === "openai/text-embedding-3-large")
                                return 3072;
                        }
                        return undefined;
                    });
                    // Initial configuration with OpenRouter and Mistral model
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
                        codebaseIndexEmbedderModelId: "mistralai/codestral-embed-2505",
                        codebaseIndexQdrantUrl: "http://localhost:6333",
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codebaseIndexOpenRouterApiKey")
                            return "test-openrouter-key";
                        if (key === "codeIndexQdrantApiKey")
                            return "test-qdrant-key";
                        return undefined;
                    });
                    configManager = new CodeIndexConfigManager(mockContextProxy);
                    await configManager.loadConfiguration();
                    // Should correctly return the built-in dimension for the Mistral model
                    expect(configManager.currentModelDimension).toBe(1536);
                    expect(mockedGetModelDimension).toHaveBeenCalledWith("openrouter", "mistralai/codestral-embed-2505");
                    // Simulate restart by creating a new config manager with same configuration
                    const restartConfigManager = new CodeIndexConfigManager(mockContextProxy);
                    await restartConfigManager.loadConfiguration();
                    // After "restart", dimension should still be correct
                    expect(restartConfigManager.currentModelDimension).toBe(1536);
                    expect(restartConfigManager.isFeatureConfigured).toBe(true);
                });
                it("should not require restart for OpenRouter when same model dimensions are used", async () => {
                    // Mock both models to have same dimension
                    mockedGetModelDimension.mockImplementation((provider, modelId) => {
                        if (provider === providerIdentifiers.openrouter) {
                            if (modelId === "mistralai/codestral-embed-2505")
                                return 1536;
                            if (modelId === "openai/text-embedding-3-small")
                                return 1536;
                        }
                        return undefined;
                    });
                    // Initial state with OpenRouter and Mistral model
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
                        codebaseIndexEmbedderModelId: "mistralai/codestral-embed-2505",
                        codebaseIndexQdrantUrl: "http://localhost:6333",
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codebaseIndexOpenRouterApiKey")
                            return "test-key";
                        if (key === "codeIndexQdrantApiKey")
                            return "test-key";
                        return undefined;
                    });
                    await configManager.loadConfiguration();
                    // Change to another model with same dimension
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
                        codebaseIndexEmbedderModelId: "openai/text-embedding-3-small", // Same 1536 dimension
                        codebaseIndexQdrantUrl: "http://localhost:6333",
                    });
                    const result = await configManager.loadConfiguration();
                    // Should NOT require restart since dimensions are the same
                    expect(result.requiresRestart).toBe(false);
                });
                it("should require restart for OpenRouter when model dimensions change", async () => {
                    // Mock models with different dimensions
                    mockedGetModelDimension.mockImplementation((provider, modelId) => {
                        if (provider === providerIdentifiers.openrouter) {
                            if (modelId === "mistralai/codestral-embed-2505")
                                return 1536;
                            if (modelId === "mistralai/mistral-embed-2312")
                                return 1024;
                        }
                        return undefined;
                    });
                    // Initial state with 1536-dimension model
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
                        codebaseIndexEmbedderModelId: "mistralai/codestral-embed-2505",
                        codebaseIndexQdrantUrl: "http://localhost:6333",
                    });
                    mockContextProxy.getSecret.mockImplementation((key) => {
                        if (key === "codebaseIndexOpenRouterApiKey")
                            return "test-key";
                        if (key === "codeIndexQdrantApiKey")
                            return "test-key";
                        return undefined;
                    });
                    await configManager.loadConfiguration();
                    // Change to model with different dimension
                    mockContextProxy.getGlobalState.mockReturnValue({
                        codebaseIndexEnabled: true,
                        codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
                        codebaseIndexEmbedderModelId: "mistralai/mistral-embed-2312", // Different 1024 dimension
                        codebaseIndexQdrantUrl: "http://localhost:6333",
                    });
                    const result = await configManager.loadConfiguration();
                    // Should require restart since dimensions changed
                    expect(result.requiresRestart).toBe(true);
                });
            });
        });
    });
    describe("mistral, vercel-ai-gateway, bedrock and openrouter provider configuration", () => {
        it("should load Mistral provider configuration and mark it configured", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.mistral,
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexMistralApiKey")
                    return "test-mistral-key";
                return undefined;
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig.embedderProvider).toBe(providerIdentifiers.mistral);
            expect(result.currentConfig.mistralOptions).toEqual({ apiKey: "test-mistral-key" });
            expect(result.currentConfig.isConfigured).toBe(true);
            expect(configManager.currentEmbedderProvider).toBe("mistral");
        });
        it("should return false from isConfigured for Mistral when the API key is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.mistral,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should return false from isConfigured for Mistral when the Qdrant URL is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.mistral,
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexMistralApiKey")
                    return "test-mistral-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should load Vercel AI Gateway provider configuration and mark it configured", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.vercelAiGateway,
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexVercelAiGatewayApiKey")
                    return "test-vercel-key";
                return undefined;
            });
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig.embedderProvider).toBe(providerIdentifiers.vercelAiGateway);
            expect(result.currentConfig.vercelAiGatewayOptions).toEqual({ apiKey: "test-vercel-key" });
            expect(result.currentConfig.isConfigured).toBe(true);
            expect(configManager.currentEmbedderProvider).toBe("vercel-ai-gateway");
        });
        it("should return false from isConfigured for Vercel AI Gateway when the API key is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.vercelAiGateway,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should return false from isConfigured for Vercel AI Gateway when the Qdrant URL is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.vercelAiGateway,
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexVercelAiGatewayApiKey")
                    return "test-vercel-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should load Bedrock provider configuration with region and profile and mark it configured", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.bedrock,
                codebaseIndexBedrockRegion: "eu-west-1",
                codebaseIndexBedrockProfile: "test-profile",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig.embedderProvider).toBe(providerIdentifiers.bedrock);
            expect(result.currentConfig.bedrockOptions).toEqual({ region: "eu-west-1", profile: "test-profile" });
            expect(result.currentConfig.isConfigured).toBe(true);
            expect(configManager.currentEmbedderProvider).toBe("bedrock");
        });
        it("should default Bedrock region to us-east-1 when no region is configured", async () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.bedrock,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            const result = await configManager.loadConfiguration();
            expect(result.currentConfig.bedrockOptions).toEqual({ region: "us-east-1", profile: undefined });
            expect(result.currentConfig.isConfigured).toBe(true);
        });
        it("keeps an explicitly empty Bedrock region unconfigured and restarts when restored", async () => {
            const settings = {
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.bedrock,
                codebaseIndexBedrockRegion: "",
                codebaseIndexBedrockProfile: "test-profile",
            };
            mockContextProxy.getGlobalState.mockReturnValue(settings);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            const unchanged = await configManager.loadConfiguration();
            expect(unchanged.currentConfig.bedrockOptions).toBeUndefined();
            expect(unchanged.currentConfig.isConfigured).toBe(false);
            expect(unchanged.configSnapshot.bedrockRegion).toBe("");
            expect(unchanged.configSnapshot.bedrockProfile).toBe("");
            expect(unchanged.requiresRestart).toBe(false);
            mockContextProxy.getGlobalState.mockReturnValue({ ...settings, codebaseIndexBedrockRegion: "eu-west-1" });
            const restored = await configManager.loadConfiguration();
            expect(restored.currentConfig.bedrockOptions).toEqual({ region: "eu-west-1", profile: "test-profile" });
            expect(restored.currentConfig.isConfigured).toBe(true);
            expect(restored.requiresRestart).toBe(true);
            expect(unchanged.currentConfig.bedrockOptions).toBeUndefined();
        });
        it("should return false from isConfigured for Bedrock when the Qdrant URL is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.bedrock,
                codebaseIndexBedrockRegion: "us-east-1",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should return false from isConfigured for OpenRouter when the Qdrant URL is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
            });
            mockContextProxy.getSecret.mockImplementation((key) => {
                if (key === "codebaseIndexOpenRouterApiKey")
                    return "test-openrouter-key";
                return undefined;
            });
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
        it("should return false from isConfigured for OpenRouter when the API key is missing", () => {
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://qdrant.local",
                codebaseIndexEmbedderProvider: providerIdentifiers.openrouter,
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            expect(configManager.isConfigured()).toBe(false);
        });
    });
    describe("isConfigured defensive fallback", () => {
        it("should return false when the provider is not a recognized embedder provider", () => {
            // The isConfigured() switch lists every EmbedderProvider member explicitly and
            // ends in a defensive `return false` ("Should not happen if embedderProvider is
            // always set correctly"). That fallback is unreachable through the public API
            // because EmbedderProvider is a closed union, so exercise it by forcing the
            // private field to a value outside the union.
            mockContextProxy.getGlobalState.mockReturnValue({
                codebaseIndexEnabled: true,
                codebaseIndexQdrantUrl: "http://localhost:6333",
            });
            mockContextProxy.getSecret.mockReturnValue(undefined);
            configManager = new CodeIndexConfigManager(mockContextProxy);
            // Replace the snapshot with deliberately invalid runtime data to exercise
            // the defensive branch without mutating the frozen production snapshot.
            Reflect.set(configManager, "config", { ...configManager["config"], embedderProvider: "not-a-provider" });
            expect(configManager.isConfigured()).toBe(false);
        });
    });
});
//# sourceMappingURL=config-manager.spec.js.map