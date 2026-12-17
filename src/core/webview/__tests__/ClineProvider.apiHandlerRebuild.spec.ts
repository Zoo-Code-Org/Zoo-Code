import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest core/webview/__tests__/ClineProvider.apiHandlerRebuild.spec.ts

import * as vscode from "vscode"
import { z } from "zod"
import { makeCompositeDisposable } from "../../../test-utils/vscode"

import { TelemetryService } from "@roo-code/telemetry"
import { getModelId, RooCodeEventName, type ProviderSettings } from "@roo-code/types"

import { ProviderSettingsManager } from "../../config/ProviderSettingsManager"
import { ContextProxy } from "../../config/ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../../config/activeProviderSettings"
import type { Mode } from "../../../shared/modes"
import { Task, TaskOptions } from "../../task/Task"
import { ClineProvider } from "../ClineProvider"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

// Mock setup
vi.mock("fs/promises", () => ({
	mkdir: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue(""),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../utils/storage", () => ({
	getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
}))

vi.mock("p-wait-for", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("delay", () => {
	const delayFn = (_ms: number) => Promise.resolve()
	delayFn.createDelay = () => delayFn
	delayFn.reject = () => Promise.reject(new Error("Delay rejected"))
	delayFn.range = () => Promise.resolve()
	return { default: delayFn }
})

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	Disposable: { from: (...subscriptions: vscode.Disposable[]) => makeCompositeDisposable(...subscriptions) },
	Uri: {
		joinPath: vi.fn(),
		file: vi.fn(),
	},
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showErrorMessage: vi.fn(),
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
			update: vi.fn(),
		}),
		onDidChangeConfiguration: vi.fn().mockImplementation(() => {
			return {
				dispose: vi.fn(),
			}
		}),
	},
	env: {
		uriScheme: "vscode",
		language: "en",
		appName: "Visual Studio Code",
	},
	ExtensionMode: {
		Production: 1,
		Development: 2,
		Test: 3,
	},
	version: "1.85.0",
}))

vi.mock("../../../utils/tts", () => ({
	setTtsEnabled: vi.fn(),
	setTtsSpeed: vi.fn(),
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(),
}))

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => {
	return {
		default: vi.fn().mockImplementation(function () {
			return {
				initializeFilePaths: vi.fn(),
				dispose: vi.fn(),
			}
		}),
	}
})

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function (options) {
		const mockTask = {
			api: undefined,
			abortTask: vi.fn(),
			handleWebviewAskResponse: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
			overwriteClineMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			taskId: options?.historyItem?.id || "test-task-id",
			emit: vi.fn(),
			setTaskApiConfigName: vi.fn(),
			updateApiConfiguration: vi.fn().mockImplementation(function (this: any, newConfig: any) {
				this.apiConfiguration = newConfig
			}),
		}
		// Define apiConfiguration as a property so tests can read it
		Object.defineProperty(mockTask, "apiConfiguration", {
			value: options?.apiConfiguration || {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4",
			},
			writable: true,
			configurable: true,
		})
		return mockTask
	}),
}))

vi.mock("@roo-code/cloud", () => ({
	CloudService: {
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return {
				isAuthenticated: vi.fn().mockReturnValue(false),
			}
		},
	},
	getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}))

