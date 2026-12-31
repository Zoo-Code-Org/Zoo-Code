import { createHash } from "node:crypto"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest run core/webview/__tests__/ClineProvider.sticky-profile.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"
import { TelemetryService } from "@roo-code/telemetry"
import { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"
import { Task } from "../../task/Task"
import { ContextProxy } from "../../config/ContextProxy"
import type { HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	Disposable: { from: (...subscriptions: vscode.Disposable[]) => makeCompositeDisposable(...subscriptions) },
	Uri: {
		joinPath: vi.fn(),
		file: vi.fn(),
	},
	CodeActionKind: {
		QuickFix: { value: "quickfix" },
		RefactorRewrite: { value: "refactor.rewrite" },
	},
	commands: {
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	window: {
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showQuickPick: vi.fn(),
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
		onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
		onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
	},
	env: {
		get machineId() {
			return "test-machine-id"
		},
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

// Create a counter for unique task IDs.
let taskIdCounter = 0

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function (options) {
		return {
			taskId: options.taskId || `test-task-id-${++taskIdCounter}`,
			saveClineMessages: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
			overwriteClineMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			abortTask: vi.fn(),
			handleWebviewAskResponse: vi.fn(),
			getTaskNumber: vi.fn().mockReturnValue(0),
			setTaskNumber: vi.fn(),
			setParentTask: vi.fn(),
			setRootTask: vi.fn(),
			emit: vi.fn(),
			parentTask: options.parentTask,
			updateApiConfiguration: vi.fn(),
			setTaskApiConfigName: vi.fn(),
			_taskApiConfigName: options.historyItem?.apiConfigName,
			taskApiConfigName: options.historyItem?.apiConfigName,
		}
	}),
}))

vi.mock("../../prompts/sections/custom-instructions")

vi.mock("../../../utils/safeWriteJson")

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({
			id: "claude-3-sonnet",
		}),
	}),
}))

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: vi.fn().mockImplementation(function () {
		return {
			initializeFilePaths: vi.fn(),
			dispose: vi.fn(),
		}
	}),
}))

