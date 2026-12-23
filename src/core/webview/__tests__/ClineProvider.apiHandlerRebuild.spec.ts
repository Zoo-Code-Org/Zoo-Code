import { replaceProviderSettings } from "../../../test-utils/providerSettings"
import { flushMacrotasks } from "../../../test-utils/timers"
import { ProviderSettingsManager } from "../../config/ProviderSettingsManager"
import { API } from "../../../extension/api"
import { makeClineProviderFactory } from "../../../test-utils/provider"
import { webviewMessageHandler } from "../webviewMessageHandler"
vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))
import { t } from "../../../i18n"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest core/webview/__tests__/ClineProvider.apiHandlerRebuild.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"

import { TelemetryService } from "@roo-code/telemetry"
import { getModelId, RooCodeEventName, type WebviewMessage } from "@roo-code/types"

import {
	ContextProxy,
	ProviderSettingsConflictError,
	ProviderSettingsUnavailableError,
} from "../../config/ContextProxy"
import { ProviderRevisionReadError } from "../../config/providerSettingsLock"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../../config/activeProviderSettings"
import type { Mode } from "../../../shared/modes"
import { Task, TaskOptions } from "../../task/Task"
import { ClineProvider } from "../ClineProvider"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

function confirmProfileDeletion() {
	const modalChoice = async <T extends string>(_message: string, _options: vscode.MessageOptions, choice: T) => choice
	// The handler uses the modal string-choice overload.
	vi.spyOn(vscode.window, "showInformationMessage").mockImplementation(
		modalChoice as typeof vscode.window.showInformationMessage,
	)
}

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
			saveConfig: vi.fn().mockResolvedValue("test-id"),
			listConfig: vi.fn().mockResolvedValue([
				{
					name: "test-config",
					id: "test-id",
					apiProvider: providerIdentifiers.openrouter,
					modelId: "openai/gpt-4",
				},
			]),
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

	test("activates a complete fallback after launch finds a missing saved name", async () => {
		const manager = new ProviderSettingsManager(mockContext)
		Object.defineProperty(provider, "providerSettingsManager", { value: manager })
		const first = { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "first-key" }
		await manager.saveConfig("default", first)
		await manager.saveConfig("work", { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "work-key" })
		await replaceProviderSettings(provider.contextProxy, first, "missing")
		const tracker = provider.workspaceTracker
		if (!tracker) throw new Error("Missing workspace tracker fixture")
		vi.mocked(tracker.initializeFilePaths).mockResolvedValue(undefined)
		const activate = vi.spyOn(provider, "activateProviderProfile")
		const partial = vi.spyOn(provider.contextProxy, "updateGlobalState")
		mockPostMessage.mockClear()
		const { webviewMessageHandler } = await import("../webviewMessageHandler")
		await webviewMessageHandler(provider, { type: "webviewDidLaunch" })
		await vi.waitFor(() => expect(activate).toHaveBeenCalledWith({ name: "default" }))
		await activate.mock.results[0].value
		await flushMacrotasks()
		expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("default")
		expect(provider.contextProxy.getSecret("openRouterApiKey")).toBe("first-key")
		expect(partial).not.toHaveBeenCalledWith("currentApiConfigName", expect.anything())
		expect(mockPostMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "listApiConfig" }))
	})

	test.each([false, true].flatMap((missing) => [false, true].map((withValues) => ({ missing, withValues }))))(
		"selects a task configuration profile: missing=$missing, values=$withValues",
		async ({ missing, withValues }) => {
			const manager = new ProviderSettingsManager(mockContext)
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			const original = { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "original-key" }
			const target = {
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://task-target.example/v1",
				openAiApiKey: "task-target-key",
			}
			await manager.saveConfig("source", original)
			if (!missing) await manager.saveConfig("target", target)
			await replaceProviderSettings(provider.contextProxy, original, "source")
			// Task execution is outside this configuration-boundary test.
			const add = vi.spyOn(provider, "addClineToStack").mockResolvedValue(undefined)
			const inline = withValues
				? { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "inline-key" }
				: {}
			const creation = provider.createTask(
				"hello",
				undefined,
				undefined,
				{ startTask: false },
				{
					currentApiConfigName: "target",
					mode: "code",
					timeFormat: "24h",
					...inline,
				},
			)
			if (missing) {
				await expect(creation).rejects.toThrow("Config with name 'target' not found")
				expect(add).not.toHaveBeenCalled()
				expect(provider.contextProxy.getProviderSettings()).toMatchObject(withValues ? inline : original)
				expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe(
					withValues ? "target" : "source",
				)
			} else {
				const task = await creation
				expect(task.apiConfiguration).toMatchObject(target)
				expect(provider.contextProxy.getProviderSettings()).toMatchObject(target)
				expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("target")
				expect(provider.contextProxy.getProviderSettings().openRouterApiKey).toBeUndefined()
				expect(add).toHaveBeenCalledWith(task)
			}
			expect(provider.contextProxy.getGlobalState("timeFormat")).toBe(missing ? undefined : "24h")
			expect((await manager.getProfile({ name: "source" })).openRouterApiKey).toBe("original-key")
		},
	)

	test("rejects a loaded-state rename into a hidden saved name", async () => {
		const manager = new ProviderSettingsManager(mockContext)
		Object.defineProperty(provider, "providerSettingsManager", { value: manager })
		const source = { id: "source-id", apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "source-key" }
		await manager.saveConfig("source", source)
		await mockContext.secrets.store(
			"roo_cline_config_api_config",
			JSON.stringify({
				currentApiConfigName: "source",
				apiConfigs: {
					source,
					work: {
						id: "hidden-id",
						apiProvider: providerIdentifiers.openai,
						openAiBaseUrl: 42,
						openAiApiKey: "recovery-key",
					},
				},
			}),
		)
		await manager.initialize()
		await replaceProviderSettings(provider.contextProxy, source, "source")
		expect(provider.contextProxy.isProviderSettingsAvailable).toBe(true)
		const before = await mockContext.secrets.get("roo_cline_config_api_config")
		vi.mocked(mockContext.secrets.store).mockClear()
		const { webviewMessageHandler } = await import("../webviewMessageHandler")
		await webviewMessageHandler(provider, {
			type: "renameApiConfiguration",
			values: { oldName: "source", newName: "work" },
			apiConfiguration: source,
		})
		expect(mockContext.secrets.store).not.toHaveBeenCalled()
		expect(await mockContext.secrets.get("roo_cline_config_api_config")).toBe(before)
		expect(await manager.hasConfig("source")).toBe(true)
	})

	test.each([false, true].flatMap((placeholder) => ["save", "rename"].map((entry) => ({ placeholder, entry }))))(
		"keeps non-current legacy data for $entry with placeholder $placeholder",
		async ({ placeholder, entry }) => {
			const manager = new ProviderSettingsManager(mockContext)
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			await manager.saveConfig("work", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "saved-key",
			})
			const data = {
				currentApiConfigName: "work",
				apiConfigs: {
					work: await manager.getProfile({ name: "work" }),
					...(placeholder ? { default: { id: "empty" } } : {}),
				},
			}
			await mockContext.secrets.store("roo_cline_config_api_config", JSON.stringify(data))
			await mockContext.secrets.delete("zoo_active_provider")
			await provider.contextProxy.initialize()
			const { webviewMessageHandler } = await import("../webviewMessageHandler")
			await webviewMessageHandler(provider, {
				type: entry === "save" ? "saveApiConfiguration" : "renameApiConfiguration",
				text: "work",
				values: { oldName: "work", newName: "renamed" },
				apiConfiguration: provider.contextProxy.getProviderSettings(),
			})
			const surviving = await manager.getProfile({ name: (await manager.hasConfig("work")) ? "work" : "renamed" })
			expect(surviving.apiProvider).toBe(providerIdentifiers.openrouter)
			expect(surviving.openRouterApiKey).toBe("saved-key")
		},
	)

	test("keeps legacy credentials through a rename without an active snapshot", async () => {
		const manager = new ProviderSettingsManager(mockContext)
		Object.defineProperty(provider, "providerSettingsManager", { value: manager })
		await manager.saveConfig("default", {
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "saved-key",
		})
		await mockContext.secrets.delete("zoo_active_provider")
		await provider.contextProxy.initialize()
		const { webviewMessageHandler } = await import("../webviewMessageHandler")
		await webviewMessageHandler(provider, {
			type: "renameApiConfiguration",
			values: { oldName: "default", newName: "work" },
		})
		const surviving = await manager.getProfile({ name: (await manager.hasConfig("default")) ? "default" : "work" })
		expect(surviving.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(surviving.openRouterApiKey).toBe("saved-key")
	})

	test.each(["new", "selection", "delete", "inactive"] as const)(
		"rejects %s recovery before supporting writes when metadata is damaged",
		async (entry) => {
			const manager = new ProviderSettingsManager(mockContext)
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			await manager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "saved-key",
			})
			await manager.saveConfig("keep", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "keep-key",
			})
			await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
			await provider.contextProxy.initialize()
			const raw = await mockContext.secrets.get("roo_cline_config_api_config")
			const storage = await import("../../config/providerSettingsLock")
			const read = vi
				.spyOn(storage, "readProviderRevision")
				.mockRejectedValue(new storage.ProviderRevisionReadError("invalid"))
			const save = vi.spyOn(manager, "saveConfig")
			const activate = vi.spyOn(manager, "activateProfile")
			const mode = vi.spyOn(manager, "setModeConfig")
			const remove = vi.spyOn(manager, "deleteConfig")
			try {
				if (entry === "new" || entry === "inactive") {
					await provider.upsertProviderProfile(
						entry === "new" ? "new-profile" : "default",
						{
							apiProvider: providerIdentifiers.openrouter,
							openRouterApiKey: "new-key",
						},
						entry !== "inactive",
					)
				} else if (entry === "delete") {
					confirmProfileDeletion()
					const { webviewMessageHandler } = await import("../webviewMessageHandler")
					await webviewMessageHandler(provider, { type: "deleteApiConfiguration", text: "default" })
				} else await expect(provider.selectProviderProfile({ name: "default" })).rejects.toThrow()

				expect(save).not.toHaveBeenCalled()
				expect(activate).not.toHaveBeenCalled()
				expect(mode).not.toHaveBeenCalled()
				expect(remove).not.toHaveBeenCalled()
				expect(await mockContext.secrets.get("roo_cline_config_api_config")).toBe(raw)
			} finally {
				read.mockRestore()
			}
		},
	)

	test.each(
		["invalid", "unreadable"].flatMap((kind) => ["save", "rename", "delete"].map((entry) => ({ kind, entry }))),
	)("preserves real saved profiles for $entry after $kind load", async ({ kind, entry }) => {
		const manager = new ProviderSettingsManager(mockContext)
		Object.defineProperty(provider, "providerSettingsManager", { value: manager })
		await manager.saveConfig("default", {
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "saved-key",
		})
		await manager.saveConfig("keep", { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "keep-key" })
		const raw = await mockContext.secrets.get("roo_cline_config_api_config")
		await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
		const get = vi.mocked(mockContext.secrets.get).getMockImplementation()
		if (!get) throw new Error("Missing storage fixture")
		if (kind === "unreadable")
			vi.mocked(mockContext.secrets.get).mockImplementation(async (key) => {
				if (key === "zoo_active_provider") throw new Error("locked")
				return get(key)
			})
		await provider.contextProxy.initialize()
		vi.mocked(mockContext.secrets.get).mockImplementation(get)
		const save = vi.spyOn(manager, "saveConfig")
		const remove = vi.spyOn(manager, "deleteConfig")
		vi.mocked(mockContext.secrets.store).mockClear()
		const { webviewMessageHandler } = await import("../webviewMessageHandler")
		confirmProfileDeletion()
		await webviewMessageHandler(provider, {
			type:
				entry === "save"
					? "saveApiConfiguration"
					: entry === "delete"
						? "deleteApiConfiguration"
						: "renameApiConfiguration",
			text: "default",
			values: { oldName: "default", newName: "work" },
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})
		expect(save).not.toHaveBeenCalled()
		expect(remove).not.toHaveBeenCalled()
		expect(mockContext.secrets.store).not.toHaveBeenCalled()
		expect(await mockContext.secrets.get("roo_cline_config_api_config")).toBe(raw)
		expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
	})

	test.each(["save", "rename", "delete"] as const)(
		"accepts a loaded profile %s through the real store",
		async (entry) => {
			const manager = new ProviderSettingsManager(mockContext)
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			await manager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "saved-key",
			})
			await manager.saveConfig("keep", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "keep-key",
			})
			await replaceProviderSettings(
				provider.contextProxy,
				{ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "saved-key" },
				"default",
			)
			const { webviewMessageHandler } = await import("../webviewMessageHandler")
			confirmProfileDeletion()
			await webviewMessageHandler(provider, {
				type:
					entry === "save"
						? "saveApiConfiguration"
						: entry === "delete"
							? "deleteApiConfiguration"
							: "renameApiConfiguration",
				text: "default",
				values: { oldName: "default", newName: "work" },
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "changed-key" },
			})
			expect(
				(
					await manager.getProfile({
						name: entry === "save" ? "default" : entry === "delete" ? "keep" : "work",
					})
				).openRouterApiKey,
			).toBe(entry === "delete" ? "keep-key" : "changed-key")
			if (entry !== "save") expect(await manager.hasConfig("default")).toBe(false)
		},
	)

	test.each(
		["invalid", "unreadable"].flatMap((kind) =>
			[false, true].flatMap((newName) => [false, true].map((activate) => ({ kind, newName, activate }))),
		),
	)(
		"guards saves after $kind load with new name $newName and activation $activate",
		async ({ kind, newName, activate }) => {
			const seed = JSON.stringify({
				currentApiConfigName: "default",
				apiConfigs: {
					default: {
						id: "saved",
						apiProvider: providerIdentifiers.openrouter,
						openRouterApiKey: "saved-key",
					},
				},
			})
			await mockContext.secrets.store("roo_cline_config_api_config", seed)
			await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
			const manager = new ProviderSettingsManager(mockContext)
			await manager.initialize()
			const raw = await mockContext.secrets.get("roo_cline_config_api_config")
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			const get = vi.mocked(mockContext.secrets.get).getMockImplementation()
			if (!get) throw new Error("Missing storage fixture")
			if (kind === "unreadable")
				vi.mocked(mockContext.secrets.get).mockImplementation(async (key) => {
					if (key === "zoo_active_provider") throw new Error("locked")
					return get(key)
				})
			await provider.contextProxy.initialize()
			vi.mocked(mockContext.secrets.get).mockImplementation(get)
			// A failed read needs a readable retry before the cross-window fence can accept replacement.
			if (kind === "unreadable" && newName) await provider.contextProxy.initialize()
			vi.mocked(mockContext.secrets.store).mockClear()
			const save = vi.spyOn(manager, "saveConfig")
			await provider.upsertProviderProfile(
				newName ? "new-profile" : "default",
				{ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "new-key" },
				activate,
			)
			if (newName) {
				expect(save).toHaveBeenCalledWith(
					"new-profile",
					expect.objectContaining({ openRouterApiKey: "new-key" }),
				)
				if (activate) expect(provider.contextProxy.getProviderSettings().openRouterApiKey).toBe("new-key")
				else {
					expect(provider.contextProxy.isProviderSettingsAvailable).toBe(false)
					expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
				}
			} else {
				expect(save).not.toHaveBeenCalled()
				expect(mockContext.secrets.store).not.toHaveBeenCalled()
				expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
			}
			if (newName) {
				expect((await manager.getProfile({ name: "default" })).openRouterApiKey).toBe("saved-key")
				expect((await manager.getProfile({ name: "new-profile" })).openRouterApiKey).toBe("new-key")
			} else expect(await mockContext.secrets.get("roo_cline_config_api_config")).toBe(raw)
		},
	)

	test.each([false, true])(
		"handles the Welcome save into an id-only default while unavailable: provider=%s",
		async (bound) => {
			const manager = new ProviderSettingsManager(mockContext)
			await manager.initialize()
			Object.defineProperty(provider, "providerSettingsManager", { value: manager })
			const before = await manager.getProfile({ name: "default" })
			expect(before.apiProvider).toBeUndefined()
			await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
			await provider.contextProxy.initialize()
			expect(provider.contextProxy.isProviderSettingsAvailable).toBe(false)
			const save = vi.spyOn(manager, "saveConfig")
			vi.mocked(vscode.window.showErrorMessage).mockClear()
			const profile = bound
				? { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "onboarding-key" }
				: {}
			const { webviewMessageHandler } = await import("../webviewMessageHandler")
			await webviewMessageHandler(provider, {
				type: "upsertApiConfiguration",
				text: "default",
				apiConfiguration: profile,
			})
			if (bound) {
				expect(await manager.getProfile({ name: "default" })).toMatchObject({ ...profile, id: before.id })
				expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("default")
				expect(provider.contextProxy.getProviderSettings()).toMatchObject(profile)
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalledWith("errors.create_api_config")
			} else {
				expect(save).not.toHaveBeenCalled()
				expect(await manager.getProfile({ name: "default" })).toEqual(before)
				expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
					new ProviderSettingsUnavailableError().message,
				)
			}
		},
	)

	test.each(["name", "id", "api"].flatMap((entry) => [false, true].map((complete) => ({ entry, complete }))))(
		"recovers through $entry only with a complete profile: $complete",
		async ({ entry, complete }) => {
			await provider.contextProxy.setValue("listApiConfigMeta", [{ name: "test-config", id: "test-id" }])
			await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
			await provider.contextProxy.initialize()
			const profile = {
				name: "test-config",
				id: "test-id",
				...(complete ? { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "recovered-key" } : {}),
			}
			vi.mocked(provider.providerSettingsManager.getProfile).mockResolvedValue(profile)
			vi.mocked(provider.providerSettingsManager.activateProfile).mockResolvedValue(profile)
			if (entry === "api") {
				const api = new API(mockOutputChannel, provider, makeClineProviderFactory())
				if (complete) await expect(api.setActiveProfile("test-config")).resolves.toBe("test-config")
				else await expect(api.setActiveProfile("test-config")).rejects.toThrow("could not be loaded")
			} else {
				await webviewMessageHandler(provider, {
					type: entry === "name" ? "loadApiConfiguration" : "loadApiConfigurationById",
					text: entry === "name" ? "test-config" : "test-id",
				})
			}
			if (complete) {
				expect(provider.contextProxy.getProviderSettings().openRouterApiKey).toBe("recovered-key")
				expect(await mockContext.secrets.get("zoo_active_provider")).not.toBe("raw-recovery")
			} else expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
		},
	)

	test.each([false, true])("requires explicit selection for unavailable-state recovery: %s", async (explicit) => {
		await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
		await provider.contextProxy.initialize()
		const manager = provider.providerSettingsManager
		vi.mocked(manager.activateProfile).mockClear()
		const selection = explicit
			? provider.selectProviderProfile({ name: "test-config" })
			: provider.activateProviderProfile({ name: "test-config" })
		if (explicit) {
			await expect(selection).resolves.toBeUndefined()
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("test-config")
		} else {
			await expect(selection).rejects.toThrow("could not be loaded")
			expect(manager.activateProfile).not.toHaveBeenCalled()
			expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
		}
	})

	test("does not activate a keyless profile during unavailable-state recovery", async () => {
		await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
		await provider.contextProxy.initialize()
		const manager = provider.providerSettingsManager
		vi.mocked(manager.getProfile).mockResolvedValue({ name: "test-config" })
		vi.mocked(manager.activateProfile).mockClear()
		await expect(provider.selectProviderProfile({ name: "test-config" })).rejects.toThrow("could not be loaded")
		expect(manager.activateProfile).not.toHaveBeenCalled()
		expect(await mockContext.secrets.get("zoo_active_provider")).toBe("raw-recovery")
	})

	test.each(["old", "new"])("checks raw saved names before new-name recovery: %s", async (name) => {
		const raw = JSON.stringify({
			currentApiConfigName: "old",
			apiConfigs: { old: { apiProvider: "unknown", apiKey: "recoverable" } },
		})
		await mockContext.secrets.store("roo_cline_config_api_config", raw)
		await mockContext.secrets.store("zoo_active_provider", "raw-recovery")
		await provider.contextProxy.initialize()
		vi.mocked(provider.providerSettingsManager.saveConfig).mockClear()
		const id = await provider.upsertProviderProfile(
			name,
			{ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "new-key" },
			true,
		)
		if (name === "new") {
			expect(id).toBe("test-id")
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("new")
		} else {
			expect(id).toBeUndefined()
			expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
		}
		expect(await mockContext.secrets.get("roo_cline_config_api_config")).toBe(raw)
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

	test.each([
		"saveApiConfiguration",
		"renameApiConfiguration",
		"loadApiConfiguration",
		"loadApiConfigurationById",
		"deleteApiConfiguration",
	] as const)("shows the reload instruction for stale %s requests", async (type) => {
		const conflict = new ProviderSettingsConflictError()
		vi.spyOn(provider.contextProxy, "withProviderSettingsMutation").mockRejectedValue(conflict)
		vi.mocked(provider.providerSettingsManager.listConfig).mockResolvedValue([
			{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.openrouter },
			{ name: "other", id: "other-id", apiProvider: providerIdentifiers.openai },
		])
		confirmProfileDeletion()
		const request: WebviewMessage = {
			type,
			text: "test-config",
			values: { oldName: "test-config", newName: "renamed" },
			apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
		}
		await webviewMessageHandler(provider, request)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(conflict.message)
	})

	test("keeps named profiles when the initial reset record store fails", async () => {
		const profiles = JSON.stringify({
			apiConfigs: { keep: { id: "keep", apiProvider: providerIdentifiers.openai, openAiApiKey: "keep-key" } },
		})
		await mockContext.secrets.store(LEGACY_PROVIDER_PROFILES_SECRET_KEY, profiles)
		const cleanup = vi.fn(async () => {
			await mockContext.secrets.delete(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
		})
		Object.assign(provider.providerSettingsManager, { resetAllConfigs: cleanup })
		const original = vi.mocked(mockContext.secrets.store).getMockImplementation()
		vi.mocked(mockContext.secrets.store).mockImplementation(async (key, value) => {
			if (key.startsWith(ACTIVE_PROVIDER_SECRET_KEY)) throw new Error("active store failed")
			await original?.(key, value)
		})
		vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)
		await expect(provider.resetState()).rejects.toThrow("active store failed")
		expect(cleanup).not.toHaveBeenCalled()
		expect(await mockContext.secrets.get(LEGACY_PROVIDER_PROFILES_SECRET_KEY)).toBe(profiles)
	})

	describe("updateProfileModel", () => {
		test.each([new ProviderSettingsConflictError(), new ProviderRevisionReadError("unreadable")])(
			"does not restore a model when the write was never admitted: %s",
			async (error) => {
				const mutation = vi
					.spyOn(provider.contextProxy, "withProviderSettingsMutation")
					.mockRejectedValue(error)
				await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
					openRouterModelId: "anthropic/claude",
				})
				expect(mutation).toHaveBeenCalledOnce()
				expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(error.message)
			},
		)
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

		test("restores the previous profile when activation fails after the new profile was saved", async () => {
			const manager = provider["providerSettingsManager"]
			vi.mocked(manager.setModeConfig).mockRejectedValueOnce(new Error("activation failed"))

			await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})

			const saved = vi.mocked(manager.saveConfig).mock.calls.map(([, config]) => config.openRouterModelId)
			expect(saved).toEqual(["anthropic/claude", "openai/gpt-4"])
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_api_config")
		})

		test("reports a partial state when the previous profile cannot be restored", async () => {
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

		test("waits for every activation write before restoring the previous profile", async () => {
			const manager = provider["providerSettingsManager"]
			const events: string[] = []
			let releaseContext!: () => void
			const contextWrite = new Promise<void>((resolve) => {
				releaseContext = resolve
			})
			vi.mocked(manager.setModeConfig).mockImplementationOnce(async () => {
				events.push("activation:failed")
				throw new Error("activation failed")
			})
			const originalStore = mockContext.secrets.store.bind(mockContext.secrets)
			vi.spyOn(mockContext.secrets, "store").mockImplementationOnce(async (key, value) => {
				await contextWrite
				await originalStore(key, value)
				events.push("context:written")
			})
			vi.mocked(manager.saveConfig).mockImplementation(async (_name, config) => {
				events.push(`save:${config.openRouterModelId}`)
				return "test-id"
			})

			const update = provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
				openRouterModelId: "anthropic/claude",
			})
			await vi.waitFor(() => expect(events).toContain("activation:failed"))
			expect(events).not.toContain("save:openai/gpt-4")

			releaseContext()
			await update

			expect(events).toEqual([
				"save:anthropic/claude",
				"activation:failed",
				"context:written",
				"save:openai/gpt-4",
			])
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
		test("serializes provider profile mutations without interleaving", async () => {
			const events: string[] = []
			let resolveFirst!: () => void

			provider["providerSettingsManager"].activateProfile = vi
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
				.mockImplementationOnce(async () => {
					events.push("second:start")
					return {
						name: "second-profile",
						id: "second-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4.1-mini",
					}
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

			provider["providerSettingsManager"].activateProfile = vi
				.fn()
				.mockRejectedValueOnce(firstError)
				.mockResolvedValueOnce({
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
			const logSpy = vi.spyOn(provider, "log")
			const setValueSpy = vi.spyOn(provider.contextProxy, "setValue")
			let resolveFirst!: () => void
			const firstActivation = new Promise<void>((resolve) => {
				resolveFirst = resolve
			})
			provider["providerSettingsManager"].activateProfile = vi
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
				.mockResolvedValueOnce({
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
				expect(provider["providerSettingsManager"].activateProfile).toHaveBeenCalledTimes(1)

				// Resolve the first activation's inner promise so its in-flight mock can return.
				// The aborted signal prevents it from writing any state.
				resolveFirst()
				await expect(second).resolves.toBeUndefined()
				expect(provider["providerSettingsManager"].activateProfile).toHaveBeenCalledTimes(2)
				// Aborted first activation wrote nothing; only second profile is set.
				expect(setValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", "first-profile")
				expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("second-profile")
				expect(logSpy).toHaveBeenCalledWith("Provider profile mutation timed out; aborting in-flight mutation")
			} finally {
				vi.useRealTimers()
			}
		})

		test("mode switch preserves its default task when queued behind a profile mutation", async () => {
			let releaseProfileActivation!: () => void
			const profileActivation = new Promise<void>((resolve) => {
				releaseProfileActivation = resolve
			})
			provider["providerSettingsManager"].activateProfile = vi.fn().mockImplementationOnce(async () => {
				await profileActivation
				return {
					name: "first-profile",
					id: "first-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
				}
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
			await replaceProviderSettings(
				provider.contextProxy,
				{ apiProvider: providerIdentifiers.openrouter },
				"focused-profile",
			)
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
			provider["providerSettingsManager"].activateProfile = vi.fn().mockResolvedValue({
				name: "ask-profile",
				id: "ask-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4.1-mini",
			})
			const emitSpy = vi.spyOn(provider, "emit")
			const postStateSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const setValueSpy = vi.spyOn(provider.contextProxy, "setValue")
			const secretWrites = vi.spyOn(provider.contextProxy["originalContext"].secrets, "store")
			const writesBefore = secretWrites.mock.calls.length

			await provider.handleModeSwitch("ask" as Mode, null)

			expect(mockTask.updateApiConfiguration).not.toHaveBeenCalled()
			expect(mockTask.setTaskApiConfigName).not.toHaveBeenCalled()
			expect(emitSpy).not.toHaveBeenCalledWith(
				RooCodeEventName.ProviderProfileChanged,
				expect.objectContaining({ name: "ask-profile" }),
			)
			expect(postStateSpy).not.toHaveBeenCalled()
			expect(setValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", "ask-profile")
			expect(secretWrites.mock.calls).toHaveLength(writesBefore)
			expect(emitSpy).toHaveBeenCalledWith(RooCodeEventName.ModeChanged, "ask")
			expect(provider["providerSettingsManager"].activateProfile).toHaveBeenCalledWith({ name: "ask-profile" })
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
			;(provider as any).providerSettingsManager.activateProfile = vi.fn().mockResolvedValue({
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
			;(provider as any).providerSettingsManager.activateProfile = vi.fn().mockResolvedValue({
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
			;(provider as any).providerSettingsManager.activateProfile = vi.fn().mockResolvedValue({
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
			;(provider as any).providerSettingsManager.activateProfile = vi.fn().mockResolvedValue({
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
			;(provider as any).providerSettingsManager.activateProfile = vi.fn().mockResolvedValue({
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
	test("keeps a queued profile addition when deleting the active profile", async () => {
		const manager = provider.providerSettingsManager
		const entries = [
			{ name: "a", id: "a-id", apiProvider: providerIdentifiers.openrouter },
			{ name: "c", id: "c-id", apiProvider: providerIdentifiers.openrouter },
		]
		await replaceProviderSettings(provider.contextProxy, { apiProvider: providerIdentifiers.openrouter }, "a")
		await provider.contextProxy.setValue("listApiConfigMeta", [...entries])
		let release = () => {}
		let entered = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const reached = new Promise<void>((resolve) => {
			entered = resolve
		})
		vi.mocked(manager.listConfig).mockImplementation(async () => [...entries])
		vi.mocked(manager.saveConfig).mockImplementationOnce(async () => {
			entered()
			await gate
			entries.push({ name: "b", id: "b-id", apiProvider: providerIdentifiers.openrouter })
			return "b-id"
		})
		const candidate = {
			name: "c",
			id: "c-id",
			apiProvider: providerIdentifiers.openrouter,
			openRouterApiKey: "c-key",
		}
		vi.mocked(manager.getProfile).mockResolvedValue(candidate)
		vi.mocked(manager.activateProfile).mockResolvedValue(candidate)
		const adding = provider.upsertProviderProfile("b", { apiProvider: providerIdentifiers.openrouter }, false)
		let deleting: Promise<void> | undefined
		try {
			await reached
			deleting = provider.deleteProviderProfile(entries[0])
			release()
			await Promise.all([adding, deleting])
			expect(provider.contextProxy.getGlobalState("listApiConfigMeta")?.map(({ name }) => name)).toEqual([
				"c",
				"b",
			])
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("c")
			expect(provider.contextProxy.getProviderSettings()).toMatchObject({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "c-key",
			})
		} finally {
			release()
			await Promise.allSettled([adding, deleting])
		}
	})

	test("reports an unavailable model save without a false rollback message", async () => {
		await mockContext.secrets.store(
			"roo_cline_config_api_config",
			JSON.stringify({
				currentApiConfigName: "test-config",
				apiConfigs: { "test-config": { id: "test-id", apiProvider: providerIdentifiers.openrouter } },
			}),
		)
		await mockContext.secrets.store("zoo_active_provider", "unreadable-record")
		await provider.contextProxy.initialize()
		vi.mocked(provider.providerSettingsManager.saveConfig).mockClear()
		vi.mocked(vscode.window.showErrorMessage).mockClear()
		await provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
			openRouterModelId: "new-model",
		})
		expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("could not be loaded"))
	})

	test.each([undefined, null])(
		"keeps mode changes usable when automatic activation has no loaded configuration: %s",
		async (task) => {
			await mockContext.secrets.store("zoo_active_provider", "invalid")
			await provider.contextProxy.initialize()
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "test-id" })
			const post = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.mocked(provider.providerSettingsManager.activateProfile).mockClear()
			await expect(provider.handleModeSwitch("architect", task)).resolves.toBeUndefined()
			expect(provider.contextProxy.getGlobalState("mode")).toBe("architect")
			expect(await mockContext.secrets.get("zoo_active_provider")).toBe("invalid")
			expect(provider.providerSettingsManager.activateProfile).not.toHaveBeenCalled()
			if (task === null) expect(post).not.toHaveBeenCalled()
			else expect(post).toHaveBeenCalled()
		},
	)

	test.each(["keys", "profiles"])(
		"finishes the reset caller after post-commit cleanup fails: %s",
		async (failure) => {
			// Select the string-choice overload used by the reset confirmation.
			const confirmation: {
				showInformationMessage(
					message: string,
					options: vscode.MessageOptions,
					...items: string[]
				): Thenable<string | undefined>
			} = vscode.window
			vi.spyOn(confirmation, "showInformationMessage").mockResolvedValue(t("common:answers.yes"))
			await replaceProviderSettings(
				provider.contextProxy,
				{ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "old-key" },
				"test-config",
			)
			const originalDelete = vi.mocked(mockContext.secrets.delete).getMockImplementation()
			vi.spyOn(mockContext.secrets, "delete").mockImplementation(async (key) => {
				if (failure === "keys" && key === "mimoApiKey") throw new Error("key cleanup failed")
				await originalDelete?.(key)
			})
			const manager = provider.providerSettingsManager
			manager.resetAllConfigs = vi.fn(async () => {
				if (failure === "profiles") throw new Error("profile cleanup failed")
			})
			manager.getModeConfigIds = vi.fn(async () => ({ architect: "test-id" }))
			vi.spyOn(provider.customModesManager, "resetCustomModes").mockResolvedValue(undefined)
			vi.spyOn(provider, "removeClineFromStack").mockResolvedValue(undefined)
			const post = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.resetState()
			expect(manager.resetAllConfigs).toHaveBeenCalledOnce()
			expect(post).toHaveBeenCalled()
			expect(provider.contextProxy.getProviderSettings().openRouterApiKey).toBeUndefined()
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
				expect.stringContaining("Some stored settings remain"),
			)
			vi.mocked(manager.activateProfile).mockClear()
			await provider.handleModeSwitch("architect", null)
			expect(manager.activateProfile).not.toHaveBeenCalled()
			expect(provider.contextProxy.getProviderSettings().openRouterApiKey).toBeUndefined()
		},
	)
	test("keeps reset empty when an automatic candidate read resumes after reset", async () => {
		await replaceProviderSettings(
			provider.contextProxy,
			{ apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "old-key" },
			"test-config",
		)
		let release = () => {}
		let entered = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const reached = new Promise<void>((resolve) => {
			entered = resolve
		})
		vi.mocked(provider.providerSettingsManager.getProfile).mockImplementationOnce(async () => {
			entered()
			await gate
			return {
				name: "test-config",
				id: "test-id",
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "old-key",
			}
		})
		vi.mocked(provider.providerSettingsManager.activateProfile).mockClear()
		const activating = provider.activateProviderProfile({ name: "test-config" }, { automatic: true })
		try {
			await reached
			await provider.contextProxy.resetAllState()
			release()
			await activating
			expect(provider.contextProxy.getProviderSettings().openRouterApiKey).toBeUndefined()
			expect(provider.providerSettingsManager.activateProfile).not.toHaveBeenCalled()
		} finally {
			release()
			await activating
		}
	})

	test("restores a configured mode from an explicitly selected empty profile", async () => {
		await replaceProviderSettings(provider.contextProxy, {}, "empty")
		const profile = { name: "configured", id: "configured-id", apiProvider: providerIdentifiers.openrouter }
		vi.mocked(provider.providerSettingsManager.getProfile).mockResolvedValue(profile)
		vi.mocked(provider.providerSettingsManager.activateProfile).mockResolvedValue(profile)
		await provider.activateProviderProfile({ name: "configured" }, { automatic: true })
		expect(provider.providerSettingsManager.activateProfile).toHaveBeenCalledWith({ name: "configured" })
		expect(provider.contextProxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.openrouter)
	})
})