describe("ClineProvider - API Handler Rebuild Guard", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any
	let defaultTaskOptions: TaskOptions
	let buildApiHandlerMock: any

	beforeEach(async () => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const globalState: Record<string, any> = {
			mode: "code",
			currentApiConfigName: "test-config",
		}

		const secrets: Record<string, string | undefined> = {}

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: { fsPath: "/test/path" } as vscode.Uri,
			globalState: {
				get: vi.fn().mockImplementation((key: string) => {
					return globalState[key]
				}),
				update: vi.fn().mockImplementation((key: string, value: any) => {
					return (globalState[key] = value)
				}),
				keys: vi.fn().mockImplementation(() => {
					return Object.keys(globalState)
				}),
			},
			secrets: {
				get: vi.fn().mockImplementation((key: string) => {
					return secrets[key]
				}),
				store: vi.fn().mockImplementation((key: string, value: string | undefined) => {
					return (secrets[key] = value)
				}),
				delete: vi.fn().mockImplementation((key: string) => {
					return delete secrets[key]
				}),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			subscriptions: [],
			extension: {
				packageJSON: { version: "1.0.0" },
			},
			globalStorageUri: {
				fsPath: "/test/storage/path",
			},
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			appendLine: vi.fn(),
			clear: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		mockPostMessage = vi.fn()

		mockWebviewView = {
			webview: {
				postMessage: mockPostMessage,
				html: "",
				options: {},
				onDidReceiveMessage: vi.fn(),
				asWebviewUri: vi.fn(),
			},
			visible: true,
			onDidDispose: vi.fn().mockImplementation(() => {
				return { dispose: vi.fn() }
			}),
			onDidChangeVisibility: vi.fn().mockImplementation(() => {
				return { dispose: vi.fn() }
			}),
		} as unknown as vscode.WebviewView

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)
		await provider.contextProxy.initialize()
		// Start without the snapshot from initial fixture storage; profile tests seed their own mapping.
		provider["initialModeConfigIds"] = Promise.resolve({})

		// Mock providerSettingsManager
		;(provider as any).providerSettingsManager = {
			export: vi.fn().mockResolvedValue({
				currentApiConfigName: "test-config",
				apiConfigs: {
					"test-config": {
						id: "test-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4",
					},
				},
				modeApiConfigs: {},
			}),
			saveConfig: vi.fn().mockResolvedValue("test-id"),
			listConfig: vi.fn().mockResolvedValue([
				{
					name: "test-config",
					id: "test-id",
					apiProvider: providerIdentifiers.openrouter,
					modelId: "openai/gpt-4",
				},
			]),
			deleteConfig: vi.fn(),
			setModeConfig: vi.fn(),
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
			activateProfile: vi.fn().mockResolvedValue({
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4",
			}),
			getProfile: vi.fn().mockResolvedValue({
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4",
			}),
		}

		provider.providerSettingsManager.getStoredProfiles = provider.providerSettingsManager.export

		// Get the buildApiHandler mock
		const { buildApiHandler } = await import("../../../api")
		buildApiHandlerMock = vi.mocked(buildApiHandler)

		// Setup default mock implementation
		buildApiHandlerMock.mockReturnValue({
			getModel: vi.fn().mockReturnValue({
				id: "openai/gpt-4",
				info: { contextWindow: 128000 },
			}),
		})

		defaultTaskOptions = {
			provider,
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4",
			},
		}

		await provider.resolveWebviewView(mockWebviewView)
	})

	describe("credentials for task-specific profiles", () => {
		it.each(
			["active-profile", "task-profile"].flatMap((name) =>
				[undefined, "rotated-token"].map((token) => ({ name, token })),
			),
		)("updates $name with token=$token without switching the task", async ({ name, token }) => {
			const activeSettings = {
				apiProvider: providerIdentifiers.zooGateway,
				zooGatewayModelId: "model-a",
				zooSessionToken: "active-token",
			}
			const taskSettings = {
				apiProvider: providerIdentifiers.zooGateway,
				zooGatewayModelId: "model-b",
				zooSessionToken: "task-token",
			}
			await provider.contextProxy.setProviderSettings(activeSettings, "active-profile")
			const task = new Task({ ...defaultTaskOptions, apiConfiguration: taskSettings, startTask: false })
			Object.defineProperty(task, "taskApiConfigName", { value: "task-profile" })
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(task)
			const update = vi.spyOn(task, "updateApiConfiguration")
			vi.mocked(provider.providerSettingsManager.getProfile).mockResolvedValue({
				name,
				id: "saved-id",
				apiProvider: providerIdentifiers.zooGateway,
				zooGatewayModelId: "saved-model",
				zooSessionToken: "saved-token",
			})
			await provider.updateProviderProfileCredentials(name, { zooSessionToken: token })
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("active-profile")
			expect(task.taskApiConfigName).toBe("task-profile")
			const fresh = new ContextProxy(mockContext)
			await fresh.initialize()
			expect(fresh.getProviderSettings().zooSessionToken).toBe(name === "active-profile" ? token : "active-token")
			expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith(
				name,
				expect.objectContaining({ zooGatewayModelId: "saved-model", zooSessionToken: token }),
			)
			expect(update).not.toHaveBeenCalled()
			expect(provider.contextProxy.getProviderSettings().zooGatewayModelId).toBe("model-a")
		})
		it.each(["task-profile", "deleted-profile"])(
			"refreshes Zoo session credentials for %s synchronously",
			(name) => {
				const settings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "task-model",
					zooSessionToken: "old-token",
				}
				const task = new Task({ ...defaultTaskOptions, apiConfiguration: settings, startTask: false })
				Object.defineProperty(task, "taskApiConfigName", { value: name })
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(task)
				provider.updateZooTaskCredentials({
					zooSessionToken: "new-token",
					zooGatewayBaseUrl: "https://zoo.example/api/gateway/v1",
				})
				expect(task.apiConfiguration).toEqual({
					...settings,
					zooSessionToken: "new-token",
					zooGatewayBaseUrl: "https://zoo.example/api/gateway/v1",
				})
				expect(task.taskApiConfigName).toBe(name)
				provider.updateZooTaskCredentials({ zooSessionToken: undefined })
				expect(task.apiConfiguration).toEqual({
					...settings,
					zooSessionToken: undefined,
					zooGatewayBaseUrl: "https://zoo.example/api/gateway/v1",
				})
			},
		)
		it("does not change another provider's task during a Zoo session update", () => {
			const settings = { apiProvider: providerIdentifiers.openai, openAiApiKey: "other-key" }
			const task = new Task({ ...defaultTaskOptions, apiConfiguration: settings, startTask: false })
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(task)
			provider.updateZooTaskCredentials({ zooSessionToken: "new-token" })
			expect(task.updateApiConfiguration).not.toHaveBeenCalled()
			expect(task.apiConfiguration).toEqual(settings)
		})
		test("clears saved credentials even when another window made the active snapshot stale", async () => {
			const manager = new ProviderSettingsManager(mockContext)
			await manager.saveConfig("active-profile", {
				id: "active-id",
				apiProvider: providerIdentifiers.zooGateway,
				zooSessionToken: "old-token",
			})
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			await provider.contextProxy.setProviderSettings(
				{ apiProvider: providerIdentifiers.zooGateway, zooSessionToken: "old-token" },
				"active-profile",
			)
			const other = new ContextProxy(mockContext)
			await other.initialize()
			await other.setProviderSettings({ apiProvider: providerIdentifiers.openai }, "other-profile")
			await expect(
				provider.updateProviderProfileCredentials("active-profile", { zooSessionToken: undefined }),
			).rejects.toThrow("another window")
			expect((await manager.getProfile({ name: "active-profile" })).zooSessionToken).toBeUndefined()
			const fresh = new ContextProxy(mockContext)
			await fresh.initialize()
			expect(fresh.getGlobalState("currentApiConfigName")).toBe("other-profile")
			expect(fresh.getProviderSettings().apiProvider).toBe(providerIdentifiers.openai)
		})

		test("does not undo a profile switch that settles before the credential fence", async () => {
			await provider.contextProxy.setProviderSettings(
				{ apiProvider: providerIdentifiers.zooGateway, zooSessionToken: "old-token" },
				"active-zoo",
			)
			vi.mocked(provider.providerSettingsManager.getProfile).mockResolvedValue({
				name: "active-zoo",
				id: "active-id",
				apiProvider: providerIdentifiers.zooGateway,
			})
			let release = () => {}
			let entered = () => {}
			const pending = new Promise<void>((resolve) => {
				release = resolve
			})
			const started = new Promise<void>((resolve) => {
				entered = resolve
			})
			const store = vi.mocked(mockContext.secrets.store)
			const persist = store.getMockImplementation()
			store.mockImplementationOnce(async (key, value) => {
				entered()
				await pending
				await persist?.(key, value)
			})
			const switched = provider.contextProxy.setProviderSettings(
				{ apiProvider: providerIdentifiers.openai },
				"other-profile",
			)
			let credentials: Promise<void> | undefined
			try {
				await Promise.race([started, switched])
				const fence = vi.spyOn(provider.contextProxy, "withProviderSettingsMutation")
				credentials = provider.updateProviderProfileCredentials("active-zoo", {
					zooSessionToken: "rotated-token",
				})
				await vi.waitFor(() => expect(fence).toHaveBeenCalledTimes(1))
			} finally {
				release()
				await Promise.allSettled([switched, ...(credentials ? [credentials] : [])])
			}
			await switched
			await credentials
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("other-profile")
			expect(provider.contextProxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.openai)
		})

		test("does not activate Zoo when the same saved name now uses another active provider", async () => {
			await provider.contextProxy.setProviderSettings(
				{ apiProvider: providerIdentifiers.openai, openAiApiKey: "active-key" },
				"saved-zoo",
			)
			vi.mocked(provider.providerSettingsManager.getProfile).mockResolvedValue({
				name: "saved-zoo",
				id: "saved-id",
				apiProvider: providerIdentifiers.zooGateway,
			})
			await provider.updateProviderProfileCredentials("saved-zoo", { zooSessionToken: "rotated-token" })
			expect(provider.contextProxy.getProviderSettings()).toMatchObject({
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "active-key",
			})
			expect(provider.contextProxy.getProviderSettings().zooSessionToken).toBeUndefined()
		})
	})

	describe("profile mutation freshness fence", () => {
		it.each(["activateProfile", "setModeConfig"] as const)(
			"does not change the active record when %s fails",
			async (method) => {
				const before = provider.contextProxy.getProviderSettings()
				const manager = provider["providerSettingsManager"]
				vi.mocked(manager[method]).mockRejectedValueOnce(new Error("injected supporting store failure"))
				await expect(provider.activateProviderProfile({ name: "test-config" })).rejects.toThrow(
					"storage may have changed",
				)
				expect(provider.contextProxy.getProviderSettings()).toEqual(before)
			},
		)

		const settings = { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" }
		const operations = [
			{
				operation: "save",
				run: (provider: ClineProvider) => provider.upsertProviderProfile("test-config", settings),
			},
			{
				operation: "activate",
				run: (provider: ClineProvider) => provider.activateProviderProfile({ name: "test-config" }),
			},
			{
				operation: "model",
				run: (provider: ClineProvider) =>
					provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
						openRouterModelId: "new-model",
					}),
			},
			{
				operation: "rename",
				run: (provider: ClineProvider) => provider.renameProviderProfile("test-config", "renamed", settings),
			},
			{
				operation: "delete",
				run: (provider: ClineProvider) => provider.deleteAndActivateProviderProfile("old-profile"),
			},
		]
		test.each(operations)("rejects stale $operation before any profile or mode write", async ({ run }) => {
			await provider.contextProxy.setProviderSettings(settings, "test-config")
			const other = new ContextProxy(mockContext)
			await other.initialize()
			await other.setProviderSettings({ ...settings, openRouterApiKey: "rotated" }, "other-profile")
			vi.mocked(mockContext.secrets.store).mockClear()
			vi.mocked(mockContext.globalState.update).mockClear()
			await Promise.allSettled([run(provider)])
			const manager = provider.providerSettingsManager
			expect(manager.saveConfig).not.toHaveBeenCalled()
			expect(manager.deleteConfig).not.toHaveBeenCalled()
			expect(manager.activateProfile).not.toHaveBeenCalled()
			expect(manager.setModeConfig).not.toHaveBeenCalled()
			expect(mockContext.secrets.store).not.toHaveBeenCalled()
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("listApiConfigMeta", expect.anything())
		})
		test.each([true, false])(
			"after a failed load, allows a new profile but protects an existing name: %s",
			async (existing) => {
				await mockContext.secrets.store(ACTIVE_PROVIDER_SECRET_KEY, "invalid")
				await provider.contextProxy.initialize()
				const manager = provider.providerSettingsManager
				await mockContext.secrets.store(
					LEGACY_PROVIDER_PROFILES_SECRET_KEY,
					JSON.stringify({
						currentApiConfigName: "test-config",
						apiConfigs: existing
							? { "test-config": { apiProvider: "unknown", apiKey: "recovery-key" } }
							: {},
					}),
				)
				const result = await provider.upsertProviderProfile("test-config", settings)
				if (existing) {
					expect(result).toBeUndefined()
					expect(manager.saveConfig).not.toHaveBeenCalled()
					expect(manager.setModeConfig).not.toHaveBeenCalled()
				} else {
					expect(result).toBe("test-id")
					expect(manager.saveConfig).toHaveBeenCalledWith("test-config", settings)
					expect(provider.contextProxy.getProviderSettings()).toMatchObject(settings)
				}
			},
		)

		test("refuses a save with credentials but no provider before changing named storage", async () => {
			await provider.upsertProviderProfile("ambiguous-profile", { openRouterApiKey: "foreign-key" })
			expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
			expect(provider.providerSettingsManager.setModeConfig).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalled()
		})

		test.each([true, false])(
			"rejects invalid profile fields before an activating=%s save changes storage",
			async (activate) => {
				// The cast permits invalid JavaScript input that the TypeScript setting type cannot express.
				const config = {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "key",
					openAiApiKey: 42,
				} as unknown as ProviderSettings
				vi.mocked(mockContext.secrets.store).mockClear()
				await provider.upsertProviderProfile("invalid-profile", config, activate)
				const manager = provider.providerSettingsManager
				expect(manager.saveConfig).not.toHaveBeenCalled()
				expect(manager.setModeConfig).not.toHaveBeenCalled()
				expect(mockContext.secrets.store).not.toHaveBeenCalled()
			},
		)

		test.each(["activate", "delete", "rename"])(
			"refuses unbound credentials before %s can change storage",
			async (operation) => {
				const manager = provider.providerSettingsManager
				vi.mocked(manager.getProfile).mockResolvedValue({
					name: "test-config",
					id: "test-id",
					apiKey: "foreign-key",
				})
				vi.mocked(manager.export).mockResolvedValue({
					currentApiConfigName: "test-config",
					apiConfigs: { "test-config": { id: "test-id", apiKey: "foreign-key" } },
				})
				const stored = vi.mocked(mockContext.secrets.store)
				stored.mockClear()
				const result =
					operation === "activate"
						? provider.activateProviderProfile({ name: "test-config" })
						: operation === "rename"
							? provider.renameProviderProfile("old-profile", "renamed", { apiKey: "foreign-key" })
							: provider.deleteAndActivateProviderProfile("old-profile")
				await expect(result).rejects.toThrow(
					operation === "delete" ? "last profile" : "credentials without a provider",
				)
				expect(manager.saveConfig).not.toHaveBeenCalled()
				expect(manager.deleteConfig).not.toHaveBeenCalled()
				expect(manager.activateProfile).not.toHaveBeenCalled()
				expect(manager.setModeConfig).not.toHaveBeenCalled()
				expect(stored).not.toHaveBeenCalled()
			},
		)
		test.each([undefined, ""])(
			"allows activation of an empty profile with a cleared credential: %s",
			async (apiKey) => {
				vi.mocked(provider.providerSettingsManager.getProfile).mockResolvedValue({
					name: "empty",
					id: "empty-id",
					apiKey,
				})
				await expect(provider.activateProviderProfile({ name: "empty" })).resolves.toBeUndefined()
				expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("empty")
				expect(provider.contextProxy.getSecret("apiKey")).toBe(apiKey)
			},
		)

		test("refuses to delete the only profile without changing storage", async () => {
			const manager = provider.providerSettingsManager
			vi.mocked(manager.listConfig).mockResolvedValue([{ name: "only-profile", id: "only-id" }])
			vi.mocked(manager.export).mockResolvedValue({
				currentApiConfigName: "only-profile",
				apiConfigs: { "only-profile": { id: "only-id" } },
			})
			vi.mocked(mockContext.secrets.store).mockClear()
			await expect(provider.deleteAndActivateProviderProfile("only-profile")).rejects.toThrow(
				"You cannot delete the last profile",
			)
			expect(manager.saveConfig).not.toHaveBeenCalled()
			expect(manager.deleteConfig).not.toHaveBeenCalled()
			expect(manager.activateProfile).not.toHaveBeenCalled()
			expect(manager.setModeConfig).not.toHaveBeenCalled()
			expect(mockContext.secrets.store).not.toHaveBeenCalled()
		})

		test("rejects a fallback that becomes unbound before deletion without changing storage", async () => {
			const manager = provider.providerSettingsManager
			vi.mocked(manager.getProfile).mockResolvedValue({
				name: "test-config",
				id: "test-id",
				apiKey: "foreign-key",
			})
			vi.mocked(mockContext.secrets.store).mockClear()
			await expect(provider.deleteAndActivateProviderProfile("old-profile")).rejects.toThrow(
				"credentials without a provider",
			)
			expect(manager.saveConfig).not.toHaveBeenCalled()
			expect(manager.deleteConfig).not.toHaveBeenCalled()
			expect(manager.activateProfile).not.toHaveBeenCalled()
			expect(manager.setModeConfig).not.toHaveBeenCalled()
			expect(mockContext.secrets.store).not.toHaveBeenCalled()
		})

		test("skips an unbound fallback when deleting a profile and activates the next valid profile", async () => {
			const manager = provider.providerSettingsManager
			vi.mocked(manager.listConfig).mockResolvedValue([
				{ name: "unbound", id: "unbound-id" },
				{ name: "valid", id: "valid-id" },
			])
			vi.mocked(manager.export).mockResolvedValue({
				currentApiConfigName: "unbound",
				apiConfigs: {
					unbound: { id: "unbound-id", apiKey: "foreign-key" },
					valid: { id: "valid-id", ...settings },
				},
			})
			vi.mocked(manager.getProfile).mockImplementation(async (args) =>
				"name" in args && args.name === "unbound"
					? { name: "unbound", id: "unbound-id", apiKey: "foreign-key" }
					: { name: "valid", id: "valid-id", ...settings },
			)
			await provider.deleteAndActivateProviderProfile("old-profile")
			expect(manager.export).toHaveBeenCalledTimes(1)
			expect(manager.getProfile).not.toHaveBeenCalledWith({ name: "unbound" })
			expect(manager.deleteConfig).toHaveBeenCalledWith("old-profile")
			expect(manager.activateProfile).toHaveBeenCalledWith({ name: "valid" })
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("valid")
		})

		test.each(["rename", "delete"])("allows a fresh %s to finish named and active writes", async (operation) => {
			const manager = provider.providerSettingsManager
			vi.mocked(manager.getProfile).mockImplementation(async (args) => ({
				...settings,
				id: "test-id",
				name: "name" in args ? args.name : "test-config",
			}))
			if (operation === "rename") await provider.renameProviderProfile("old-profile", "renamed", settings)
			else await provider.deleteAndActivateProviderProfile("old-profile")
			expect(manager.deleteConfig).toHaveBeenCalledWith("old-profile")
			expect(manager.activateProfile).toHaveBeenCalledWith({
				name: operation === "rename" ? "renamed" : "test-config",
			})
			expect(provider.contextProxy.getProviderSettings()).toMatchObject(settings)
		})
	})

	describe("upsertProviderProfile", () => {
		test("calls updateApiConfiguration when provider/model unchanged but profile settings changed (explicit save)", async () => {
			// Create a task with the current config
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// Save settings with SAME provider and model (simulating Save button click)
			await provider.upsertProviderProfile(
				"test-config",
				{
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
					// Other settings that might change
					rateLimitSeconds: 5,
					modelTemperature: 0.7,
				},
				true,
			)

			// Verify updateApiConfiguration was called because we force rebuild on explicit save/switch
			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
					rateLimitSeconds: 5,
					modelTemperature: 0.7,
				}),
			)
			// Verify task.apiConfiguration was synchronized
			expect((mockTask as any).apiConfiguration.openRouterModelId).toBe("openai/gpt-4")
			expect((mockTask as any).apiConfiguration.rateLimitSeconds).toBe(5)
			expect((mockTask as any).apiConfiguration.modelTemperature).toBe(0.7)
		})

		test("calls updateApiConfiguration when provider changes", async () => {
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// Change provider to anthropic
			await provider.upsertProviderProfile(
				"test-config",
				{
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-3-5-sonnet-20241022",
				},
				true,
			)

			// Verify updateApiConfiguration was called since provider changed
			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-3-5-sonnet-20241022",
				}),
			)
		})

		test("calls updateApiConfiguration when model changes", async () => {
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// Change model to different model
			await provider.upsertProviderProfile(
				"test-config",
				{
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "anthropic/claude-3-5-sonnet-20241022",
				},
				true,
			)

			// Verify updateApiConfiguration was called since model changed
			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "anthropic/claude-3-5-sonnet-20241022",
				}),
			)
		})

		test("does nothing when no task is running", async () => {
			// Don't add any task to stack
			buildApiHandlerMock.mockClear()

			await provider.upsertProviderProfile(
				"test-config",
				{
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
				true,
			)

			// Should not call buildApiHandler when there's no task
			expect(buildApiHandlerMock).not.toHaveBeenCalled()
		})
	})

	describe("updateProfileModel", () => {
		const storedProfile = {
			name: "test-config",
			id: "test-id",
			apiProvider: providerIdentifiers.openrouter,
			openRouterModelId: "openai/gpt-4",
			rateLimitSeconds: 5,
			reasoningEffort: "high",
		}

		beforeEach(() => {
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue(storedProfile)
			vi.mocked(vscode.window.showErrorMessage).mockClear()
		})

		test("merges the patch into the latest stored profile, keeping newer settings and clearing null keys", async () => {
			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
				reasoningEffort: null,
			})

			const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
			expect(saveConfig).toHaveBeenCalledTimes(1)
			const [name, saved] = saveConfig.mock.calls[0]
			expect(name).toBe("test-config")
			expect(saved).toMatchObject({
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "anthropic/claude",
				rateLimitSeconds: 5,
			})
			expect(saved).not.toHaveProperty("reasoningEffort")
			expect(saved).not.toHaveProperty("name")
		})

		test.each([
			["reasoningEffort", "high"],
			["modelMaxTokens", 4096],
			["modelMaxThinkingTokens", 2048],
			["awsCustomArn", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/old"],
			["awsCustomArnBaseModelId", "anthropic.claude-3-sonnet-20240229-v1:0"],
			["awsModelContextWindow", 200000],
		])("clears the reset-only key %s when the patch sets it to null", async (key, storedValue) => {
			provider["providerSettingsManager"].getProfile = vi
				.fn()
				.mockResolvedValue({ ...storedProfile, [key]: storedValue })

			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
				[key]: null,
			})

			const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			expect(saveConfig).toHaveBeenCalledTimes(1)
			const saved = saveConfig.mock.calls[0][1]
			expect(saved).toMatchObject({ openRouterModelId: "anthropic/claude" })
			expect(saved).not.toHaveProperty(key)
		})

		test("rebuilds the current task API handler with the new model", async () => {
			const mockTask = new Task({ ...defaultTaskOptions })
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({ id: "openai/gpt-4", info: { contextWindow: 128000 } }),
			} as unknown as typeof mockTask.api
			await provider.addClineToStack(mockTask)

			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})

			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({ openRouterModelId: "anthropic/claude" }),
			)
		})

		test("rejects the update when the stored provider differs from the expected provider", async () => {
			await provider.updateProfileModel("test-config", providerIdentifiers.anthropic, {
				apiModelId: "claude-sonnet-4-5",
			})

			expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalled()
		})

		test("treats a stored profile without apiProvider as anthropic and persists that provider", async () => {
			const { apiProvider: _apiProvider, ...unsetProfile } = storedProfile
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue(unsetProfile)

			await provider.updateProfileModel("test-config", providerIdentifiers.anthropic, {
				apiModelId: "claude-sonnet-4-5",
			})

			const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
			expect(saveConfig).toHaveBeenCalledTimes(1)
			expect(saveConfig.mock.calls[0][1]).toMatchObject({
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-sonnet-4-5",
			})
		})

		test("rejects patch keys outside the model and reset allow-list", async () => {
			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
				openRouterApiKey: "stolen",
			})

			expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalled()
		})

		test("only allows reset keys to be cleared, so a patch cannot set a Bedrock custom ARN", async () => {
			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
				awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/other-model",
			})

			expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalled()
		})

		describe("Bedrock custom ARN invariant", () => {
			const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/unvetted"
			const bedrockWithArn = {
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: "custom-arn",
				awsCustomArn: arn,
				awsCustomArnBaseModelId: "anthropic.claude-3-sonnet-20240229-v1:0",
				awsModelContextWindow: 200000,
				awsRegion: "us-east-1",
			}

			beforeEach(() => {
				provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue(bedrockWithArn)
			})

			test("drops the retained ARN and its context fields when the patch omits them", async () => {
				await provider.updateProfileModel("test-config", providerIdentifiers.bedrock, {
					apiModelId: "anthropic.claude-3-haiku-20240307-v1:0",
				})

				const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
				expect(saveConfig).toHaveBeenCalledTimes(1)
				const saved = saveConfig.mock.calls[0][1]
				expect(saved).toMatchObject({
					apiModelId: "anthropic.claude-3-haiku-20240307-v1:0",
					awsRegion: "us-east-1",
				})
				expect(saved).not.toHaveProperty("awsCustomArn")
				expect(saved).not.toHaveProperty("awsCustomArnBaseModelId")
				expect(saved).not.toHaveProperty("awsModelContextWindow")
			})

			test("keeps the ARN while custom-arn stays selected", async () => {
				await provider.updateProfileModel("test-config", providerIdentifiers.bedrock, {
					apiModelId: "custom-arn",
				})

				expect(vi.mocked(provider["providerSettingsManager"].saveConfig).mock.calls[0][1]).toMatchObject({
					apiModelId: "custom-arn",
					awsCustomArn: arn,
				})
			})

			test.each([
				["no ARN", undefined],
				["a blank ARN", "  "],
			])("rejects selecting custom-arn when the profile has %s", async (_name, awsCustomArn) => {
				provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
					name: "test-config",
					id: "test-id",
					apiProvider: providerIdentifiers.bedrock,
					apiModelId: "anthropic.claude-3-haiku-20240307-v1:0",
					awsCustomArn,
				})

				await provider.updateProfileModel("test-config", providerIdentifiers.bedrock, {
					apiModelId: "custom-arn",
				})

				expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).toHaveBeenCalled()
			})
		})

		test("rejects an empty or non-string model id", async () => {
			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, { openRouterModelId: "" })
			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, { openRouterModelId: 42 })

			expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
		})

		test("reports a partial write without restoring stale named-profile data", async () => {
			const manager = provider["providerSettingsManager"]
			vi.mocked(manager.setModeConfig).mockRejectedValueOnce(new Error("activation failed"))

			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})

			const saved = vi.mocked(manager.saveConfig).mock.calls.map(([, config]) => config.openRouterModelId)
			expect(saved).toEqual(["anthropic/claude"])
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.update_profile_model_partial")
		})

		test("reports partial storage failure without a destructive rollback", async () => {
			const manager = provider["providerSettingsManager"]
			vi.mocked(manager.setModeConfig).mockRejectedValue(new Error("activation failed"))

			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})

			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.update_profile_model_partial")
		})

		test("finishes activation after the caller timed out instead of leaving a saved but inactive profile", async () => {
			vi.useFakeTimers()

			try {
				const realGetState = provider.getState.bind(provider)
				let release!: () => void
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				let calls = 0
				vi.spyOn(provider, "getState").mockImplementation(async () => {
					// 1st call: allow-list check. 2nd call: activation inside persistProviderProfile.
					if (++calls === 2) await gate
					return realGetState()
				})

				const update = provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
					openRouterModelId: "anthropic/claude",
				})

				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
				await update
				expect(provider["providerSettingsManager"].setModeConfig).not.toHaveBeenCalled()

				release()
				await vi.advanceTimersByTimeAsync(0)

				const manager = provider["providerSettingsManager"]
				expect(manager.setModeConfig).toHaveBeenCalledTimes(1)
				expect(vi.mocked(manager.saveConfig).mock.calls.map(([, config]) => config.openRouterModelId)).toEqual([
					"anthropic/claude",
				])
			} finally {
				vi.useRealTimers()
			}
		})

		test("upsertProviderProfile finishes activation after the caller timed out", async () => {
			vi.useFakeTimers()

			try {
				const realGetState = provider.getState.bind(provider)
				let release!: () => void
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				let calls = 0
				vi.spyOn(provider, "getState").mockImplementation(async () => {
					// 1st call: activation inside persistProviderProfile.
					if (++calls === 1) await gate
					return realGetState()
				})

				const upsert = provider.upsertProviderProfile(
					"test-config",
					{ apiProvider: providerIdentifiers.openrouter, openRouterModelId: "anthropic/claude" },
					true,
				)

				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
				await expect(upsert).resolves.toBeUndefined()

				const manager = provider["providerSettingsManager"]
				expect(manager.setModeConfig).not.toHaveBeenCalled()

				release()
				await vi.advanceTimersByTimeAsync(0)

				expect(manager.saveConfig).toHaveBeenCalledTimes(1)
				expect(manager.setModeConfig).toHaveBeenCalledTimes(1)
			} finally {
				vi.useRealTimers()
			}
		})

		test("holds the next profile mutation until a timed-out model update settles", async () => {
			vi.useFakeTimers()

			try {
				const realGetState = provider.getState.bind(provider)
				let release!: () => void
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				let calls = 0
				vi.spyOn(provider, "getState").mockImplementation(async () => {
					if (++calls === 2) await gate
					return realGetState()
				})
				const manager = provider["providerSettingsManager"]
				manager.activateProfile = vi.fn().mockResolvedValue({
					name: "other-profile",
					id: "other-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4.1-mini",
				})

				const update = provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
					openRouterModelId: "anthropic/claude",
				})
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
				await update

				const next = provider.activateProviderProfile({ name: "other-profile" })
				await vi.advanceTimersByTimeAsync(0)
				expect(manager.activateProfile).not.toHaveBeenCalled()

				release()
				await vi.advanceTimersByTimeAsync(0)
				await next

				expect(manager.activateProfile).toHaveBeenCalledTimes(1)
				// One write set from the model update, one from the queued activation.
				expect(manager.setModeConfig).toHaveBeenCalledTimes(2)
			} finally {
				vi.useRealTimers()
			}
		})

		test("keeps the active record unchanged when a mode write fails and never rolls back named data", async () => {
			const manager = provider["providerSettingsManager"]
			const events: string[] = []
			vi.mocked(manager.saveConfig).mockImplementation(async (_name, config) => {
				events.push(`save:${config.openRouterModelId}`)
				return "test-id"
			})
			vi.mocked(manager.setModeConfig).mockImplementationOnce(async () => {
				expect(provider.contextProxy.getProviderSettings().openRouterModelId).not.toBe("anthropic/claude")
				events.push("mode:failed")
				throw new Error("mode write failed")
			})
			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})
			expect(events).toEqual(["save:anthropic/claude", "mode:failed"])
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.update_profile_model_partial")
		})

		test("rejects a model that the organization allow-list forbids", async () => {
			const realGetState = provider.getState.bind(provider)
			vi.spyOn(provider, "getState").mockImplementation(async () => ({
				...(await realGetState()),
				organizationAllowList: {
					allowAll: false,
					providers: {
						[providerIdentifiers.openrouter]: { allowAll: false, models: ["openai/gpt-4"] },
					},
				},
			}))

			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})

			expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
			expect(vscode.window.showErrorMessage).toHaveBeenCalled()
		})
	})

	describe("activateProviderProfile", () => {
		it("uses a named profile changed after the cancellable read", async () => {
			const manager = provider.providerSettingsManager
			const original = {
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://old.example/v1",
				openAiApiKey: "old-key",
			}
			const replacement = { ...original, openAiBaseUrl: "https://new.example/v1", openAiApiKey: "new-key" }
			const revisionLock = await import("../../config/providerSettingsLock")
			const readRevision = revisionLock.readProviderRevision
			let fenceEntered = false
			vi.spyOn(revisionLock, "readProviderRevision").mockImplementation(async (context) => {
				fenceEntered = true
				return readRevision(context)
			})
			vi.mocked(manager.getProfile).mockImplementation(async () => (fenceEntered ? replacement : original))
			await provider.activateProviderProfile({ name: "test-config" })
			expect(provider.contextProxy.getProviderSettings()).toMatchObject({
				openAiBaseUrl: replacement.openAiBaseUrl,
				openAiApiKey: replacement.openAiApiKey,
			})
		})

		it("rejects a newly unbound candidate before any profile write", async () => {
			const manager = provider.providerSettingsManager
			const before = provider.contextProxy.getProviderSettings()
			vi.mocked(manager.getProfile)
				.mockResolvedValueOnce({
					name: "test-config",
					id: "test-id",
					apiProvider: providerIdentifiers.openai,
					openAiApiKey: "old-key",
				})
				.mockResolvedValue({ name: "test-config", id: "test-id", openAiApiKey: "new-key" })
			await expect(provider.activateProviderProfile({ name: "test-config" })).rejects.toThrow(
				"credentials without a provider",
			)
			expect(manager.activateProfile).not.toHaveBeenCalled()
			expect(manager.saveConfig).not.toHaveBeenCalled()
			expect(provider.contextProxy.getProviderSettings()).toEqual(before)
		})

		test("serializes provider profile mutations without interleaving", async () => {
			const events: string[] = []
			let resolveFirst!: () => void

			provider["providerSettingsManager"].getProfile = vi
				.fn()
				.mockImplementationOnce(async () => {
					events.push("first:start")
					await new Promise<void>((resolve) => {
						resolveFirst = resolve
					})
					events.push("first:end")
					return {
						name: "first-profile",
						id: "first-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4",
					}
				})
				.mockResolvedValueOnce({
					name: "first-profile",
					id: "first-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				})
				.mockImplementationOnce(async () => {
					events.push("second:start")
					return {
						name: "second-profile",
						id: "second-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4.1-mini",
					}
				})
				.mockResolvedValue({
					name: "second-profile",
					id: "second-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4.1-mini",
				})

			const first = provider.activateProviderProfile({ name: "first-profile" })
			const second = provider.activateProviderProfile({ name: "second-profile" })

			await vi.waitFor(() => expect(events).toEqual(["first:start"]))

			resolveFirst()
			await first
			await second

			expect(events).toEqual(["first:start", "first:end", "second:start"])
		})

		test("provider profile mutation rejection does not poison later queued mutations", async () => {
			const firstError = new Error("first profile failed")

			provider["providerSettingsManager"].getProfile = vi
				.fn()
				.mockRejectedValueOnce(firstError)
				.mockResolvedValue({
					name: "second-profile",
					id: "second-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4.1-mini",
				})

			await expect(provider.activateProviderProfile({ name: "first-profile" })).rejects.toThrow(firstError)
			await expect(provider.activateProviderProfile({ name: "second-profile" })).resolves.toBeUndefined()
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("second-profile")
		})

		test("timed-out mutations abort before writing state and advance the queue", async () => {
			vi.useFakeTimers()
			vi.mocked(mockContext.secrets.store).mockClear()
			const logSpy = vi.spyOn(provider, "log")
			let resolveFirst!: () => void
			const firstActivation = new Promise<void>((resolve) => {
				resolveFirst = resolve
			})
			provider["providerSettingsManager"].getProfile = vi
				.fn()
				.mockImplementationOnce(async () => {
					await firstActivation
					return {
						name: "first-profile",
						id: "first-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4",
					}
				})
				.mockResolvedValue({
					name: "second-profile",
					id: "second-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4.1-mini",
				})

			try {
				const first = provider.activateProviderProfile({ name: "first-profile" })
				const firstResult = expect(first).rejects.toThrow("Provider profile mutation timed out")
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS)
				await firstResult

				// Queue advanced immediately on timeout — second enqueues now.
				const second = provider.activateProviderProfile({ name: "second-profile" })
				// activateProfile not yet called for second (it runs in the next microtask).
				expect(provider["providerSettingsManager"].getProfile).toHaveBeenCalledTimes(1)

				// The second mutation completes while the first read is still parked.
				await expect(second).resolves.toBeUndefined()
				resolveFirst()
				await vi.advanceTimersByTimeAsync(0)
				expect(provider["providerSettingsManager"].getProfile).toHaveBeenCalledTimes(3)
				// Aborted first activation wrote nothing; only second profile is set.
				expect(provider.contextProxy.getProviderSettings().openRouterModelId).toBe("openai/gpt-4.1-mini")
				expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("second-profile")
				const writes = vi
					.mocked(mockContext.secrets.store)
					.mock.calls.filter(([key]) => key === ACTIVE_PROVIDER_SECRET_KEY)
					.map(
						([, raw]) =>
							z.object({ values: z.object({ currentApiConfigName: z.string() }) }).parse(JSON.parse(raw))
								.values.currentApiConfigName,
					)
				expect(writes).toEqual(["second-profile"])
				expect(logSpy).toHaveBeenCalledWith("Provider profile mutation timed out; aborting in-flight mutation")
			} finally {
				resolveFirst()
				await vi.advanceTimersByTimeAsync(0)
				vi.useRealTimers()
			}
		})

		test("mode switch preserves its default task when queued behind a profile mutation", async () => {
			let releaseProfileActivation!: () => void
			const profileActivation = new Promise<void>((resolve) => {
				releaseProfileActivation = resolve
			})
			provider["providerSettingsManager"].getProfile = vi
				.fn()
				.mockImplementationOnce(async () => {
					await profileActivation
					return {
						name: "first-profile",
						id: "first-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4",
					}
				})
				.mockResolvedValue({
					name: "first-profile",
					id: "first-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				})

			const firstTask = new Task(defaultTaskOptions)
			const secondTask = new Task(defaultTaskOptions)
			Object.defineProperty(firstTask, "taskId", { value: "first-task-id" })
			Object.defineProperty(secondTask, "taskId", { value: "second-task-id" })
			firstTask["_taskMode"] = "code" as Mode
			secondTask["_taskMode"] = "code" as Mode
			await provider.addClineToStack(firstTask)

			const profileSwitch = provider.activateProviderProfile({ name: "first-profile" })
			const modeSwitch = provider.handleModeSwitch("ask" as Mode)
			await provider.addClineToStack(secondTask)

			releaseProfileActivation()
			await profileSwitch
			await modeSwitch

			expect(firstTask["_taskMode"]).toBe("ask")
			expect(secondTask["_taskMode"]).toBe("code")
		})

		test("fan-out preparation leaves the focused task untouched", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ ask: "ask-id" })
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			await provider.addClineToStack(mockTask)
			provider["providerSettingsManager"].getModeConfigId = vi.fn().mockResolvedValue("ask-id")
			provider["providerSettingsManager"].listConfig = vi
				.fn()
				.mockResolvedValue([{ name: "ask-profile", id: "ask-id", apiProvider: providerIdentifiers.openrouter }])
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "ask-profile",
				id: "ask-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4.1-mini",
			})
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "ask-profile",
				id: "ask-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4.1-mini",
			})
			const emitSpy = vi.spyOn(provider, "emit")
			const postStateSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const setValueSpy = vi.spyOn(provider.contextProxy, "setValue")
			const setProviderSettingsSpy = vi.spyOn(provider.contextProxy, "setProviderSettings")

			await provider.handleModeSwitch("ask" as Mode, null)

			expect(mockTask.updateApiConfiguration).not.toHaveBeenCalled()
			expect(mockTask.setTaskApiConfigName).not.toHaveBeenCalled()
			expect(emitSpy).not.toHaveBeenCalledWith(
				RooCodeEventName.ProviderProfileChanged,
				expect.objectContaining({ name: "ask-profile" }),
			)
			expect(postStateSpy).not.toHaveBeenCalled()
			expect(setValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", "ask-profile")
			expect(setProviderSettingsSpy).not.toHaveBeenCalled()
			expect(emitSpy).toHaveBeenCalledWith(RooCodeEventName.ModeChanged, "ask")
			expect(provider["providerSettingsManager"].activateProfile).not.toHaveBeenCalled()
		})

		test("calls updateApiConfiguration when provider/model unchanged but settings differ (explicit profile switch)", async () => {
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
					modelTemperature: 0.3,
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// Mock activateProfile to return same provider/model but different non-model setting
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4",
				modelTemperature: 0.9,
				rateLimitSeconds: 7,
			})

			await provider.activateProviderProfile({ name: "test-config" })

			// Verify updateApiConfiguration was called due to forced rebuild on explicit switch
			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				}),
			)
			// Verify task.apiConfiguration was synchronized
			expect((mockTask as any).apiConfiguration.openRouterModelId).toBe("openai/gpt-4")
			expect((mockTask as any).apiConfiguration.modelTemperature).toBe(0.9)
			expect((mockTask as any).apiConfiguration.rateLimitSeconds).toBe(7)
		})

		test("calls updateApiConfiguration when provider changes and syncs task.apiConfiguration", async () => {
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// Mock activateProfile to return different provider
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "anthropic-config",
				id: "anthropic-id",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-3-5-sonnet-20241022",
			})

			await provider.activateProviderProfile({ name: "anthropic-config" })

			// Verify updateApiConfiguration was called
			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-3-5-sonnet-20241022",
				}),
			)
			// And task.apiConfiguration synced
			expect((mockTask as any).apiConfiguration.apiProvider).toBe("anthropic")
			expect((mockTask as any).apiConfiguration.apiModelId).toBe("claude-3-5-sonnet-20241022")
		})

		test("calls updateApiConfiguration when model changes and syncs task.apiConfiguration", async () => {
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// Mock activateProfile to return different model
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "anthropic/claude-3-5-sonnet-20241022",
			})

			await provider.activateProviderProfile({ name: "test-config" })

			// Verify updateApiConfiguration was called
			expect(mockTask.updateApiConfiguration).toHaveBeenCalledWith(
				expect.objectContaining({
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "anthropic/claude-3-5-sonnet-20241022",
				}),
			)
			// And task.apiConfiguration synced
			expect((mockTask as any).apiConfiguration.apiProvider).toBe("openrouter")
			expect((mockTask as any).apiConfiguration.openRouterModelId).toBe("anthropic/claude-3-5-sonnet-20241022")
		})
	})

	describe("profile switching sequence", () => {
		test("A -> B -> A updates task.apiConfiguration each time", async () => {
			const mockTask = new Task({
				...defaultTaskOptions,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				},
			})
			mockTask.api = {
				getModel: vi.fn().mockReturnValue({
					id: "openai/gpt-4",
					info: { contextWindow: 128000 },
				}),
			} as any

			await provider.addClineToStack(mockTask)

			// First switch: A -> B (openrouter -> anthropic)
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "anthropic-config",
				id: "anthropic-id",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-3-5-sonnet-20241022",
			})
			await provider.activateProviderProfile({ name: "anthropic-config" })

			expect(mockTask.updateApiConfiguration).toHaveBeenCalled()
			expect((mockTask as any).apiConfiguration.apiProvider).toBe("anthropic")
			expect((mockTask as any).apiConfiguration.apiModelId).toBe("claude-3-5-sonnet-20241022")

			// Second switch: B -> A (anthropic -> openrouter gpt-4)
			;(mockTask.updateApiConfiguration as any).mockClear()
			provider["providerSettingsManager"].getProfile = vi.fn().mockResolvedValue({
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4",
			})
			await provider.activateProviderProfile({ name: "test-config" })

			// updateApiConfiguration called again, and apiConfiguration must be updated
			expect(mockTask.updateApiConfiguration).toHaveBeenCalled()
			expect((mockTask as any).apiConfiguration.apiProvider).toBe("openrouter")
			expect((mockTask as any).apiConfiguration.openRouterModelId).toBe("openai/gpt-4")
		})
	})

	describe("getModelId helper", () => {
		test("correctly extracts model ID from different provider configurations", () => {
			expect(getModelId({ apiProvider: providerIdentifiers.openrouter, openRouterModelId: "openai/gpt-4" })).toBe(
				"openai/gpt-4",
			)
			expect(
				getModelId({ apiProvider: providerIdentifiers.anthropic, apiModelId: "claude-3-5-sonnet-20241022" }),
			).toBe("claude-3-5-sonnet-20241022")
			expect(getModelId({ apiProvider: providerIdentifiers.openai, openAiModelId: "gpt-4-turbo" })).toBe(
				"gpt-4-turbo",
			)
			expect(getModelId({ apiProvider: providerIdentifiers.bedrock, apiModelId: "anthropic.claude-v2" })).toBe(
				"anthropic.claude-v2",
			)
		})

		test("returns undefined when no model ID is present", () => {
			expect(getModelId({ apiProvider: providerIdentifiers.anthropic })).toBeUndefined()
			expect(getModelId({})).toBeUndefined()
		})
	})
})