vi.mock("../../diff/strategies/multi-search-replace", () => ({
	MultiSearchReplaceDiffStrategy: vi.fn().mockImplementation(function () {
		return {
			getName: () => "test-strategy",
			applyDiff: vi.fn(),
		}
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

vi.mock("../../../shared/modes", () => ({
	modes: [
		{
			slug: "code",
			name: "Code Mode",
			roleDefinition: "You are a code assistant",
			groups: ["read", "edit"],
		},
		{
			slug: "architect",
			name: "Architect Mode",
			roleDefinition: "You are an architect",
			groups: ["read", "edit"],
		},
	],
	getModeBySlug: vi.fn().mockReturnValue({
		slug: "code",
		name: "Code Mode",
		roleDefinition: "You are a code assistant",
		groups: ["read", "edit"],
	}),
	defaultModeSlug: "code",
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockResolvedValue("mocked system prompt"),
	codeMode: "code",
}))

vi.mock("../../../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}))

vi.mock("p-wait-for", () => ({
	default: vi.fn().mockImplementation(async () => Promise.resolve()),
}))

vi.mock("fs/promises", () => ({
	mkdir: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	readFile: vi.fn().mockResolvedValue(""),
	readdir: vi.fn().mockResolvedValue([]),
	unlink: vi.fn().mockResolvedValue(undefined),
	rmdir: vi.fn().mockResolvedValue(undefined),
	access: vi.fn().mockResolvedValue(undefined),
	rm: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../utils/storage", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/storage")>()
	return {
		...actual,
		getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => {
			return defaultPath
		}),
		getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
		getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	}
})

vi.mock("@roo-code/telemetry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@roo-code/telemetry")>()
	return {
		// Keep the real hashDistinctId: getStateToPostToWebview hashes the machine ID
		// before posting it to the webview (issue #830).
		...actual,
		TelemetryService: {
			hasInstance: vi.fn().mockReturnValue(true),
			createInstance: vi.fn(),
			get instance() {
				return {
					trackEvent: vi.fn(),
					trackError: vi.fn(),
					setProvider: vi.fn(),
					captureModeSwitch: vi.fn(),
				}
			},
		},
	}
})

describe("ClineProvider - Sticky Provider Profile", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any

	beforeEach(async () => {
		vi.clearAllMocks()
		taskIdCounter = 0

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const globalState: Record<string, string | undefined> = {
			mode: "code",
			currentApiConfigName: "default-profile",
		}

		const secrets: Record<string, string | undefined> = {}

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: { fsPath: "/test/path" } as vscode.Uri,
			globalState: {
				get: vi.fn().mockImplementation((key: string) => {
					return globalState[key]
				}),
				update: vi.fn().mockImplementation((key: string, value: string | undefined) => {
					globalState[key] = value
					return Promise.resolve()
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
					secrets[key] = value
					return Promise.resolve()
				}),
				delete: vi.fn().mockImplementation((key: string) => {
					delete secrets[key]
					return Promise.resolve()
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
				cspSource: "vscode-webview://test-csp-source",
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

		// Wait for the async TaskHistoryStore initialization to complete
		await new Promise((resolve) => setTimeout(resolve, 10))

		// Mock getMcpHub method
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	it("posts only the hashed identity for generated machine IDs", async () => {
		const ids = [
			"",
			"someValue.machineId",
			"01234567-89ab-cdef-0123-456789abcdef",
			"机器-id",
			...Array.from({ length: 32 }, (_, i) => "device-" + i.toString(16).repeat(i + 1)),
		]
		for (const raw of ids) {
			vi.spyOn(vscode.env, "machineId", "get").mockReturnValue(raw)
			const state = await provider.getStateToPostToWebview()
			const expected = createHash("sha256").update(`zoo-code-telemetry-distinct-id-v1:${raw}`).digest("hex")
			expect(state.machineId).toBe(expected)
			expect(state.machineId).not.toBe(raw)
		}
	})

	describe("activateProviderProfile", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		it("should save provider profile to task metadata when switching profiles", async () => {
			// Create a mock task
			const mockTask = {
				taskId: "test-task-id",
				_taskApiConfigName: "default-profile",
				setTaskApiConfigName: vi.fn(),
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Populate the store so persistStickyProviderProfileToCurrentTask finds the task
			await provider.taskHistoryStore.upsert({
				id: mockTask.taskId,
				ts: Date.now(),
				task: "Test task",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			})

			// Mock updateTaskHistory to track calls
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Mock providerSettingsManager.activateProfile
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
			})

			// Mock providerSettingsManager.listConfig
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-profile-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Switch provider profile
			await provider.activateProviderProfile({ name: "new-profile" })

			// Verify task history was updated with new provider profile
			expect(updateTaskHistorySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					id: mockTask.taskId,
					apiConfigName: "new-profile",
					apiConfigId: "new-profile-id",
				}),
			)

			// Verify task's setTaskApiConfigName was called
			expect(mockTask.setTaskApiConfigName).toHaveBeenCalledWith("new-profile", "new-profile-id")
		})

		it.each([
			{ expectedCurrentTaskId: "test-task-id", applies: true },
			{ expectedCurrentTaskId: "other-task-id", applies: false },
		])(
			"expectedCurrentTaskId $expectedCurrentTaskId rebuilds and sticky-writes the current task: $applies",
			async ({ expectedCurrentTaskId, applies }) => {
				const currentTask = {
					taskId: "test-task-id",
					setTaskApiConfigName: vi.fn<(name: string) => void>(),
					updateApiConfiguration: vi.fn<(settings: unknown) => void>(),
					emit: vi.fn(),
				}
				// Supplies only the members that profile activation touches on the current task.
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(currentTask as unknown as Task)
				await provider.taskHistoryStore.upsert({
					id: currentTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				})
				const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
				vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
					name: "new-profile",
					id: "new-profile-id",
					apiProvider: providerIdentifiers.anthropic,
				})

				await provider.activateProviderProfile({ name: "new-profile" }, { expectedCurrentTaskId })

				expect(currentTask.updateApiConfiguration).toHaveBeenCalledTimes(applies ? 1 : 0)
				expect(currentTask.setTaskApiConfigName).toHaveBeenCalledTimes(applies ? 1 : 0)
				const stickyWrite = expect.objectContaining({ id: currentTask.taskId, apiConfigName: "new-profile" })
				if (applies) {
					expect(updateTaskHistorySpy).toHaveBeenCalledWith(stickyWrite)
				} else {
					expect(updateTaskHistorySpy).not.toHaveBeenCalled()
				}
			},
		)

		it.each([true, false])(
			"writes the mode default only when persistModeConfig is %s",
			async (persistModeConfig) => {
				vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
					name: "new-profile",
					id: "new-profile-id",
					apiProvider: providerIdentifiers.anthropic,
				})
				const setModeConfigSpy = vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue()
				await provider.contextProxy.setValue("mode", "architect")

				await provider.activateProviderProfile(
					{ name: "new-profile" },
					{ persistModeConfig, expectedCurrentTaskId: "test-task-id" },
				)

				if (persistModeConfig) {
					expect(setModeConfigSpy).toHaveBeenCalledExactlyOnceWith("architect", "new-profile-id")
				} else {
					expect(setModeConfigSpy).not.toHaveBeenCalled()
				}
			},
		)

		it("should update task's taskApiConfigName property when switching profiles", async () => {
			// Create a mock task with initial profile
			const mockTask = {
				taskId: "test-task-id",
				_taskApiConfigName: "default-profile",
				setTaskApiConfigName: vi.fn().mockImplementation(function (this: any, name: string) {
					this._taskApiConfigName = name
				}),
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Mock getGlobalState to return task history
			vi.spyOn(provider as any, "getGlobalState").mockReturnValue([
				{
					id: mockTask.taskId,
					ts: Date.now(),
					task: "Test task",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Mock providerSettingsManager.activateProfile
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})

			// Mock providerSettingsManager.listConfig
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-profile-id", apiProvider: providerIdentifiers.openrouter },
			])

			// Switch provider profile
			await provider.activateProviderProfile({ name: "new-profile" })

			// Verify task's _taskApiConfigName property was updated
			expect(mockTask._taskApiConfigName).toBe("new-profile")
		})

		it("should update in-memory task profile even if task history item does not exist yet", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			const mockTask = {
				taskId: "test-task-id",
				_taskApiConfigName: "default-profile",
				setTaskApiConfigName: vi.fn().mockImplementation(function (this: any, name: string) {
					this._taskApiConfigName = name
				}),
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			await provider.addClineToStack(mockTask as any)

			// No history item exists yet
			vi.spyOn(provider as any, "getGlobalState").mockReturnValue([])

			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})

			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-profile-id", apiProvider: providerIdentifiers.openrouter },
			])

			await provider.activateProviderProfile({ name: "new-profile" })

			// In-memory should still update, even without a history item.
			expect(mockTask._taskApiConfigName).toBe("new-profile")
			// No history item => no updateTaskHistory call.
			expect(updateTaskHistorySpy).not.toHaveBeenCalled()
		})
	})

	it("starts a task with the selected profile ID and settings from the same read", async () => {
		await provider.contextProxy.setValue("currentApiConfigName", "work")
		await provider.contextProxy.setValue("listApiConfigMeta", [
			{ name: "work", id: "work-id", apiProvider: providerIdentifiers.anthropic },
		])
		const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "saved-key" }
		const resolveProfile = vi.spyOn(provider.providerSettingsManager, "getTaskProfile").mockResolvedValue({
			profileId: "work-id",
			profileName: "renamed-work",
			settings,
		})

		await provider.createTask("Test", undefined, undefined, { startTask: false })

		expect(resolveProfile).toHaveBeenCalledWith("work", "work-id")
		expect(vi.mocked(Task).mock.calls.at(-1)?.[0].handoffExecutionContext).toMatchObject({
			apiConfigId: "work-id",
			apiConfigName: "renamed-work",
			apiConfiguration: settings,
		})
	})

	it("leaves the current task and chat intact when API provider validation fails", async () => {
		const evict = vi.spyOn(provider, "evictCurrentTask")
		const post = vi.spyOn(provider, "postMessageToWebview")
		await expect(
			provider.createTask("Test", undefined, undefined, { showChat: true }, { openAiApiKey: "inline-key" }),
		).rejects.toThrow("Task provider is unavailable")

		expect(evict).not.toHaveBeenCalled()
		expect(post).not.toHaveBeenCalled()
	})

	it("saves the profile without rebinding an inline task", async () => {
		const inlineSettings = { apiProvider: providerIdentifiers.openai, openAiApiKey: "inline-key" }
		const task = await provider.createTask("Test", undefined, undefined, { startTask: false }, inlineSettings)
		task.usesInlineProvider = true
		task.apiConfiguration = inlineSettings
		const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "saved-key" }

		await webviewMessageHandler(provider, {
			type: "upsertApiConfiguration",
			text: "saved-profile",
			apiConfiguration: settings,
		})

		expect(await provider.providerSettingsManager.getProfile({ name: "saved-profile" })).toMatchObject(settings)
		expect(task.apiConfiguration).toEqual(inlineSettings)
		expect(task.usesInlineProvider).toBe(true)
		expect(task.updateApiConfiguration).not.toHaveBeenCalled()
		expect(task.setTaskApiConfigName).not.toHaveBeenCalled()
	})

	it("switches an inline task only when the user explicitly selects a saved profile", async () => {
		const inlineSettings = { apiProvider: providerIdentifiers.openai, openAiApiKey: "inline-key" }
		const task = await provider.createTask("Test", undefined, undefined, { startTask: false }, inlineSettings)
		task.usesInlineProvider = true
		task.apiConfiguration = inlineSettings
		const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "saved-key" }
		await provider.providerSettingsManager.saveConfig("saved-profile", settings)

		await provider.activateProviderProfile({ name: "saved-profile" }, { persistModeConfig: false })
		expect(task.updateApiConfiguration).not.toHaveBeenCalled()
		expect(task.setTaskApiConfigName).not.toHaveBeenCalled()

		await webviewMessageHandler(provider, { type: "loadApiConfiguration", text: "saved-profile" })
		expect(task.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith(settings)
		expect(task.setTaskApiConfigName).toHaveBeenCalledOnce()
	})

	it.each([undefined, "work"])("restores task tuning for a saved profile (%s)", async (name) => {
		await provider.contextProxy.setValue("currentApiConfigName", "work")
		await provider.contextProxy.setValue("listApiConfigMeta", [
			{ name: "work", id: "work-id", apiProvider: providerIdentifiers.anthropic },
		])
		const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "saved-key" }
		const resolveProfile = vi.spyOn(provider.providerSettingsManager, "getTaskProfile").mockResolvedValue({
			profileId: "work-id",
			profileName: "work",
			settings,
		})
		const saveProfile = vi.spyOn(provider.providerSettingsManager, "saveConfig")

		await provider.createTask(
			"Test",
			undefined,
			undefined,
			{ startTask: false },
			{ rateLimitSeconds: 0, currentApiConfigName: name },
		)

		if (name) expect(resolveProfile).toHaveBeenCalledExactlyOnceWith(name)
		else expect(resolveProfile).toHaveBeenCalledExactlyOnceWith("work", "work-id")
		expect(vi.mocked(Task).mock.calls.at(-1)?.[0].handoffExecutionContext).toMatchObject({
			apiConfigId: "work-id",
			providerTuning: { rateLimitSeconds: 0 },
			apiConfiguration: { ...settings, rateLimitSeconds: 0 },
		})
		expect(saveProfile).not.toHaveBeenCalled()
		await provider.createTaskWithHistoryItem(
			{
				id: "reopen-tuned-task",
				number: 1,
				ts: 1,
				task: "Test task",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				apiConfigId: "work-id",
				providerTuning: { rateLimitSeconds: 0 },
			},
			{ startTask: false },
		)
		expect(vi.mocked(Task).mock.calls.at(-1)?.[0].apiConfiguration).toEqual({ ...settings, rateLimitSeconds: 0 })
	})

	it("keeps task tuning separate when posting and saving a saved profile", async () => {
		const saved = { apiProvider: providerIdentifiers.anthropic, apiModelId: "saved-model", apiKey: "old-key" }
		const id = await provider.providerSettingsManager.saveConfig("work", saved)
		await provider.contextProxy.setProviderSettings(saved)
		await provider.contextProxy.setValue("currentApiConfigName", "work")
		const task = await provider.createTask("Test", undefined, undefined, { startTask: false })
		Object.defineProperty(task, "taskApiConfigId", { value: id })
		task.providerTuning = { apiModelId: "task-model" }
		task.apiConfiguration = { ...saved, ...task.providerTuning }

		const state = await provider.getStateToPostToWebview()
		expect(state.apiConfiguration.apiModelId).toBe("task-model")
		expect(state.settingsProviderProfile).toMatchObject({ name: "work", settings: saved })
		await webviewMessageHandler(provider, {
			type: "upsertApiConfiguration",
			text: "work",
			apiConfiguration: { ...state.settingsProviderProfile?.settings, apiKey: "new-key" },
		})

		expect(await provider.providerSettingsManager.getProfile({ name: "work" })).toMatchObject({
			...saved,
			apiKey: "new-key",
		})
		expect(task.apiConfiguration.apiModelId).toBe("task-model")
		expect(task.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith({
			...saved,
			apiModelId: "task-model",
			apiKey: "new-key",
		})
	})

	it.each([false, true])("opens a task with a missing provider only after profile selection (%s)", async (select) => {
		const historyItem: HistoryItem = {
			id: "task-needs-provider",
			number: 1,
			ts: 1,
			task: "Test task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
			...(select
				? { apiConfigId: "missing-profile", providerTuning: { apiModelId: "old-model", rateLimitSeconds: 0 } }
				: { usesInlineProvider: true }),
		}
		await provider.taskHistoryStore.upsert(historyItem)
		vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
			historyItem,
			taskDirPath: "",
			apiConversationHistoryFilePath: "",
			uiMessagesFilePath: "",
			apiConversationHistory: [],
		})
		const settings = { apiProvider: providerIdentifiers.anthropic, apiKey: "replacement-key" }
		const id = await provider.providerSettingsManager.saveConfig("replacement", settings)
		const choice = { label: "replacement", id }
		const pick = vi.mocked<(items: (typeof choice)[]) => Thenable<typeof choice | undefined>>(
			vscode.window.showQuickPick,
		)
		pick.mockResolvedValueOnce(select ? choice : undefined)
		const evict = vi.spyOn(provider, "evictCurrentTask")
		await provider.showTaskWithId(historyItem.id)

		expect(vscode.window.showQuickPick).toHaveBeenCalledWith([choice], expect.any(Object))
		if (select) {
			expect(evict).toHaveBeenCalledOnce()
			expect(vi.mocked(Task).mock.calls.at(-1)?.[0]).toMatchObject({
				apiConfiguration: { ...settings, rateLimitSeconds: 0 },
				historyItem: { apiConfigId: id, apiConfigName: "replacement" },
			})
			expect(provider.taskHistoryStore.get(historyItem.id)?.apiConfigId).toBe(id)
			expect(provider.taskHistoryStore.get(historyItem.id)?.usesInlineProvider).toBeUndefined()
			expect(provider.taskHistoryStore.get(historyItem.id)?.providerTuning).toEqual({ rateLimitSeconds: 0 })
		} else {
			expect(evict).not.toHaveBeenCalled()
			expect(provider.taskHistoryStore.get(historyItem.id)?.usesInlineProvider).toBe(true)
		}
	})

	describe("createTaskWithHistoryItem", () => {
		it("should restore provider profile from history item when reopening task", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with saved provider profile
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "code",
				apiConfigName: "saved-profile", // Saved provider profile
			}

			// Mock activateProviderProfile to track calls
			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)

			const getTaskProfile = vi.spyOn(provider.providerSettingsManager, "getTaskProfile").mockResolvedValue({
				profileId: "saved-profile-id",
				profileName: "saved-profile",
				settings: { apiProvider: providerIdentifiers.anthropic, apiKey: "saved-key" },
			})

			await provider.createTaskWithHistoryItem(historyItem)

			expect(getTaskProfile).toHaveBeenCalledWith("saved-profile", undefined)
			expect(activateProviderProfileSpy).not.toHaveBeenCalled()
			expect(vi.mocked(Task).mock.calls.at(-1)?.[0]).toMatchObject({
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "saved-key" },
				historyItem: { apiConfigId: "saved-profile-id" },
			})
		})

		it("rehydrates the current task using its live settings after its saved profile disappears", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const historyItem: HistoryItem = {
				id: "rehydration",
				number: 1,
				ts: 1,
				task: "test",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				apiConfigName: "saved-profile",
				apiConfigId: "saved-profile-id",
			}
			const settings = { apiProvider: providerIdentifiers.openai, openAiApiKey: "task-key" }
			const read = vi.spyOn(provider.providerSettingsManager, "getTaskProfile").mockResolvedValueOnce({
				profileId: "saved-profile-id",
				profileName: "saved-profile",
				settings,
			})
			const current = await provider.createTaskWithHistoryItem(historyItem, { startTask: false })
			current.apiConfiguration = settings
			read.mockRejectedValue(new Error("Profile disappeared"))
			await provider.createTaskWithHistoryItem({ ...historyItem, id: current.taskId }, { startTask: false })
			expect(read).toHaveBeenCalledOnce()
			expect(vi.mocked(Task).mock.calls.at(-1)?.[0].apiConfiguration).toEqual(settings)
		})

		it("refuses a legacy default with a key but no provider", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			await mockContext.secrets.store(
				"roo_cline_config_api_config",
				JSON.stringify({
					currentApiConfigName: "default",
					apiConfigs: { default: { id: "default", apiKey: "unbound" } },
				}),
			)

			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "ask",
				apiConfigName: "default",
			}

			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)

			await expect(provider.createTaskWithHistoryItem(historyItem)).rejects.toThrow("saved task provider")
			expect(activateProviderProfileSpy).not.toHaveBeenCalled()
		})

		it("restores the mode-based profile without persisting it as a mode default or touching another task", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ code: "mode-config-id" })
			await provider.resolveWebviewView(mockWebviewView)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				mode: "code",
			}
			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("mode-config-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "mode-profile", id: "mode-config-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "mode-profile",
				id: "mode-config-id",
				apiProvider: providerIdentifiers.anthropic,
			})

			await provider.createTaskWithHistoryItem(historyItem)

			expect(activateProviderProfileSpy).toHaveBeenCalledWith(
				{ name: "mode-profile" },
				{ persistModeConfig: false, expectedCurrentTaskId: historyItem.id },
			)
		})

		it("should use current profile if history item has no saved apiConfigName", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item without saved provider profile
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				// No apiConfigName field
			}

			// Mock activateProviderProfile to track calls
			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify activateProviderProfile was NOT called for apiConfigName restoration
			// (it might be called for mode-based config, but not for direct apiConfigName)
			const callsForApiConfigName = activateProviderProfileSpy.mock.calls.filter(
				(call) => call[0] && "name" in call[0] && call[0].name === historyItem.apiConfigName,
			)
			expect(callsForApiConfigName.length).toBe(0)
		})

		it("should override mode-based config with task's apiConfigName", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with both mode and apiConfigName
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				mode: "architect", // Mode has a different preferred profile
				apiConfigName: "task-specific-profile", // Task's actual profile
			}

			const activate = vi.spyOn(provider, "activateProviderProfile")
			vi.spyOn(provider.providerSettingsManager, "getTaskProfile").mockResolvedValue({
				profileId: "task-profile-id",
				profileName: "task-specific-profile",
				settings: { apiProvider: providerIdentifiers.openai },
			})
			await provider.createTaskWithHistoryItem(historyItem)
			expect(activate).not.toHaveBeenCalled()
			expect(vi.mocked(Task).mock.calls.at(-1)?.[0].apiConfiguration.apiProvider).toBe(providerIdentifiers.openai)
		})

		it.each([
			{ selection: { apiConfigName: "deleted-profile" }, message: "saved task provider" },
			{ selection: { usesInlineProvider: true }, message: "original inline provider settings" },
		])("refuses an unavailable provider before evicting the current task", async ({ selection, message }) => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with a provider profile that no longer exists
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				...selection,
			}

			const evict = vi.spyOn(provider, "evictCurrentTask")
			await expect(provider.createTaskWithHistoryItem(historyItem)).rejects.toThrow(message)
			expect(evict).not.toHaveBeenCalled()
		})
	})

	describe("Task metadata persistence", () => {
		it("should include apiConfigName in task metadata when saving", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task with provider profile
			const mockTask = {
				taskId: "test-task-id",
				_taskApiConfigName: "test-profile",
				setTaskApiConfigName: vi.fn(),
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Populate the store so persistStickyProviderProfileToCurrentTask finds the task
			await provider.taskHistoryStore.upsert({
				id: mockTask.taskId,
				ts: Date.now(),
				task: "Test task",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			})

			// Mock updateTaskHistory to capture the updated history item
			let updatedHistoryItem: any
			vi.spyOn(provider, "updateTaskHistory").mockImplementation((item) => {
				updatedHistoryItem = item
				return Promise.resolve([item])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Mock providerSettingsManager.activateProfile
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
			})

			// Mock providerSettingsManager.listConfig
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-profile-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Trigger a profile switch
			await provider.activateProviderProfile({ name: "new-profile" })

			// Verify apiConfigName was included in the updated history item
			expect(updatedHistoryItem).toBeDefined()
			expect(updatedHistoryItem.apiConfigName).toBe("new-profile")
		})
	})

	describe("Multiple workspaces isolation", () => {
		it("should preserve task profile when switching profiles in another workspace", async () => {
			// This test verifies that each task retains its designated provider profile
			// so that switching profiles in one workspace doesn't alter other tasks

			await provider.resolveWebviewView(mockWebviewView)

			// Create task 1 with profile A
			const task1 = {
				taskId: "task-1",
				_taskApiConfigName: "profile-a",
				setTaskApiConfigName: vi.fn().mockImplementation(function (this: any, name: string) {
					this._taskApiConfigName = name
				}),
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task 1 to stack
			await provider.addClineToStack(task1 as any)

			// Mock getGlobalState to return task history for both tasks
			const taskHistory = [
				{
					id: "task-1",
					ts: Date.now(),
					task: "Task 1",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					apiConfigName: "profile-a",
				},
				{
					id: "task-2",
					ts: Date.now(),
					task: "Task 2",
					number: 2,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					apiConfigName: "profile-b",
				},
			]

			// Populate the store
			for (const item of taskHistory) {
				await provider.taskHistoryStore.upsert(item as any)
			}

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation((item) => {
				const index = taskHistory.findIndex((h) => h.id === item.id)
				if (index >= 0) {
					taskHistory[index] = { ...taskHistory[index], ...item }
				}
				return Promise.resolve(taskHistory)
			})

			// Mock providerSettingsManager.activateProfile
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "profile-c",
				id: "profile-c-id",
				apiProvider: providerIdentifiers.anthropic,
			})

			// Mock providerSettingsManager.listConfig
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "profile-a", id: "profile-a-id", apiProvider: providerIdentifiers.anthropic },
				{ name: "profile-b", id: "profile-b-id", apiProvider: providerIdentifiers.openai },
				{ name: "profile-c", id: "profile-c-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Switch task 1's profile to profile C
			await provider.activateProviderProfile({ name: "profile-c" })

			// Verify task 1's profile was updated
			expect(task1._taskApiConfigName).toBe("profile-c")
			expect(taskHistory[0].apiConfigName).toBe("profile-c")

			// Verify task 2's profile remains unchanged
			expect(taskHistory[1].apiConfigName).toBe("profile-b")
		})
	})

	describe("Error handling", () => {
		it("should handle errors gracefully when saving profile fails", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task
			const mockTask = {
				taskId: "test-task-id",
				_taskApiConfigName: "default-profile",
				setTaskApiConfigName: vi.fn(),
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Populate the store
			await provider.taskHistoryStore.upsert({
				id: mockTask.taskId,
				ts: Date.now(),
				task: "Test task",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			})

			// Mock updateTaskHistory to throw error
			vi.spyOn(provider, "updateTaskHistory").mockRejectedValue(new Error("Save failed"))

			// Mock providerSettingsManager.activateProfile
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
			})

			// Mock providerSettingsManager.listConfig
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-profile-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Mock log to verify error is logged
			const logSpy = vi.spyOn(provider, "log")

			// Switch provider profile - should not throw
			await expect(provider.activateProviderProfile({ name: "new-profile" })).resolves.not.toThrow()

			// Verify error was logged
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to persist provider profile switch"))
		})

		it("should handle null/undefined apiConfigName gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with null apiConfigName
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				apiConfigName: null as any, // Invalid apiConfigName
			}

			// Mock activateProviderProfile to track calls
			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)

			// Initialize task with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify activateProviderProfile was not called with null
			expect(activateProviderProfileSpy).not.toHaveBeenCalledWith({ name: null })
		})
	})

	describe("Profile restoration with catalog read failure", () => {
		it("stops task restoration when task profile loading fails", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with saved provider profile
			const historyItem: HistoryItem = {
				id: "test-task-id",
				number: 1,
				ts: Date.now(),
				task: "Test task",
				tokensIn: 100,
				tokensOut: 200,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0.001,
				apiConfigName: "failing-profile",
			}

			vi.spyOn(provider.providerSettingsManager, "getTaskProfile").mockRejectedValue(new Error("Read failed"))
			const evict = vi.spyOn(provider, "evictCurrentTask")
			await expect(provider.createTaskWithHistoryItem(historyItem)).rejects.toThrow("Read failed")
			expect(evict).not.toHaveBeenCalled()
		})
	})
})
