import fs from "fs/promises"
import { RooIgnoreController } from "../../../core/ignore/RooIgnoreController"
import { ContextProxy } from "../../../core/config/ContextProxy"
import { deferred } from "../../../test-utils/deferred"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { CacheManager } from "../cache-manager"
import { CodeIndexManager } from "../manager"
import { CodeIndexManagerRegistry } from "../code-index-manager-registry"
import { CodeIndexServiceFactory } from "../service-factory"
import { CodeIndexOrchestrator } from "../orchestrator"
import { CodeIndexSearchService } from "../search-service"
import type { MockedClass } from "vitest"
import * as path from "path"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

// Helper: create a mock vscode.Uri from an fsPath
function mockUri(fsPath: string, scheme = "file") {
	return {
		fsPath,
		scheme,
		authority: "",
		path: fsPath,
		toString: (_skipEncoding?: boolean) => `${scheme}://${fsPath}`,
	}
}

// Mock vscode module
vi.mock("vscode", () => {
	const testPath = require("path")
	const testWorkspacePath = testPath.join(testPath.sep, "test", "workspace")
	return {
		Uri: {
			file: (p: string) => ({
				fsPath: p,
				scheme: "file",
				authority: "",
				path: p,
				toString: (_skipEncoding?: boolean) => `file://${p}`,
			}),
			joinPath: vi.fn((...args: any[]) => ({ fsPath: args.join("/") })),
		},
		window: {
			activeTextEditor: null,
			showWarningMessage: vi.fn(),
		},
		workspace: {
			workspaceFolders: [
				{
					uri: {
						fsPath: testWorkspacePath,
						scheme: "file",
						authority: "",
						path: testWorkspacePath,
						toString: (_skipEncoding?: boolean) => `file://${testWorkspacePath}`,
					},
					name: "test",
					index: 0,
				},
			],
			onDidChangeWorkspaceFolders: vi.fn(() => ({ dispose: vi.fn() })),
			createFileSystemWatcher: vi.fn().mockReturnValue({
				onDidCreate: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				onDidDelete: vi.fn().mockReturnValue({ dispose: vi.fn() }),
				dispose: vi.fn(),
			}),
			getWorkspaceFolder: vi.fn(),
		},
		RelativePattern: vi.fn().mockImplementation(function (base: any, pattern: any) {
			return { base, pattern }
		}),
	}
})

// Mock only the essential dependencies
vi.mock("../../../utils/path", () => {
	const testPath = require("path")
	const testWorkspacePath = testPath.join(testPath.sep, "test", "workspace")
	return {
		getWorkspacePath: vi.fn(() => testWorkspacePath),
	}
})

// Mock fs/promises for RooIgnoreController
vi.mock("fs/promises", () => ({
	default: {
		readFile: vi.fn().mockRejectedValue(Object.assign(new Error("File not found"), { code: "ENOENT" })),
	},
}))

// Mock file utils for RooIgnoreController
vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockResolvedValue(false), // Simulate no .rooignore file
}))

// Mock ignore module
vi.mock("ignore", () => ({
	default: vi.fn().mockReturnValue({
		add: vi.fn(),
		ignores: vi.fn().mockReturnValue(false),
	}),
}))

vi.mock("../state-manager", () => ({
	CodeIndexStateManager: vi.fn().mockImplementation(function () {
		return {
			onProgressUpdate: vi.fn(),
			getCurrentStatus: vi.fn(),
			dispose: vi.fn(),
			setSystemState: vi.fn(),
		}
	}),
}))

// Mock TelemetryService
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureEvent: vi.fn(),
		},
	},
}))

vi.mock("../service-factory")
const MockedCodeIndexServiceFactory = CodeIndexServiceFactory as MockedClass<typeof CodeIndexServiceFactory>

