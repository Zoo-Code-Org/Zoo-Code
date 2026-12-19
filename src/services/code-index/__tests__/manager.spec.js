import { ContextProxy } from "../../../core/config/ContextProxy";
import { makeExtensionContext } from "../../../test-utils/vscode";
import { CodeIndexManagerRegistry } from "../code-index-manager-registry";
import { CodeIndexServiceFactory } from "../service-factory";
import { CodeIndexOrchestrator } from "../orchestrator";
import { CodeIndexSearchService } from "../search-service";
import * as path from "path";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
// Helper: create a mock vscode.Uri from an fsPath
function mockUri(fsPath, scheme = "file") {
    return {
        fsPath,
        scheme,
        authority: "",
        path: fsPath,
        toString: (_skipEncoding) => `${scheme}://${fsPath}`,
    };
}
// Mock vscode module
vi.mock("vscode", () => {
    const testPath = require("path");
    const testWorkspacePath = testPath.join(testPath.sep, "test", "workspace");
    return {
        Uri: {
            file: (p) => ({
                fsPath: p,
                scheme: "file",
                authority: "",
                path: p,
                toString: (_skipEncoding) => `file://${p}`,
            }),
            joinPath: vi.fn((...args) => ({ fsPath: args.join("/") })),
        },
        window: {
            activeTextEditor: null,
        },
        workspace: {
            workspaceFolders: [
                {
                    uri: {
                        fsPath: testWorkspacePath,
                        scheme: "file",
                        authority: "",
                        path: testWorkspacePath,
                        toString: (_skipEncoding) => `file://${testWorkspacePath}`,
                    },
                    name: "test",
                    index: 0,
                },
            ],
            createFileSystemWatcher: vi.fn().mockReturnValue({
                onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
                dispose: vi.fn(),
            }),
            getWorkspaceFolder: vi.fn(),
        },
        RelativePattern: vi.fn().mockImplementation(function (base, pattern) {
            return { base, pattern };
        }),
    };
});
// Mock only the essential dependencies
vi.mock("../../../utils/path", () => {
    const testPath = require("path");
    const testWorkspacePath = testPath.join(testPath.sep, "test", "workspace");
    return {
        getWorkspacePath: vi.fn(() => testWorkspacePath),
    };
});
// Mock fs/promises for RooIgnoreController
vi.mock("fs/promises", () => ({
    default: {
        readFile: vi.fn().mockRejectedValue(new Error("File not found")), // Simulate no .gitignore/.rooignore
    },
}));
// Mock file utils for RooIgnoreController
vi.mock("../../../utils/fs", () => ({
    fileExistsAtPath: vi.fn().mockResolvedValue(false), // Simulate no .rooignore file
}));
// Mock ignore module
vi.mock("ignore", () => ({
    default: vi.fn().mockReturnValue({
        add: vi.fn(),
        ignores: vi.fn().mockReturnValue(false),
    }),
}));
vi.mock("../state-manager", () => ({
    CodeIndexStateManager: vi.fn().mockImplementation(function () {
        return {
            onProgressUpdate: vi.fn(),
            getCurrentStatus: vi.fn(),
            dispose: vi.fn(),
            setSystemState: vi.fn(),
        };
    }),
}));
// Mock TelemetryService
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureEvent: vi.fn(),
        },
    },
}));
vi.mock("../service-factory");
const MockedCodeIndexServiceFactory = CodeIndexServiceFactory;
describe("CodeIndexManager - handleSettingsChange regression", () => {
    let mockContext;
    let manager;
    // Define test paths for use in tests
    const testWorkspacePath = path.join(path.sep, "test", "workspace");
    const testExtensionPath = path.join(path.sep, "test", "extension");
    const testStoragePath = path.join(path.sep, "test", "storage");
    const testGlobalStoragePath = path.join(path.sep, "test", "global-storage");
    const testLogPath = path.join(path.sep, "test", "log");
    beforeEach(() => {
        // Clear all instances before each test
        CodeIndexManagerRegistry.disposeAll();
        const workspaceStateStore = {};
        const globalStateStore = {};
        mockContext = {
            subscriptions: [],
            workspaceState: {
                get: vi.fn((key, defaultValue) => workspaceStateStore[key] ?? defaultValue),
                update: vi.fn(async (key, value) => {
                    workspaceStateStore[key] = value;
                }),
            },
            globalState: {
                get: vi.fn((key, defaultValue) => globalStateStore[key] ?? defaultValue),
                update: vi.fn(async (key, value) => {
                    globalStateStore[key] = value;
                }),
            },
            extensionUri: {},
            extensionPath: testExtensionPath,
            asAbsolutePath: vi.fn(),
            storageUri: {},
            storagePath: testStoragePath,
            globalStorageUri: {},
            globalStoragePath: testGlobalStoragePath,
            logUri: {},
            logPath: testLogPath,
            extensionMode: 3, // vscode.ExtensionMode.Test
            secrets: {},
            environmentVariableCollection: {},
            extension: {},
            languageModelAccessInformation: {},
        };
        manager = CodeIndexManagerRegistry.getOrCreate(mockContext);
    });
    afterEach(() => {
        CodeIndexManagerRegistry.disposeAll();
    });
    describe("configuration readiness", () => {
        it("does not regain readiness when a detached configuration finishes loading", async () => {
            let finishRefresh;
            const contextProxy = new ContextProxy(makeExtensionContext());
            vi.spyOn(contextProxy, "getGlobalState").mockReturnValue({ codebaseIndexEnabled: false });
            vi.spyOn(contextProxy, "getSecret").mockReturnValue(undefined);
            vi.spyOn(contextProxy, "refreshSecrets").mockReturnValue(new Promise((resolve) => {
                finishRefresh = resolve;
            }));
            const initialization = manager.initialize(contextProxy);
            expect(manager.isConfigurationLoaded).toBe(false);
            await manager.recoverFromError();
            finishRefresh();
            await initialization;
            expect(manager.isConfigurationLoaded).toBe(false);
        });
        it("keeps failed configuration unloaded until a settings refresh succeeds", async () => {
            const error = new Error("secrets refresh failed");
            const contextProxy = new ContextProxy(makeExtensionContext());
            vi.spyOn(contextProxy, "getGlobalState").mockReturnValue({ codebaseIndexEnabled: false });
            vi.spyOn(contextProxy, "getSecret").mockReturnValue(undefined);
            vi.spyOn(contextProxy, "refreshSecrets").mockRejectedValueOnce(error).mockResolvedValue(undefined);
            await expect(manager.initialize(contextProxy)).rejects.toThrow(error);
            expect(manager.isConfigurationLoaded).toBe(false);
            await manager.handleSettingsChange();
            expect(manager.isConfigurationLoaded).toBe(true);
            expect(manager.isInitialized).toBe(false);
        });
        it("marks disabled configuration loaded only after secrets refresh completes", async () => {
            let finishRefresh;
            const refresh = new Promise((resolve) => {
                finishRefresh = resolve;
            });
            const contextProxy = new ContextProxy(makeExtensionContext());
            vi.spyOn(contextProxy, "getGlobalState").mockReturnValue({ codebaseIndexEnabled: false });
            vi.spyOn(contextProxy, "getSecret").mockReturnValue(undefined);
            vi.spyOn(contextProxy, "refreshSecrets").mockReturnValue(refresh);
            expect(manager.isConfigurationLoaded).toBe(false);
            const initialization = manager.initialize(contextProxy);
            expect(contextProxy.refreshSecrets).toHaveBeenCalledOnce();
            expect(manager.isConfigurationLoaded).toBe(false);
            finishRefresh();
            await initialization;
            expect(manager.isConfigurationLoaded).toBe(true);
            expect(manager.isFeatureEnabled).toBe(false);
            expect(manager.isInitialized).toBe(false);
            await manager.recoverFromError();
            expect(manager.isConfigurationLoaded).toBe(false);
        });
    });
    describe("handleSettingsChange", () => {
        it("should log background indexing failures", async () => {
            const indexingError = new Error("indexing startup failed");
            const startIndexing = vi.fn().mockRejectedValue(indexingError);
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
            Object.defineProperty(manager, "_orchestrator", {
                value: { startIndexing, stopIndexing: vi.fn() },
                configurable: true,
            });
            manager["startIndexingInBackground"]();
            await Promise.resolve();
            expect(consoleErrorSpy).toHaveBeenCalledWith("[CodeIndexManager] Background indexing failed:", indexingError);
            consoleErrorSpy.mockRestore();
        });
        it("should not throw when called on uninitialized manager (regression test)", async () => {
            // This is the core regression test: handleSettingsChange() should not throw
            // when called before the manager is initialized (during first-time configuration)
            // Ensure manager is not initialized
            expect(manager.isInitialized).toBe(false);
            // Mock a minimal config manager that simulates first-time configuration
            const mockConfigManager = {
                loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: true }),
                isFeatureConfigured: true,
                isFeatureEnabled: true,
                getConfig: vi.fn().mockReturnValue({
                    isConfigured: true,
                    embedderProvider: providerIdentifiers.openai,
                    modelId: "text-embedding-3-small",
                    openAiOptions: { openAiNativeApiKey: "test-key" },
                    qdrantUrl: "http://localhost:6333",
                    qdrantApiKey: "test-key",
                    searchMinScore: 0.4,
                }),
            };
            manager._configManager = mockConfigManager;
            // Mock cache manager
            const mockCacheManager = {
                initialize: vi.fn(),
                clearCacheFile: vi.fn(),
            };
            manager._cacheManager = mockCacheManager;
            // Mock the feature state to simulate valid configuration that would normally trigger restart
            vi.spyOn(manager, "isFeatureEnabled", "get").mockReturnValue(true);
            vi.spyOn(manager, "isFeatureConfigured", "get").mockReturnValue(true);
            // Mock service factory to handle _recreateServices call
            const mockServiceFactoryInstance = {
                configManager: mockConfigManager,
                workspacePath: testWorkspacePath,
                cacheManager: mockCacheManager,
                createEmbedder: vi.fn().mockReturnValue({ embedderInfo: { name: "openai" } }),
                createVectorStore: vi.fn().mockReturnValue({}),
                createDirectoryScanner: vi.fn().mockReturnValue({}),
                createFileWatcher: vi.fn().mockReturnValue({
                    onDidStartBatchProcessing: vi.fn(),
                    onBatchProgressUpdate: vi.fn(),
                    watch: vi.fn(),
                    stopWatcher: vi.fn(),
                    dispose: vi.fn(),
                }),
                createServices: vi.fn().mockReturnValue({
                    embedder: { embedderInfo: { name: "openai" } },
                    vectorStore: {},
                    scanner: {},
                    fileWatcher: {
                        onDidStartBatchProcessing: vi.fn(),
                        onBatchProgressUpdate: vi.fn(),
                        watch: vi.fn(),
                        stopWatcher: vi.fn(),
                        dispose: vi.fn(),
                    },
                }),
                validateEmbedder: vi.fn().mockResolvedValue({ valid: true }),
            };
            MockedCodeIndexServiceFactory.mockImplementation(function () {
                return mockServiceFactoryInstance;
            });
            // The key test: this should NOT throw "CodeIndexManager not initialized" error
            await expect(manager.handleSettingsChange()).resolves.not.toThrow();
            // Verify that loadConfiguration was called (the method should still work)
            expect(mockConfigManager.loadConfiguration).toHaveBeenCalled();
        });
        it("should work normally when manager is initialized", async () => {
            // Mock a complete config manager with all required properties
            const mockConfigManager = {
                loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: true }),
                isFeatureConfigured: true,
                isFeatureEnabled: true,
                getConfig: vi.fn().mockReturnValue({
                    isConfigured: true,
                    embedderProvider: providerIdentifiers.openai,
                    modelId: "text-embedding-3-small",
                    openAiOptions: { openAiNativeApiKey: "test-key" },
                    qdrantUrl: "http://localhost:6333",
                    qdrantApiKey: "test-key",
                    searchMinScore: 0.4,
                }),
            };
            manager._configManager = mockConfigManager;
            // Mock cache manager
            const mockCacheManager = {
                initialize: vi.fn(),
                clearCacheFile: vi.fn(),
            };
            manager._cacheManager = mockCacheManager;
            manager._orchestrator = { stopWatcher: vi.fn(), stopIndexing: vi.fn() };
            manager._searchService = {};
            // Verify manager is considered initialized
            expect(manager.isInitialized).toBe(true);
            // Mock the feature state
            vi.spyOn(manager, "isFeatureEnabled", "get").mockReturnValue(true);
            vi.spyOn(manager, "isFeatureConfigured", "get").mockReturnValue(true);
            // Mock service factory to handle _recreateServices call
            const mockServiceFactoryInstance = {
                configManager: mockConfigManager,
                workspacePath: testWorkspacePath,
                cacheManager: mockCacheManager,
                createEmbedder: vi.fn().mockReturnValue({ embedderInfo: { name: "openai" } }),
                createVectorStore: vi.fn().mockReturnValue({}),
                createDirectoryScanner: vi.fn().mockReturnValue({}),
                createFileWatcher: vi.fn().mockReturnValue({
                    onDidStartBatchProcessing: vi.fn(),
                    onBatchProgressUpdate: vi.fn(),
                    watch: vi.fn(),
                    stopWatcher: vi.fn(),
                    dispose: vi.fn(),
                }),
                createServices: vi.fn().mockReturnValue({
                    embedder: { embedderInfo: { name: "openai" } },
                    vectorStore: {},
                    scanner: {},
                    fileWatcher: {
                        onDidStartBatchProcessing: vi.fn(),
                        onBatchProgressUpdate: vi.fn(),
                        watch: vi.fn(),
                        stopWatcher: vi.fn(),
                        dispose: vi.fn(),
                    },
                }),
                validateEmbedder: vi.fn().mockResolvedValue({ valid: true }),
            };
            MockedCodeIndexServiceFactory.mockImplementation(function () {
                return mockServiceFactoryInstance;
            });
            // Mock the methods that would be called during restart
            const recreateServicesSpy = vi.spyOn(manager, "_recreateServices");
            await manager.handleSettingsChange();
            // Verify that the restart sequence was called
            expect(mockConfigManager.loadConfiguration).toHaveBeenCalled();
            // _recreateServices should be called when requiresRestart is true
            expect(recreateServicesSpy).toHaveBeenCalled();
            // Note: startIndexing is NOT called by handleSettingsChange - it's only called by initialize()
        });
        it("should handle case when config manager is not set", async () => {
            // Ensure config manager is not set (edge case)
            ;
            manager._configManager = undefined;
            // This should not throw an error
            await expect(manager.handleSettingsChange()).resolves.not.toThrow();
        });
    });
    describe("embedder validation integration", () => {
        let mockServiceFactoryInstance;
        let mockStateManager;
        let mockEmbedder;
        let mockVectorStore;
        let mockScanner;
        let mockFileWatcher;
        beforeEach(() => {
            // Mock service factory objects
            mockEmbedder = { embedderInfo: { name: "openai" } };
            mockVectorStore = {};
            mockScanner = {};
            mockFileWatcher = {
                onDidStartBatchProcessing: vi.fn(),
                onBatchProgressUpdate: vi.fn(),
                watch: vi.fn(),
                stopWatcher: vi.fn(),
                dispose: vi.fn(),
            };
            // Mock service factory instance
            mockServiceFactoryInstance = {
                createServices: vi.fn().mockReturnValue({
                    embedder: mockEmbedder,
                    vectorStore: mockVectorStore,
                    scanner: mockScanner,
                    fileWatcher: mockFileWatcher,
                }),
                validateEmbedder: vi.fn(),
            };
            // Mock the ServiceFactory constructor
            MockedCodeIndexServiceFactory.mockImplementation(function () {
                return mockServiceFactoryInstance;
            });
            // Mock state manager methods directly on the existing instance
            mockStateManager = manager._stateManager;
            mockStateManager.setSystemState = vi.fn();
            // Mock config manager
            const mockConfigManager = {
                loadConfiguration: vitest.fn().mockResolvedValue({ requiresRestart: false }),
                isFeatureConfigured: true,
                isFeatureEnabled: true,
                getConfig: vitest.fn().mockReturnValue({
                    isConfigured: true,
                    embedderProvider: providerIdentifiers.openai,
                    modelId: "text-embedding-3-small",
                    openAiOptions: { openAiNativeApiKey: "test-key" },
                    qdrantUrl: "http://localhost:6333",
                    qdrantApiKey: "test-key",
                    searchMinScore: 0.4,
                }),
            };
            manager._configManager = mockConfigManager;
        });
        it("should create indexing services without a startup embedder validation request", async () => {
            mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({
                valid: false,
                error: "Embedder unavailable",
            });
            await manager["_recreateServices"]();
            expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled();
            expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled();
            expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Error", expect.any(String));
            expect(manager["_orchestrator"]).toBeInstanceOf(CodeIndexOrchestrator);
            expect(manager["_searchService"]).toBeInstanceOf(CodeIndexSearchService);
        });
        it("should handle embedder creation failure", async () => {
            // Arrange
            mockServiceFactoryInstance.createServices.mockImplementation(() => {
                throw new Error("Invalid configuration");
            });
            // Act & Assert - should throw the error
            await expect(manager._recreateServices()).rejects.toThrow("Invalid configuration");
            // Should not attempt validation if embedder creation fails
            expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled();
        });
    });
    describe("recoverFromError", () => {
        let mockConfigManager;
        let mockCacheManager;
        let mockStateManager;
        beforeEach(() => {
            // Mock config manager
            mockConfigManager = {
                loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: false }),
                isFeatureConfigured: true,
                isFeatureEnabled: true,
                getConfig: vi.fn().mockReturnValue({
                    isConfigured: true,
                    embedderProvider: providerIdentifiers.openai,
                    modelId: "text-embedding-3-small",
                    openAiOptions: { openAiNativeApiKey: "test-key" },
                    qdrantUrl: "http://localhost:6333",
                    qdrantApiKey: "test-key",
                    searchMinScore: 0.4,
                }),
            };
            manager._configManager = mockConfigManager;
            // Mock cache manager
            mockCacheManager = {
                initialize: vi.fn(),
                clearCacheFile: vi.fn(),
            };
            manager._cacheManager = mockCacheManager;
            // Mock state manager
            mockStateManager = manager._stateManager;
            mockStateManager.setSystemState = vi.fn();
            mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
                systemStatus: "Error",
                message: "Failed during initial scan: fetch failed",
                processedItems: 0,
                totalItems: 0,
                currentItemUnit: "items",
            });
            manager._orchestrator = { stopWatcher: vi.fn(), stopIndexing: vi.fn(), state: "Error" };
            manager._searchService = {};
            manager._serviceFactory = {};
        });
        it("stops the watcher before clearing its owner and accepts recovery without an owner", async () => {
            const orchestrator = manager["_orchestrator"];
            const ownersAtStop = [];
            const stop = vi.spyOn(orchestrator, "stopWatcher").mockImplementation(() => {
                ownersAtStop.push(manager["_orchestrator"]);
            });
            await manager.recoverFromError();
            expect(ownersAtStop).toEqual([orchestrator]);
            expect(manager["_orchestrator"]).toBeUndefined();
            await manager.recoverFromError();
            expect(stop).toHaveBeenCalledTimes(1);
        });
        it("clears service references and releases the recovery guard when stopping the watcher throws", async () => {
            const error = new Error("Watcher disposal failed");
            const orchestrator = manager["_orchestrator"];
            const stop = vi.spyOn(orchestrator, "stopWatcher").mockImplementation(() => {
                throw error;
            });
            const log = vi.spyOn(console, "error").mockImplementation(() => { });
            try {
                await expect(manager.recoverFromError()).resolves.toBeUndefined();
                expect(stop).toHaveBeenCalledOnce();
                expect(log).toHaveBeenCalledWith("Failed to clear error state during recovery:", error);
                expect(manager["_orchestrator"]).toBeUndefined();
                expect(manager["_configManager"]).toBeUndefined();
                expect(manager["_serviceFactory"]).toBeUndefined();
                expect(manager["_searchService"]).toBeUndefined();
                await manager.recoverFromError();
                expect(manager["_stateManager"].setSystemState).toHaveBeenCalledWith("Standby", "");
            }
            finally {
                log.mockRestore();
            }
        });
        it("should clear error state when recoverFromError is called", async () => {
            // Act
            await manager.recoverFromError();
            // Assert
            expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "");
        });
        it("should reset internal service instances", async () => {
            // Verify initial state
            expect(manager._configManager).toBeDefined();
            expect(manager._serviceFactory).toBeDefined();
            expect(manager._orchestrator).toBeDefined();
            expect(manager._searchService).toBeDefined();
            // Act
            await manager.recoverFromError();
            // Assert - all service instances should be undefined
            expect(manager._configManager).toBeUndefined();
            expect(manager._serviceFactory).toBeUndefined();
            expect(manager._orchestrator).toBeUndefined();
            expect(manager._searchService).toBeUndefined();
        });
        it("should make manager report as not initialized after recovery", async () => {
            // Verify initial state
            expect(manager.isInitialized).toBe(true);
            // Act
            await manager.recoverFromError();
            // Assert
            expect(manager.isInitialized).toBe(false);
        });
        it("should allow re-initialization after recovery", async () => {
            // Setup mock for re-initialization
            const mockServiceFactoryInstance = {
                createServices: vi.fn().mockReturnValue({
                    embedder: { embedderInfo: { name: "openai" } },
                    vectorStore: {},
                    scanner: {},
                    fileWatcher: {
                        onDidStartBatchProcessing: vi.fn(),
                        onBatchProgressUpdate: vi.fn(),
                        watch: vi.fn(),
                        stopWatcher: vi.fn(),
                        dispose: vi.fn(),
                    },
                }),
                validateEmbedder: vi.fn().mockResolvedValue({ valid: true }),
            };
            MockedCodeIndexServiceFactory.mockImplementation(function () {
                return mockServiceFactoryInstance;
            });
            // Act - recover from error
            await manager.recoverFromError();
            // Verify manager is not initialized
            expect(manager.isInitialized).toBe(false);
            // Mock context proxy for initialization
            const mockContextProxy = {
                getValue: vi.fn(),
                setValue: vi.fn(),
                storeSecret: vi.fn(),
                getSecret: vi.fn(),
                refreshSecrets: vi.fn().mockResolvedValue(undefined),
                getGlobalState: vi.fn().mockReturnValue({
                    codebaseIndexEnabled: true,
                    codebaseIndexQdrantUrl: "http://localhost:6333",
                    codebaseIndexEmbedderProvider: providerIdentifiers.openai,
                    codebaseIndexEmbedderModelId: "text-embedding-3-small",
                    codebaseIndexEmbedderModelDimension: 1536,
                    codebaseIndexSearchMaxResults: 10,
                    codebaseIndexSearchMinScore: 0.4,
                }),
            };
            // Enable workspace indexing before re-initialization
            await manager.setWorkspaceEnabled(true);
            // Re-initialize
            await manager.initialize(mockContextProxy);
            // Assert - manager should be initialized again
            expect(manager.isInitialized).toBe(true);
            expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled();
            expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled();
        });
        it("should be safe to call when not in error state (idempotent)", async () => {
            // Setup manager in non-error state
            mockStateManager.getCurrentStatus.mockReturnValue({
                systemStatus: "Standby",
                message: "",
                processedItems: 0,
                totalItems: 0,
                currentItemUnit: "items",
            });
            // Verify initial state is not error
            const initialStatus = manager.getCurrentStatus();
            expect(initialStatus.systemStatus).not.toBe("Error");
            // Act - call recoverFromError when not in error state
            await expect(manager.recoverFromError()).resolves.not.toThrow();
            // Assert - should still clear state and service instances
            expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "");
            expect(manager._configManager).toBeUndefined();
            expect(manager._serviceFactory).toBeUndefined();
            expect(manager._orchestrator).toBeUndefined();
            expect(manager._searchService).toBeUndefined();
        });
        it("should continue recovery even if setSystemState throws", async () => {
            // Setup state manager to throw on setSystemState
            mockStateManager.setSystemState.mockImplementation(() => {
                throw new Error("State update failed");
            });
            manager._configManager = mockConfigManager;
            manager._serviceFactory = {};
            manager._orchestrator = { stopWatcher: vi.fn(), stopIndexing: vi.fn() };
            manager._searchService = {};
            // Spy on console.error
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => { });
            // Act - should not throw despite setSystemState error
            await expect(manager.recoverFromError()).resolves.not.toThrow();
            // Assert - error should be logged
            expect(consoleErrorSpy).toHaveBeenCalledWith("Failed to clear error state during recovery:", expect.any(Error));
            // Assert - service instances should still be cleared
            expect(manager._configManager).toBeUndefined();
            expect(manager._serviceFactory).toBeUndefined();
            expect(manager._orchestrator).toBeUndefined();
            expect(manager._searchService).toBeUndefined();
            // Cleanup
            consoleErrorSpy.mockRestore();
        });
    });
    describe("workspace-enabled gating", () => {
        it("should not start indexing when workspace is not enabled", async () => {
            await manager.setAutoEnableDefault(false);
            const mockStateManager = manager._stateManager;
            mockStateManager.setSystemState = vi.fn();
            mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
                systemStatus: "Standby",
                message: "",
                processedItems: 0,
                totalItems: 0,
                currentItemUnit: "items",
            });
            expect(manager.isWorkspaceEnabled).toBe(false);
            await manager.startIndexing();
            expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Indexing", expect.any(String));
        });
        it("should include workspaceEnabled in getCurrentStatus", async () => {
            await manager.setAutoEnableDefault(false);
            const mockStateManager = manager._stateManager;
            mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
                systemStatus: "Standby",
                message: "",
                processedItems: 0,
                totalItems: 0,
                currentItemUnit: "items",
            });
            const status = manager.getCurrentStatus();
            expect(status.workspaceEnabled).toBe(false);
        });
        it("should persist workspace enabled state", async () => {
            await manager.setAutoEnableDefault(false);
            expect(manager.isWorkspaceEnabled).toBe(false);
            await manager.setWorkspaceEnabled(true);
            expect(manager.isWorkspaceEnabled).toBe(true);
            await manager.setWorkspaceEnabled(false);
            expect(manager.isWorkspaceEnabled).toBe(false);
        });
        it("should store enablement per folder URI, not per window", async () => {
            CodeIndexManagerRegistry.disposeAll();
            const vscode = await import("vscode");
            const folderAPath = path.join(path.sep, "test", "folderA");
            const folderBPath = path.join(path.sep, "test", "folderB");
            const folderAUri = mockUri(folderAPath);
            const folderBUri = mockUri(folderBPath);
            // Both folders share the same workspaceState (same window)
            const sharedStore = {};
            const sharedContext = {
                ...mockContext,
                workspaceState: {
                    get: vi.fn((key, defaultValue) => sharedStore[key] ?? defaultValue),
                    update: vi.fn(async (key, value) => {
                        sharedStore[key] = value;
                    }),
                },
                globalState: {
                    get: vi.fn((_key, _defaultValue) => false),
                    update: vi.fn(),
                },
            };
            vscode.workspace.workspaceFolders = [
                { uri: folderAUri, name: "folderA", index: 0 },
                { uri: folderBUri, name: "folderB", index: 1 },
            ];
            const managerA = CodeIndexManagerRegistry.getOrCreate(sharedContext, folderAPath);
            const managerB = CodeIndexManagerRegistry.getOrCreate(sharedContext, folderBPath);
            // Both start disabled (autoEnableDefault is false via globalState mock)
            expect(managerA.isWorkspaceEnabled).toBe(false);
            expect(managerB.isWorkspaceEnabled).toBe(false);
            // Enable A only
            await managerA.setWorkspaceEnabled(true);
            expect(managerA.isWorkspaceEnabled).toBe(true);
            expect(managerB.isWorkspaceEnabled).toBe(false);
            // Enable B, disable A
            await managerB.setWorkspaceEnabled(true);
            await managerA.setWorkspaceEnabled(false);
            expect(managerA.isWorkspaceEnabled).toBe(false);
            expect(managerB.isWorkspaceEnabled).toBe(true);
            CodeIndexManagerRegistry.disposeAll();
        });
    });
    describe("stopIndexing", () => {
        it("should delegate to orchestrator.stopIndexing()", () => {
            const mockOrchestrator = {
                stopIndexing: vi.fn(),
                stopWatcher: vi.fn(),
                state: "Indexing",
            };
            manager._orchestrator = mockOrchestrator;
            manager.stopIndexing();
            expect(mockOrchestrator.stopIndexing).toHaveBeenCalled();
        });
        it("should be safe to call when orchestrator is not set", () => {
            ;
            manager._orchestrator = undefined;
            expect(() => manager.stopIndexing()).not.toThrow();
        });
    });
    describe("handleSettingsChange - disable toggle bug fix", () => {
        it("should abort active indexing when feature is disabled", async () => {
            const mockOrchestrator = {
                stopIndexing: vi.fn(),
                stopWatcher: vi.fn(),
                state: "Indexing",
            };
            manager._orchestrator = mockOrchestrator;
            const mockConfigManager = {
                loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: false }),
                isFeatureConfigured: true,
                isFeatureEnabled: false,
            };
            manager._configManager = mockConfigManager;
            const mockStateManager = manager._stateManager;
            mockStateManager.setSystemState = vi.fn();
            await manager.handleSettingsChange();
            expect(mockOrchestrator.stopIndexing).toHaveBeenCalled();
            expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "Code indexing is disabled");
        });
    });
});
//# sourceMappingURL=manager.spec.js.map