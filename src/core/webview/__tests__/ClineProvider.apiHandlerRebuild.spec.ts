import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest core/webview/__tests__/ClineProvider.apiHandlerRebuild.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"

import { TelemetryService } from "@roo-code/telemetry"
import { getModelId, type HistoryItem, type ProviderSettingsWithId, RooCodeEventName } from "@roo-code/types"

import { ContextProxy } from "../../config/ContextProxy"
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
			await expect(
				provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
					openRouterModelId: "anthropic/claude",
					reasoningEffort: null,
				}),
			).resolves.toBe(true)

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
			await expect(
				provider.updateProfileModel("test-config", providerIdentifiers.anthropic, {
					apiModelId: "claude-sonnet-4-5",
				}),
			).resolves.toBe(false)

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

		describe("with the task the change is for", () => {
			const update = (expectedCurrentTaskId: string | null, beforeApply = () => {}) =>
				provider.updateProfileModel(
					"test-config",
					providerIdentifiers.openrouter,
					{ openRouterModelId: "anthropic/claude" },
					{ expectedCurrentTaskId, beforeApply },
				)
			const openTask = async () => {
				const task = new Task({ ...defaultTaskOptions })
				await provider.addClineToStack(task)
				vi.mocked(task.updateApiConfiguration).mockClear()
				return task
			}

			test("changes the model of that task", async () => {
				const task = await openTask()
				await expect(update(task.taskId)).resolves.toBe(true)
				expect(task.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ openRouterModelId: "anthropic/claude" }),
				)
			})

			test("checks again when its turn comes, and saves nothing and shows no notice when refused", async () => {
				const task = await openTask()
				let release!: () => void
				const earlier = provider["enqueueProviderProfileMutation"](
					() => new Promise<void>((resolve) => (release = resolve)),
				)
				let sessionOn = true
				const change = update(task.taskId, () => {
					if (!sessionOn) throw new Error("the session ended")
				})
				const refused = expect(change).rejects.toThrow("the session ended")
				await vi.waitFor(() => expect(release).toBeDefined())
				sessionOn = false
				release()
				await earlier
				await refused

				expect(provider["providerSettingsManager"].saveConfig).not.toHaveBeenCalled()
				expect(task.updateApiConfiguration).not.toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})

			test("undoes the change when a task opens while the profile is being saved", async () => {
				let task!: Task
				const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
				saveConfig.mockImplementationOnce(async () => {
					task = await openTask()
					return "test-id"
				})
				const setProviderSettings = vi.spyOn(provider.contextProxy, "setProviderSettings")
				const setModeConfig = vi.spyOn(provider, "setModeConfig")

				await expect(update(null)).rejects.toThrow("Another task was opened")

				expect(task.updateApiConfiguration).not.toHaveBeenCalled()
				expect(setProviderSettings).not.toHaveBeenCalled()
				expect(setModeConfig).not.toHaveBeenCalled()
				expect(saveConfig).toHaveBeenCalledTimes(2)
				expect(saveConfig.mock.calls[1][1]).toMatchObject({ openRouterModelId: "openai/gpt-4" })
				// Only over its own save, so one from another window in the meantime stays.
				expect(saveConfig.mock.calls[1][2]).toEqual({ over: saveConfig.mock.calls[0][1] })
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})

			test("leaves the profile that the user picks in another panel while the change is being saved", async () => {
				await provider.contextProxy.setValue("currentApiConfigName", "test-config")
				const assertSameProfile = () => {
					const inUse = provider.contextProxy.getValue("currentApiConfigName")
					if (inUse !== "test-config") throw new Error("Another profile is in use now")
				}
				const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
				saveConfig.mockImplementationOnce(async () => {
					await provider.contextProxy.setValue("currentApiConfigName", "picked")
					return "test-id"
				})
				const setProviderSettings = vi.spyOn(provider.contextProxy, "setProviderSettings")

				await expect(update(null, assertSameProfile)).rejects.toThrow("Another profile is in use now")

				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("picked")
				expect(setProviderSettings).not.toHaveBeenCalled()
				expect(saveConfig).toHaveBeenCalledTimes(2)
				expect(saveConfig.mock.calls[1][1]).toMatchObject({ openRouterModelId: "openai/gpt-4" })
				expect(saveConfig.mock.calls[1][2]).toEqual({ over: saveConfig.mock.calls[0][1] })
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})

			test("gives no notice when the saved profile is undone but the profile list cannot be read", async () => {
				const manager = provider["providerSettingsManager"]
				vi.mocked(manager.saveConfig).mockImplementationOnce(async () => {
					await openTask()
					vi.mocked(manager.listConfig).mockResolvedValueOnce([]).mockRejectedValue(new Error("unreadable"))
					return "test-id"
				})

				await expect(update(null)).rejects.toThrow("Another task was opened")

				expect(vi.mocked(manager.saveConfig).mock.lastCall?.[1]).toMatchObject({
					openRouterModelId: "openai/gpt-4",
				})
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})

			test("tells the user when that change cannot be undone", async () => {
				vi.mocked(provider["providerSettingsManager"].saveConfig)
					.mockImplementationOnce(async () => {
						await openTask()
						return "test-id"
					})
					.mockRejectedValueOnce(new Error("disk full"))

				await expect(update(null)).rejects.toThrow("Another task was opened")

				expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
					"errors.update_profile_model_partial",
				)
			})

			test("keeps an edit that the settings panel saves while the change is running", async () => {
				const manager = provider["providerSettingsManager"]
				let saved: ProviderSettingsWithId & { name: string } = {
					name: "test-config",
					id: "test-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "openai/gpt-4",
					rateLimitSeconds: 5,
				}
				let edit: Promise<unknown> | undefined
				manager.getProfile = vi.fn(async () => {
					const read = saved
					edit ??= provider.upsertProviderProfile("test-config", {
						apiProvider: providerIdentifiers.openrouter,
						openRouterModelId: "openai/gpt-4",
						rateLimitSeconds: 60,
					})
					await new Promise((resolve) => setTimeout(resolve, 20))
					return read
				})
				vi.mocked(manager.saveConfig).mockImplementation(async (name, settings) => {
					saved = { ...settings, name }
					return "test-id"
				})
				const setProviderSettings = vi.spyOn(provider.contextProxy, "setProviderSettings")

				await expect(update(null)).resolves.toBe(true)
				await edit

				expect(saved).toMatchObject({ rateLimitSeconds: 60 })
				const applied = setProviderSettings.mock.calls.map(([settings]) => [
					settings.openRouterModelId,
					settings.rateLimitSeconds,
				])
				expect(applied).toEqual([
					["anthropic/claude", 5],
					["openai/gpt-4", 60],
				])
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

			await expect(
				provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
					openRouterModelId: "anthropic/claude",
				}),
			).resolves.toBe(false)

			const saved = vi.mocked(manager.saveConfig).mock.calls.map(([, config]) => config.openRouterModelId)
			expect(saved).toEqual(["anthropic/claude", "openai/gpt-4"])
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_api_config")
		})

		test("reports a partial state when the previous profile cannot be restored", async () => {
			const manager = provider["providerSettingsManager"]
			vi.mocked(manager.setModeConfig).mockRejectedValue(new Error("activation failed"))

			await expect(
				provider.updateProfileModel("test-config", providerIdentifiers.openrouter, {
					openRouterModelId: "anthropic/claude",
				}),
			).resolves.toBe(false)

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
			vi.spyOn(provider.contextProxy, "setProviderSettings").mockImplementationOnce(async () => {
				await contextWrite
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

	test("a model change that was reported as failed while it waited does not happen later", async () => {
		vi.useFakeTimers()
		try {
			const saveConfig = vi.mocked(provider["providerSettingsManager"].saveConfig)
			saveConfig.mockClear()
			let finishSlowChange!: () => void
			const slowChange = new Promise<void>((resolve) => (finishSlowChange = resolve))
			const slow = provider["enqueueProviderProfileMutation"](() => slowChange, { runToCompletion: true })
			const timeout = expect(slow).rejects.toThrow("timed out")
			const patch = { openRouterModelId: "anthropic/claude" }
			const late = provider.updateProfileModel("test-config", providerIdentifiers.openrouter, patch)
			await vi.advanceTimersByTimeAsync(60_000)
			await timeout
			await expect(late).resolves.toBe(false)
			finishSlowChange()
			await vi.advanceTimersByTimeAsync(100)
			expect(saveConfig).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	test("a profile change that timed out while it waited does not change the stored profile later", async () => {
		vi.useFakeTimers()
		try {
			const activateProfile = vi.mocked(provider["providerSettingsManager"].activateProfile)
			activateProfile.mockClear()
			let finishSlowChange!: () => void
			const slowChange = new Promise<void>((resolve) => (finishSlowChange = resolve))
			const slow = provider["enqueueProviderProfileMutation"](() => slowChange, { runToCompletion: true })
			const late = provider.activateProviderProfile({ name: "test-config" })
			const timeouts = Promise.all([slow, late].map((change) => expect(change).rejects.toThrow("timed out")))
			await vi.advanceTimersByTimeAsync(60_000)
			await timeouts
			finishSlowChange()
			await vi.advanceTimersByTimeAsync(100)
			expect(activateProfile).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	test.each([{ runToCompletion: true }, {}])(
		"a change that timed out while it waited lets no later one overtake the running one (%o)",
		async (options) => {
			vi.useFakeTimers()
			try {
				const ran: string[] = []
				let finishRunning!: () => void
				const running = new Promise<void>((resolve) => (finishRunning = resolve))
				const change = (name: string) => async (signal: AbortSignal) => void (signal.aborted || ran.push(name))
				const enqueue = provider["enqueueProviderProfileMutation"].bind(provider)
				const first = enqueue(() => running, { runToCompletion: true })
				const waits = enqueue(change("waits"), options)
				const timeouts = Promise.all([first, waits].map((c) => expect(c).rejects.toThrow("timed out")))
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
				await timeouts
				const later = enqueue(change("later"))
				await vi.advanceTimersByTimeAsync(100)
				expect(ran).toEqual([])

				finishRunning()
				await later
				expect(ran).toEqual(options.runToCompletion ? ["waits", "later"] : ["later"])
			} finally {
				vi.useRealTimers()
			}
		},
	)

	test.each([
		{ later: "another profile", name: "later-config" },
		{ later: "the same profile", name: "slow-config" },
	])("a profile change that fails after it timed out keeps $later, which was chosen since", async ({ name }) => {
		vi.useFakeTimers()
		try {
			const manager = provider["providerSettingsManager"]
			let stored = "test-config"
			let finishStore!: () => void
			const storing = new Promise<void>((resolve) => (finishStore = resolve))
			manager.activateProfile = vi.fn(async (params: { name: string } | { id: string }) => {
				if (!("name" in params)) throw new Error("by name only")
				stored = params.name
				return { name: params.name, apiProvider: providerIdentifiers.openrouter }
			})
			let failRead!: (error: Error) => void
			const read = new Promise<never>((_, reject) => (failRead = reject))
			const entries = await manager.listConfig()
			manager.listConfig = vi.fn().mockReturnValueOnce(read).mockResolvedValue(entries)
			await provider.contextProxy.setValue("currentApiConfigName", "test-config")

			const slow = expect(provider.activateProviderProfile({ name: "slow-config" })).rejects.toThrow("timed out")
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			await slow
			// The later change has stored its profile, but the window does not use it yet.
			const setValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "currentApiConfigName") await storing
				return setValue(key, value)
			})
			const later = provider.activateProviderProfile({ name })
			await vi.advanceTimersByTimeAsync(0)
			failRead(new Error("the store cannot be read"))
			await vi.advanceTimersByTimeAsync(0)
			finishStore()
			await later
			await vi.advanceTimersByTimeAsync(100)

			expect(stored).toBe(name)
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe(name)
		} finally {
			vi.useRealTimers()
		}
	})

	test("the recovery of a timed out profile change that times out too does not overlap the next change", async () => {
		vi.useFakeTimers()
		try {
			const manager = provider["providerSettingsManager"]
			let stored = "test-config"
			let finishRecovery!: () => void
			const recovering = new Promise<void>((resolve) => (finishRecovery = resolve))
			manager.activateProfile = vi.fn(async (params: { name: string } | { id: string }) => {
				if (!("name" in params)) throw new Error("by name only")
				if (params.name === "test-config") await recovering
				stored = params.name
				return { name: params.name, apiProvider: providerIdentifiers.openrouter }
			})
			let failRead!: (error: Error) => void
			const read = new Promise<never>((_, reject) => (failRead = reject))
			const entries = await manager.listConfig()
			manager.listConfig = vi.fn().mockReturnValueOnce(read).mockResolvedValue(entries)
			await provider.contextProxy.setValue("currentApiConfigName", "test-config")

			const slow = expect(provider.activateProviderProfile({ name: "slow-config" })).rejects.toThrow("timed out")
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			await slow
			failRead(new Error("the store cannot be read"))
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			const later = provider.activateProviderProfile({ name: "later-config" })
			await vi.advanceTimersByTimeAsync(100)
			finishRecovery()
			await later
			await vi.advanceTimersByTimeAsync(100)

			expect(stored).toBe("later-config")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("later-config")
		} finally {
			vi.useRealTimers()
		}
	})

	test.each(["storing it", "reading the list"])(
		"a profile change that finishes %s after it timed out replaces nothing",
		async (slowStep) => {
			vi.useFakeTimers()
			try {
				const manager = provider["providerSettingsManager"]
				let stored = "test-config"
				let finish!: () => void
				const slowly = new Promise<void>((resolve) => (finish = resolve))
				const entries = await manager.listConfig()
				let reads = 0
				manager.activateProfile = vi.fn(async (params: { name: string } | { id: string }) => {
					if (!("name" in params)) throw new Error("by name only")
					if (params.name === "slow-config" && slowStep === "storing it") await slowly
					stored = params.name
					return { name: params.name, apiProvider: providerIdentifiers.openrouter }
				})
				manager.listConfig = vi.fn(async () => {
					if (reads++ === 0 && slowStep === "reading the list") await slowly
					return entries
				})
				await provider.contextProxy.setValue("currentApiConfigName", "test-config")

				const slow = expect(provider.activateProviderProfile({ name: "slow-config" })).rejects.toThrow(
					"timed out",
				)
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
				await slow
				await provider.activateProviderProfile({ name: "later-config" })
				finish()
				await vi.advanceTimersByTimeAsync(100)

				expect(stored).toBe("later-config")
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("later-config")
			} finally {
				vi.useRealTimers()
			}
		},
	)

	test.each([
		{ later: "a later profile", name: "later-config" },
		{ later: "its own profile when none came later", name: "slow-config" },
	])("a profile change that times out after its settings applied leaves the task on $later", async ({ name }) => {
		vi.useFakeTimers()
		try {
			const task = new Task({ ...defaultTaskOptions })
			await provider.addClineToStack(task)
			const manager = provider["providerSettingsManager"]
			const modelOf = (profile: string) => `model-of/${profile}`
			manager.activateProfile = vi.fn(async (params: { name: string } | { id: string }) => {
				if (!("name" in params)) throw new Error("by name only")
				const openRouterModelId = modelOf(params.name)
				const id = `id-of/${params.name}`
				return { name: params.name, id, apiProvider: providerIdentifiers.openrouter, openRouterModelId }
			})
			const modes = new Map<string, string>()
			manager.setModeConfig = vi.fn(async (mode: string, id: string) => void modes.set(mode, id))
			const getState = provider.getState.bind(provider)
			let finishRead!: () => void
			const reading = new Promise<void>((resolve) => (finishRead = resolve))
			vi.spyOn(provider, "getState").mockImplementationOnce(async () => {
				await reading
				return getState()
			})

			const slow = expect(provider.activateProviderProfile({ name: "slow-config" })).rejects.toThrow("timed out")
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			await slow
			if (name !== "slow-config") await provider.activateProviderProfile({ name })
			vi.mocked(task.setTaskApiConfigName).mockClear()
			vi.mocked(task.updateApiConfiguration).mockClear()
			finishRead()
			await vi.advanceTimersByTimeAsync(100)

			expect(vi.mocked(task.setTaskApiConfigName).mock.calls).toEqual([[name]])
			expect(task.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ openRouterModelId: modelOf(name) }),
			)
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe(name)
			expect([...modes.values()]).toEqual([`id-of/${name}`])
		} finally {
			vi.useRealTimers()
		}
	})

	test("a profile change that times out after its settings applied activates nothing that was only saved since", async () => {
		vi.useFakeTimers()
		try {
			const task = new Task({ ...defaultTaskOptions })
			await provider.addClineToStack(task)
			const manager = provider["providerSettingsManager"]
			let openRouterModelId = "model/applied"
			manager.activateProfile = vi.fn(async () => ({
				name: "slow-config",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId,
			}))
			const getState = provider.getState.bind(provider)
			let finishRead!: () => void
			const reading = new Promise<void>((resolve) => (finishRead = resolve))
			vi.spyOn(provider, "getState").mockImplementationOnce(async () => {
				await reading
				return getState()
			})

			const slow = expect(provider.activateProviderProfile({ name: "slow-config" })).rejects.toThrow("timed out")
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1)
			await slow
			openRouterModelId = "model/only-saved"
			vi.mocked(task.updateApiConfiguration).mockClear()
			finishRead()
			await vi.advanceTimersByTimeAsync(100)

			expect(task.updateApiConfiguration).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ openRouterModelId: "model/applied" }),
			)
			expect(provider.contextProxy.getProviderSettings().openRouterModelId).toBe("model/applied")
			expect(manager.activateProfile).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	test("tells the user when a refused profile change cannot put the stored profile back", async () => {
		const manager = provider["providerSettingsManager"]
		await provider.contextProxy.setValue("currentApiConfigName", "test-config")
		manager.activateProfile = vi
			.fn()
			.mockResolvedValueOnce({ name: "other", apiProvider: providerIdentifiers.openrouter })
			.mockRejectedValueOnce(new Error("the store is locked"))
		const beforeApply = (profile?: unknown) => {
			if (profile) throw new Error("not allowed")
		}
		vi.mocked(vscode.window.showErrorMessage).mockClear()

		await expect(provider.activateProviderProfile({ name: "other" }, { beforeApply })).rejects.toThrow(
			"not allowed",
		)

		expect(manager.activateProfile).toHaveBeenLastCalledWith({ name: "test-config" })
		expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("the store is locked"),
		)
		expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("test-config")
	})

	test("a start on a shared subtask is not refused over its parent, which closed when it delegated", async () => {
		const parent = new Task({ ...defaultTaskOptions })
		Object.assign(parent, {
			taskId: "parent",
			getTaskMode: vi.fn().mockResolvedValue("code"),
			getTaskApiConfigName: vi.fn().mockResolvedValue("test-config"),
			flushPendingToolResultsToHistory: vi.fn().mockResolvedValue(true),
			apiConfiguration: defaultTaskOptions.apiConfiguration,
		})
		await provider.addClineToStack(parent)
		const items = new Map<string, HistoryItem>([
			[
				parent.taskId,
				{ id: parent.taskId, ts: 1, task: "Parent", number: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 },
			],
		])
		const store = provider["taskHistoryStore"]
		vi.spyOn(store, "invalidate").mockResolvedValue(undefined)
		vi.spyOn(store, "get").mockImplementation((id) => items.get(id))
		vi.spyOn(store, "atomicReadAndUpdate").mockImplementation(async (id, update) => {
			items.set(id, update(items.get(id)!))
			return [...items.values()]
		})

		const child = await provider.delegateParentAndOpenChild({
			parentTaskId: parent.taskId,
			message: "Subtask",
			initialTodos: [],
			mode: "code",
		})
		expect(provider.getCurrentTaskStack()).toEqual([child.taskId])

		const beforeReplace = () => {
			const open = provider.getCurrentTask()
			if (open && open !== child) throw new Error("the open task is not shared")
		}
		const started = await provider.createTask("New task", undefined, undefined, { beforeReplace, startTask: false })
		expect(started).not.toBe(child)
		expect(provider.getCurrentTask()).toBe(started)
		expect(provider.getCurrentTaskStack()).toEqual([started.taskId])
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

			await Promise.resolve()
			expect(events).toEqual(["first:start"])

			resolveFirst()
			await first
			await second

			expect(events).toEqual(["first:start", "first:end", "second:start"])
		})

		test("provider profile mutation rejection does not poison later queued mutations", async () => {
			const firstError = new Error("first profile failed")
			const setValueSpy = vi.spyOn(provider.contextProxy, "setValue")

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
			expect(setValueSpy).toHaveBeenCalledWith("currentApiConfigName", "second-profile")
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
				await vi.advanceTimersByTimeAsync(0)
				// The aborted activation puts the stored name back to the profile the window uses.
				const activated = vi.mocked(provider["providerSettingsManager"].activateProfile).mock.calls
				expect(activated).toEqual(["first", "second", "second"].map((name) => [{ name: `${name}-profile` }]))
				// Aborted first activation wrote nothing; only second profile is set.
				expect(setValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", "first-profile")
				expect(setValueSpy).toHaveBeenCalledWith("currentApiConfigName", "second-profile")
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
})