describe("CodeIndexManager - handleSettingsChange regression", () => {
	let mockContext: any
	let manager: CodeIndexManager

	// Define test paths for use in tests
	const testWorkspacePath = path.join(path.sep, "test", "workspace")
	const testExtensionPath = path.join(path.sep, "test", "extension")
	const testStoragePath = path.join(path.sep, "test", "storage")
	const testGlobalStoragePath = path.join(path.sep, "test", "global-storage")
	const testLogPath = path.join(path.sep, "test", "log")

	beforeEach(() => {
		// Clear all instances before each test
		CodeIndexManagerRegistry.disposeAll()

		const workspaceStateStore: Record<string, any> = {}
		const globalStateStore: Record<string, any> = {}
		mockContext = {
			subscriptions: [],
			workspaceState: {
				get: vi.fn((key: string, defaultValue?: any) => workspaceStateStore[key] ?? defaultValue),
				update: vi.fn(async (key: string, value: any) => {
					workspaceStateStore[key] = value
				}),
			} as any,
			globalState: {
				get: vi.fn((key: string, defaultValue?: any) => globalStateStore[key] ?? defaultValue),
				update: vi.fn(async (key: string, value: any) => {
					globalStateStore[key] = value
				}),
			} as any,
			extensionUri: {} as any,
			extensionPath: testExtensionPath,
			asAbsolutePath: vi.fn(),
			storageUri: {} as any,
			storagePath: testStoragePath,
			globalStorageUri: {} as any,
			globalStoragePath: testGlobalStoragePath,
			logUri: {} as any,
			logPath: testLogPath,
			extensionMode: 3, // vscode.ExtensionMode.Test
			secrets: {} as any,
			environmentVariableCollection: {} as any,
			extension: {} as any,
			languageModelAccessInformation: {} as any,
		}

		manager = CodeIndexManagerRegistry.getOrCreate(mockContext)!
	})

	afterEach(() => {
		CodeIndexManagerRegistry.disposeAll()
	})

	describe("configuration readiness", () => {
		it("does not regain readiness when a detached configuration finishes loading", async () => {
			let finishRefresh!: () => void
			const contextProxy = new ContextProxy(makeExtensionContext())
			vi.spyOn(contextProxy, "getGlobalState").mockReturnValue({ codebaseIndexEnabled: false })
			vi.spyOn(contextProxy, "getSecret").mockReturnValue(undefined)
			vi.spyOn(contextProxy, "refreshSecrets").mockReturnValue(
				new Promise<void>((resolve) => {
					finishRefresh = resolve
				}),
			)

			const initialization = manager.initialize(contextProxy)
			expect(manager.isConfigurationLoaded).toBe(false)
			await manager.recoverFromError()
			finishRefresh()
			await initialization
			expect(manager.isConfigurationLoaded).toBe(false)
		})

		it("keeps failed configuration unloaded until a settings refresh succeeds", async () => {
			const error = new Error("secrets refresh failed")
			const contextProxy = new ContextProxy(makeExtensionContext())
			vi.spyOn(contextProxy, "getGlobalState").mockReturnValue({ codebaseIndexEnabled: false })
			vi.spyOn(contextProxy, "getSecret").mockReturnValue(undefined)
			vi.spyOn(contextProxy, "refreshSecrets").mockRejectedValueOnce(error).mockResolvedValue(undefined)

			await expect(manager.initialize(contextProxy)).rejects.toThrow(error)
			expect(manager.isConfigurationLoaded).toBe(false)
			await manager.handleSettingsChange()
			expect(manager.isConfigurationLoaded).toBe(true)
			expect(manager.isInitialized).toBe(false)
		})

		it("marks disabled configuration loaded only after secrets refresh completes", async () => {
			let finishRefresh!: () => void
			const refresh = new Promise<void>((resolve) => {
				finishRefresh = resolve
			})
			const contextProxy = new ContextProxy(makeExtensionContext())
			vi.spyOn(contextProxy, "getGlobalState").mockReturnValue({ codebaseIndexEnabled: false })
			vi.spyOn(contextProxy, "getSecret").mockReturnValue(undefined)
			vi.spyOn(contextProxy, "refreshSecrets").mockReturnValue(refresh)

			expect(manager.isConfigurationLoaded).toBe(false)
			const initialization = manager.initialize(contextProxy)
			expect(contextProxy.refreshSecrets).toHaveBeenCalledOnce()
			expect(manager.isConfigurationLoaded).toBe(false)
			finishRefresh()
			await initialization

			expect(manager.isConfigurationLoaded).toBe(true)
			expect(manager.isFeatureEnabled).toBe(false)
			expect(manager.isInitialized).toBe(false)

			await manager.recoverFromError()
			expect(manager.isConfigurationLoaded).toBe(false)
		})
	})

	describe("handleSettingsChange", () => {
		it("should log background indexing failures", async () => {
			const indexingError = new Error("indexing startup failed")
			const startIndexing = vi.fn().mockRejectedValue(indexingError)
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
			Object.defineProperty(manager, "_orchestrator", {
				value: { startIndexing, stopIndexing: vi.fn() },
				configurable: true,
			})

			manager["startIndexingInBackground"]()
			await Promise.resolve()

			expect(consoleErrorSpy).toHaveBeenCalledWith(
				"[CodeIndexManager] Background indexing failed:",
				indexingError,
			)
			consoleErrorSpy.mockRestore()
		})

		it("should not throw when called on uninitialized manager (regression test)", async () => {
			// This is the core regression test: handleSettingsChange() should not throw
			// when called before the manager is initialized (during first-time configuration)

			// Ensure manager is not initialized
			expect(manager.isInitialized).toBe(false)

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
			}
			;(manager as any)._configManager = mockConfigManager

			// Mock cache manager
			const mockCacheManager = {
				initialize: vi.fn(),
				clearCacheFile: vi.fn(),
			}
			;(manager as any)._cacheManager = mockCacheManager

			// Mock the feature state to simulate valid configuration that would normally trigger restart
			vi.spyOn(manager, "isFeatureEnabled", "get").mockReturnValue(true)
			vi.spyOn(manager, "isFeatureConfigured", "get").mockReturnValue(true)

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
			}
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance as any
			})

			// The key test: this should NOT throw "CodeIndexManager not initialized" error
			await expect(manager.handleSettingsChange()).resolves.not.toThrow()

			// Verify that loadConfiguration was called (the method should still work)
			expect(mockConfigManager.loadConfiguration).toHaveBeenCalled()
		})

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
			}
			;(manager as any)._configManager = mockConfigManager

			// Mock cache manager
			const mockCacheManager = {
				initialize: vi.fn(),
				clearCacheFile: vi.fn(),
			}
			;(manager as any)._cacheManager = mockCacheManager

			// Simulate an initialized manager by setting the required properties
			;(manager as any)._orchestrator = { stopWatcher: vi.fn(), stopIndexing: vi.fn() }
			;(manager as any)._searchService = {}

			// Verify manager is considered initialized
			expect(manager.isInitialized).toBe(true)

			// Mock the feature state
			vi.spyOn(manager, "isFeatureEnabled", "get").mockReturnValue(true)
			vi.spyOn(manager, "isFeatureConfigured", "get").mockReturnValue(true)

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
			}
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance as any
			})

			const start = vi.spyOn(CodeIndexOrchestrator.prototype, "startIndexing").mockResolvedValueOnce(undefined)
			try {
				await manager.handleSettingsChange()

				expect(mockConfigManager.loadConfiguration).toHaveBeenCalled()
				expect(mockServiceFactoryInstance.createServices).toHaveBeenCalledOnce()
				expect(start).toHaveBeenCalledOnce()
			} finally {
				start.mockRestore()
			}
		})

		it("should handle case when config manager is not set", async () => {
			// Ensure config manager is not set (edge case)
			;(manager as any)._configManager = undefined

			// This should not throw an error
			await expect(manager.handleSettingsChange()).resolves.not.toThrow()
		})
	})

	describe("embedder validation integration", () => {
		let mockServiceFactoryInstance: any
		let mockStateManager: any
		let mockEmbedder: any
		let mockVectorStore: any
		let mockScanner: any
		let mockFileWatcher: any

		beforeEach(() => {
			// Mock service factory objects
			mockEmbedder = { embedderInfo: { name: "openai" } }
			mockVectorStore = {}
			mockScanner = {}
			mockFileWatcher = {
				onDidStartBatchProcessing: vi.fn(),
				onBatchProgressUpdate: vi.fn(),
				watch: vi.fn(),
				stopWatcher: vi.fn(),
				dispose: vi.fn(),
			}

			// Mock service factory instance
			mockServiceFactoryInstance = {
				createServices: vi.fn().mockReturnValue({
					embedder: mockEmbedder,
					vectorStore: mockVectorStore,
					scanner: mockScanner,
					fileWatcher: mockFileWatcher,
				}),
				validateEmbedder: vi.fn(),
			}

			// Mock the ServiceFactory constructor
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance
			})

			// Mock state manager methods directly on the existing instance
			mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()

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
			}
			;(manager as any)._configManager = mockConfigManager
		})

		it("disposes ignore controllers when services are recreated or the manager closes", async () => {
			await manager["_recreateServices"]()
			const first = manager["_rooIgnoreController"]
			if (!first) throw new Error("Expected a configured ignore controller")
			const disposeFirst = vi.spyOn(first, "dispose")

			await manager["_recreateServices"]()

			expect(disposeFirst).toHaveBeenCalledOnce()
			const second = manager["_rooIgnoreController"]
			if (!second || first === second) throw new Error("Expected a fresh ignore controller")
			const disposeSecond = vi.spyOn(second, "dispose")
			manager.dispose()
			expect(disposeSecond).toHaveBeenCalledOnce()
		})

		it("publishes only the newest recreation when gitignore reads overlap", async () => {
			let finishRead!: (content: string) => void
			vi.mocked(fs.readFile).mockReturnValueOnce(
				new Promise((resolve) => {
					finishRead = resolve
				}),
			)

			const stale = manager["_recreateServices"]()
			await expect(manager["_recreateServices"]()).resolves.toBe(true)
			const currentController = manager["_rooIgnoreController"]
			expect(currentController).toBeInstanceOf(RooIgnoreController)

			finishRead("")
			await expect(stale).resolves.toBe(false)
			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalledOnce()
			expect(manager["_rooIgnoreController"]).toBe(currentController)
		})

		it.each([false, true])(
			"discards late search responses from a replaced generation (failure: %s)",
			async (fails) => {
				const initializeCache = vi.spyOn(CacheManager.prototype, "initialize").mockResolvedValue(undefined)
				const start = vi.spyOn(CodeIndexOrchestrator.prototype, "startIndexing").mockResolvedValue(undefined)
				try {
					await manager.initialize(new ContextProxy(makeExtensionContext()))
				} finally {
					initializeCache.mockRestore()
					start.mockRestore()
				}
				const old = manager["_searchService"]
				if (!old) throw new Error("Expected installed search service")
				const matches = [{ id: 1, score: 0.8 }]
				const pending = deferred<typeof matches>()
				const oldSearch = vi.spyOn(old, "searchIndex").mockReturnValueOnce(pending.promise)
				const response = manager.searchIndex("original")
				expect(oldSearch).toHaveBeenCalledWith("original", undefined)
				await manager["_recreateServices"]()
				const current = manager["_searchService"]
				if (!current || current === old) throw new Error("Expected replacement search service")
				vi.spyOn(current, "searchIndex").mockResolvedValueOnce(matches)
				if (fails) pending.reject(new Error("retired search failed"))
				else pending.resolve(matches)
				await expect(response).resolves.toEqual([])
				await expect(manager.searchIndex("current")).resolves.toEqual(matches)
			},
		)

		it("rebuilds from the new settings when indexing is re-enabled", async () => {
			const config = manager["_configManager"]!
			const loaded = {
				configSnapshot: { enabled: true, configured: true, embedderProvider: providerIdentifiers.openai },
				currentConfig: config.getConfig(),
			}
			vi.mocked(config.loadConfiguration)
				.mockResolvedValueOnce({ ...loaded, requiresRestart: false })
				.mockResolvedValueOnce({ ...loaded, requiresRestart: true })
				.mockResolvedValueOnce({ ...loaded, requiresRestart: false })
			const initializeCache = vi.spyOn(CacheManager.prototype, "initialize").mockResolvedValue(undefined)
			const start = vi.spyOn(CodeIndexOrchestrator.prototype, "startIndexing").mockResolvedValue(undefined)
			try {
				const context = new ContextProxy(makeExtensionContext())
				await manager.initialize(context)
				const original = manager["_orchestrator"]
				expect(start.mock.contexts).toEqual([original])

				await manager.setWorkspaceEnabled(false)
				await manager.handleSettingsChange()
				expect(start.mock.contexts).toEqual([original])
				await expect(manager.searchIndex("search disabled workspace")).resolves.toEqual([])

				await manager.setWorkspaceEnabled(true)
				await expect(manager.searchIndex("search before rebuild")).resolves.toEqual([])
				await manager.initialize(context)
				const replacement = manager["_orchestrator"]
				expect(replacement).toBeInstanceOf(CodeIndexOrchestrator)
				expect(replacement).not.toBe(original)
				expect(start.mock.contexts).toEqual([original, replacement])
				expect(mockServiceFactoryInstance.createServices).toHaveBeenCalledTimes(2)
			} finally {
				initializeCache.mockRestore()
				start.mockRestore()
			}
		})

		it("does not publish services when recovery invalidates an in-flight rebuild", async () => {
			let finish!: () => void
			const paused = new Promise<void>((resolve) => {
				finish = resolve
			})
			const initializeRules = vi.spyOn(RooIgnoreController.prototype, "initialize").mockReturnValueOnce(paused)
			try {
				const rebuilding = manager["_recreateServices"]()
				await vi.waitFor(() => expect(initializeRules).toHaveBeenCalledOnce())
				await manager.recoverFromError()
				finish()
				await expect(rebuilding).resolves.toBe(false)
				expect(mockServiceFactoryInstance.createServices).not.toHaveBeenCalled()
				expect(manager["_orchestrator"]).toBeUndefined()
				expect(manager["_rooIgnoreController"]).toBeUndefined()
			} finally {
				finish()
				initializeRules.mockRestore()
			}
		})

		it("starts replacement services once when settings supersede initialization", async () => {
			const config = manager["_configManager"]!
			const loaded = {
				configSnapshot: { enabled: true, configured: true, embedderProvider: providerIdentifiers.openai },
				currentConfig: config.getConfig(),
			}
			vi.mocked(config.loadConfiguration)
				.mockResolvedValueOnce({ ...loaded, requiresRestart: false })
				.mockResolvedValueOnce({ ...loaded, requiresRestart: true })
			let finishRead!: (content: string) => void
			const read = vi.mocked(fs.readFile)
			read.mockClear()
			read.mockReturnValueOnce(
				new Promise((resolve) => {
					finishRead = resolve
				}),
			)
			const loadCache = vi.spyOn(CacheManager.prototype, "initialize").mockResolvedValueOnce(undefined)
			const start = vi.spyOn(CodeIndexOrchestrator.prototype, "startIndexing").mockResolvedValue(undefined)
			try {
				const initialization = manager.initialize(new ContextProxy(makeExtensionContext()))
				await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
				await manager.handleSettingsChange()
				expect(start).toHaveBeenCalledOnce()
				expect(start.mock.contexts[0]).toBe(manager["_orchestrator"])

				finishRead("")
				await initialization
				expect(start).toHaveBeenCalledOnce()
				expect(loadCache).toHaveBeenCalledOnce()
				expect(mockServiceFactoryInstance.createServices).toHaveBeenCalledOnce()
			} finally {
				loadCache.mockRestore()
				start.mockRestore()
			}
		})

		it("does not publish or start services when the manager closes during ignore initialization", async () => {
			let finishInitialization!: () => void
			const initialize = vi.spyOn(RooIgnoreController.prototype, "initialize").mockReturnValueOnce(
				new Promise<void>((resolve) => {
					finishInitialization = resolve
				}),
			)
			const loadCache = vi.spyOn(CacheManager.prototype, "initialize").mockResolvedValueOnce(undefined)
			const start = vi.spyOn(CodeIndexOrchestrator.prototype, "startIndexing")
			try {
				const initialization = manager.initialize(new ContextProxy(makeExtensionContext()))
				await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce())
				manager.dispose()
				finishInitialization()

				await expect(initialization).resolves.toEqual({ requiresRestart: false })
				expect(mockServiceFactoryInstance.createServices).not.toHaveBeenCalled()
				expect(manager["_rooIgnoreController"]).toBeUndefined()
				expect(manager["_orchestrator"]).toBeUndefined()
				expect(start).not.toHaveBeenCalled()
			} finally {
				initialize.mockRestore()
				loadCache.mockRestore()
				start.mockRestore()
			}
		})

		it("should create indexing services without a startup embedder validation request", async () => {
			mockServiceFactoryInstance.validateEmbedder.mockResolvedValue({
				valid: false,
				error: "Embedder unavailable",
			})

			await manager["_recreateServices"]()

			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled()
			expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled()
			expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Error", expect.any(String))
			expect(manager["_orchestrator"]).toBeInstanceOf(CodeIndexOrchestrator)
			expect(manager["_searchService"]).toBeInstanceOf(CodeIndexSearchService)
		})

		it("should handle embedder creation failure", async () => {
			// Arrange
			mockServiceFactoryInstance.createServices.mockImplementation(() => {
				throw new Error("Invalid configuration")
			})

			// Act & Assert - should throw the error
			await expect((manager as any)._recreateServices()).rejects.toThrow("Invalid configuration")
			expect(manager["_rooIgnoreController"]).toBeUndefined()

			// Should not attempt validation if embedder creation fails
			expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled()
		})
	})

	describe("recoverFromError", () => {
		let mockConfigManager: any
		let mockCacheManager: any
		let mockStateManager: any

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
			}
			;(manager as any)._configManager = mockConfigManager

			// Mock cache manager
			mockCacheManager = {
				initialize: vi.fn(),
				clearCacheFile: vi.fn(),
			}
			;(manager as any)._cacheManager = mockCacheManager

			// Mock state manager
			mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()
			mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
				systemStatus: "Error",
				message: "Failed during initial scan: fetch failed",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			// Mock orchestrator and search service to simulate initialized state
			;(manager as any)._orchestrator = { stopWatcher: vi.fn(), stopIndexing: vi.fn(), state: "Error" }
			;(manager as any)._searchService = {}
			;(manager as any)._serviceFactory = {}
		})

		it("stops the watcher before clearing its owner and accepts recovery without an owner", async () => {
			const orchestrator = manager["_orchestrator"]!
			const ownersAtStop: Array<CodeIndexOrchestrator | undefined> = []
			const stop = vi.spyOn(orchestrator, "stopIndexing").mockImplementation(() => {
				ownersAtStop.push(manager["_orchestrator"])
			})
			await manager.recoverFromError()
			expect(ownersAtStop).toEqual([orchestrator])
			expect(manager["_orchestrator"]).toBeUndefined()
			await manager.recoverFromError()
			expect(stop).toHaveBeenCalledTimes(1)
		})

		it("clears service references and releases the recovery guard when stopping the watcher throws", async () => {
			const error = new Error("Watcher disposal failed")
			const orchestrator = manager["_orchestrator"]!
			const stop = vi.spyOn(orchestrator, "stopIndexing").mockImplementation(() => {
				throw error
			})
			const log = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await expect(manager.recoverFromError()).resolves.toBeUndefined()
				expect(stop).toHaveBeenCalledOnce()
				expect(log).toHaveBeenCalledWith("Failed to clear error state during recovery:", error)
				expect(manager["_orchestrator"]).toBeUndefined()
				expect(manager["_configManager"]).toBeUndefined()
				expect(manager["_serviceFactory"]).toBeUndefined()
				expect(manager["_searchService"]).toBeUndefined()
				await manager.recoverFromError()
				expect(manager["_stateManager"].setSystemState).toHaveBeenCalledWith("Standby", "")
			} finally {
				log.mockRestore()
			}
		})

		it("should clear error state when recoverFromError is called", async () => {
			// Act
			await manager.recoverFromError()

			// Assert
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "")
		})

		it("should reset internal service instances", async () => {
			// Verify initial state
			expect((manager as any)._configManager).toBeDefined()
			expect((manager as any)._serviceFactory).toBeDefined()
			expect((manager as any)._orchestrator).toBeDefined()
			expect((manager as any)._searchService).toBeDefined()

			// Act
			await manager.recoverFromError()

			// Assert - all service instances should be undefined
			expect((manager as any)._configManager).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()
		})

		it("should make manager report as not initialized after recovery", async () => {
			// Verify initial state
			expect(manager.isInitialized).toBe(true)

			// Act
			await manager.recoverFromError()

			// Assert
			expect(manager.isInitialized).toBe(false)
		})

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
			}
			MockedCodeIndexServiceFactory.mockImplementation(function () {
				return mockServiceFactoryInstance as any
			})

			// Act - recover from error
			await manager.recoverFromError()

			// Verify manager is not initialized
			expect(manager.isInitialized).toBe(false)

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
			}

			// Enable workspace indexing before re-initialization
			await manager.setWorkspaceEnabled(true)

			// Re-initialize
			await manager.initialize(mockContextProxy as any)

			// Assert - manager should be initialized again
			expect(manager.isInitialized).toBe(true)
			expect(mockServiceFactoryInstance.createServices).toHaveBeenCalled()
			expect(mockServiceFactoryInstance.validateEmbedder).not.toHaveBeenCalled()
		})

		it("should be safe to call when not in error state (idempotent)", async () => {
			// Setup manager in non-error state
			mockStateManager.getCurrentStatus.mockReturnValue({
				systemStatus: "Standby",
				message: "",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			// Verify initial state is not error
			const initialStatus = manager.getCurrentStatus()
			expect(initialStatus.systemStatus).not.toBe("Error")

			// Act - call recoverFromError when not in error state
			await expect(manager.recoverFromError()).resolves.not.toThrow()

			// Assert - should still clear state and service instances
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "")
			expect((manager as any)._configManager).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()
		})

		it("should continue recovery even if setSystemState throws", async () => {
			// Setup state manager to throw on setSystemState
			mockStateManager.setSystemState.mockImplementation(() => {
				throw new Error("State update failed")
			})

			// Setup manager with service instances
			;(manager as any)._configManager = mockConfigManager
			;(manager as any)._serviceFactory = {}
			;(manager as any)._orchestrator = { stopWatcher: vi.fn(), stopIndexing: vi.fn() }
			;(manager as any)._searchService = {}

			// Spy on console.error
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Act - should not throw despite setSystemState error
			await expect(manager.recoverFromError()).resolves.not.toThrow()

			// Assert - error should be logged
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				"Failed to clear error state during recovery:",
				expect.any(Error),
			)

			// Assert - service instances should still be cleared
			expect((manager as any)._configManager).toBeUndefined()
			expect((manager as any)._serviceFactory).toBeUndefined()
			expect((manager as any)._orchestrator).toBeUndefined()
			expect((manager as any)._searchService).toBeUndefined()

			// Cleanup
			consoleErrorSpy.mockRestore()
		})
	})

	describe("workspace-enabled gating", () => {
		it("should not start indexing when workspace is not enabled", async () => {
			await manager.setAutoEnableDefault(false)

			const mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()
			mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
				systemStatus: "Standby",
				message: "",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			expect(manager.isWorkspaceEnabled).toBe(false)

			await manager.startIndexing()

			expect(mockStateManager.setSystemState).not.toHaveBeenCalledWith("Indexing", expect.any(String))
		})

		it("should include workspaceEnabled in getCurrentStatus", async () => {
			await manager.setAutoEnableDefault(false)

			const mockStateManager = (manager as any)._stateManager
			mockStateManager.getCurrentStatus = vi.fn().mockReturnValue({
				systemStatus: "Standby",
				message: "",
				processedItems: 0,
				totalItems: 0,
				currentItemUnit: "items",
			})

			const status = manager.getCurrentStatus()
			expect(status.workspaceEnabled).toBe(false)
		})

		it("should persist workspace enabled state", async () => {
			await manager.setAutoEnableDefault(false)
			expect(manager.isWorkspaceEnabled).toBe(false)

			await manager.setWorkspaceEnabled(true)
			expect(manager.isWorkspaceEnabled).toBe(true)

			await manager.setWorkspaceEnabled(false)
			expect(manager.isWorkspaceEnabled).toBe(false)
		})

		it("should store enablement per folder URI, not per window", async () => {
			CodeIndexManagerRegistry.disposeAll()

			const vscode = await import("vscode")

			const folderAPath = path.join(path.sep, "test", "folderA")
			const folderBPath = path.join(path.sep, "test", "folderB")
			const folderAUri = mockUri(folderAPath)
			const folderBUri = mockUri(folderBPath)

			// Both folders share the same workspaceState (same window)
			const sharedStore: Record<string, any> = {}
			const sharedContext = {
				...mockContext,
				workspaceState: {
					get: vi.fn((key: string, defaultValue?: any) => sharedStore[key] ?? defaultValue),
					update: vi.fn(async (key: string, value: any) => {
						sharedStore[key] = value
					}),
				} as any,
				globalState: {
					get: vi.fn((_key: string, _defaultValue?: any) => false),
					update: vi.fn(),
				} as any,
			}

			// Patch workspaceFolders to include both folders
			;(vscode.workspace as any).workspaceFolders = [
				{ uri: folderAUri, name: "folderA", index: 0 },
				{ uri: folderBUri, name: "folderB", index: 1 },
			]

			const managerA = CodeIndexManagerRegistry.getOrCreate(sharedContext, folderAPath)!
			const managerB = CodeIndexManagerRegistry.getOrCreate(sharedContext, folderBPath)!

			// Both start disabled (autoEnableDefault is false via globalState mock)
			expect(managerA.isWorkspaceEnabled).toBe(false)
			expect(managerB.isWorkspaceEnabled).toBe(false)

			// Enable A only
			await managerA.setWorkspaceEnabled(true)

			expect(managerA.isWorkspaceEnabled).toBe(true)
			expect(managerB.isWorkspaceEnabled).toBe(false)

			// Enable B, disable A
			await managerB.setWorkspaceEnabled(true)
			await managerA.setWorkspaceEnabled(false)

			expect(managerA.isWorkspaceEnabled).toBe(false)
			expect(managerB.isWorkspaceEnabled).toBe(true)

			CodeIndexManagerRegistry.disposeAll()
		})
	})

	describe("stopIndexing", () => {
		it("should delegate to orchestrator.stopIndexing()", () => {
			const mockOrchestrator = {
				stopIndexing: vi.fn(),
				stopWatcher: vi.fn(),
				state: "Indexing",
			}
			;(manager as any)._orchestrator = mockOrchestrator

			manager.stopIndexing()

			expect(mockOrchestrator.stopIndexing).toHaveBeenCalled()
		})

		it("should be safe to call when orchestrator is not set", () => {
			;(manager as any)._orchestrator = undefined

			expect(() => manager.stopIndexing()).not.toThrow()
		})
	})

	describe("handleSettingsChange - disable toggle bug fix", () => {
		it("should abort active indexing when feature is disabled", async () => {
			const mockOrchestrator = {
				stopIndexing: vi.fn(),
				stopWatcher: vi.fn(),
				state: "Indexing",
			}
			;(manager as any)._orchestrator = mockOrchestrator

			const mockConfigManager = {
				loadConfiguration: vi.fn().mockResolvedValue({ requiresRestart: false }),
				isFeatureConfigured: true,
				isFeatureEnabled: false,
			}
			;(manager as any)._configManager = mockConfigManager

			const mockStateManager = (manager as any)._stateManager
			mockStateManager.setSystemState = vi.fn()

			await manager.handleSettingsChange()

			expect(mockOrchestrator.stopIndexing).toHaveBeenCalled()
			expect(mockStateManager.setSystemState).toHaveBeenCalledWith("Standby", "Code indexing is disabled")
		})
	})
})
