import { createHash } from "node:crypto"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest run core/webview/__tests__/ClineProvider.sticky-profile.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"
import { TelemetryService } from "@roo-code/telemetry"
import { ClineProvider } from "../ClineProvider"
import type { Task } from "../../task/Task"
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
			// dispose() detaches the settings listener through off(), so the double needs it:
			// without it every teardown of this file fails inside the cloudService cleanup step.
			return {
				isAuthenticated: vi.fn().mockReturnValue(false),
				off: vi.fn(),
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
	let originalRooCliRuntimeEnv: string | undefined

	beforeEach(async () => {
		vi.clearAllMocks()
		taskIdCounter = 0
		originalRooCliRuntimeEnv = process.env.ROO_CLI_RUNTIME
		delete process.env.ROO_CLI_RUNTIME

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

	afterEach(async () => {
		// Dispose the provider this test created: a leaked instance stays in the static
		// registry with the profile pin it activated, and a later test's fresh settings store
		// cannot resolve that pin - which now (correctly) aborts that test's shared write.
		// A teardown failure is a test failure: an error here is either an incomplete double or a
		// cleanup regression, and swallowing it hid both. The environment is restored in finally so a
		// teardown failure cannot leak ROO_CLI_RUNTIME into the next test.
		try {
			await provider?.dispose()
		} finally {
			if (originalRooCliRuntimeEnv === undefined) {
				delete process.env.ROO_CLI_RUNTIME
			} else {
				process.env.ROO_CLI_RUNTIME = originalRooCliRuntimeEnv
			}
		}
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
				}),
			)

			// Verify task's setTaskApiConfigName was called
			expect(mockTask.setTaskApiConfigName).toHaveBeenCalledWith("new-profile")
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
		it("takes no extension-state read between the profile writes and the task handler update", async () => {
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			const setModeConfigSpy = vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue()

			// The read whose only consumer is the per-mode default sits between this activation's own
			// shared writes and its postStateToWebview tail, so both are used as seams: the window they
			// enclose must hold that read on a caller that persists a mode, and must hold none on a caller
			// that said it will not.
			const realRefresh = provider.refreshViewLocalStateForUpdatedProfile.bind(provider)
			const realPostState = provider.postStateToWebview.bind(provider)
			const realGetState = provider.getState.bind(provider)
			const events: string[] = []
			let windowOpen = false
			vi.spyOn(provider, "refreshViewLocalStateForUpdatedProfile").mockImplementation(
				async (...args: Parameters<typeof provider.refreshViewLocalStateForUpdatedProfile>) => {
					events.push("writesSettled")
					windowOpen = true
					return realRefresh(...args)
				},
			)
			vi.spyOn(provider, "postStateToWebview").mockImplementation(async () => {
				windowOpen = false
				events.push("posted")
				return realPostState()
			})
			vi.spyOn(provider, "getState").mockImplementation(async () => {
				if (windowOpen) {
					events.push("stateRead")
				}
				return realGetState()
			})

			await provider.activateProviderProfile(
				{ name: "new-profile" },
				{ persistModeConfig: false, persistTaskHistory: false },
			)

			// Witness that the window existed at all, so an empty window cannot be an artifact of a skipped
			// activation, then that nothing read the state inside it. The manager has already committed the
			// profile by then: a caller that will not persist the per-mode default - a task reopened from
			// history, or a mode switch re-activating the new mode's profile - reads the custom-mode list and
			// the stored settings for a value it throws away, and a failure inside that read would abort an
			// activation that needed nothing from it.
			expect(events).toEqual(["writesSettled", "posted"])
			expect(setModeConfigSpy).not.toHaveBeenCalled()
		})

		it("still switches a reopened task onto the activated profile when an unneeded state read fails", async () => {
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "activated-profile-key",
			})
			const currentTask = {
				taskId: "test-task-id",
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "pre-activation-key" },
				setTaskApiConfigName: vi.fn<(name: string) => void>(),
				updateApiConfiguration: vi.fn<(settings: unknown) => void>(),
				emit: vi.fn(),
			}
			// Supplies only the members that profile activation touches on the current task.
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(currentTask as unknown as Task)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			// Arm the failure in the window that opens after this activation's own shared writes have
			// settled. The read it arms is the one this caller does not need at all, and only that first
			// read is refused, so the activation's later state post still runs on the real implementation.
			const stateFailure = new Error("state read refused")

			const setModeConfigSpy = vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue()
			const realRefresh = provider.refreshViewLocalStateForUpdatedProfile.bind(provider)
			const realPostState = provider.postStateToWebview.bind(provider)
			const realGetState = provider.getState.bind(provider)
			const events: string[] = []
			let windowOpen = false
			vi.spyOn(provider, "refreshViewLocalStateForUpdatedProfile").mockImplementation(
				async (...args: Parameters<typeof provider.refreshViewLocalStateForUpdatedProfile>) => {
					windowOpen = true
					return realRefresh(...args)
				},
			)
			vi.spyOn(provider, "postStateToWebview").mockImplementation(async () => {
				windowOpen = false
				events.push("posted")
				return realPostState()
			})
			vi.spyOn(provider, "getState").mockImplementation(async () => {
				if (windowOpen) {
					windowOpen = false
					events.push("stateRead")
					return Promise.reject(stateFailure)
				}
				return realGetState()
			})

			await provider.activateProviderProfile(
				{ name: "new-profile" },
				{ persistModeConfig: false, persistTaskHistory: false, expectedCurrentTaskId: currentTask.taskId },
			)

			// The switch is the user-visible outcome: the reopened task runs the activated profile's handler,
			// built from the settings the manager just committed. Only the per-mode default needed that state
			// read, and this caller said it would not persist one, so a failure there must not undo the switch.
			expect(currentTask.updateApiConfiguration).toHaveBeenCalledTimes(1)
			// Exact payload, not just a call count: the handler must be rebuilt from the
			// settings the manager just committed, never from the task's previous configuration.
			expect(currentTask.updateApiConfiguration).toHaveBeenCalledWith({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "activated-profile-key",
			})
			expect(setModeConfigSpy).not.toHaveBeenCalled()
		})

		it("persists the mode that stood after the profile commit, not the one that stood before it", async () => {
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			const setModeConfigSpy = vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue()
			await provider.contextProxy.setValue("mode", "code")
			const realRefresh = provider.refreshViewLocalStateForUpdatedProfile.bind(provider)
			const realPostState = provider.postStateToWebview.bind(provider)
			const realGetState = provider.getState.bind(provider)
			const events: string[] = []
			let windowOpen = false
			vi.spyOn(provider, "refreshViewLocalStateForUpdatedProfile").mockImplementation(
				async (...args: Parameters<typeof provider.refreshViewLocalStateForUpdatedProfile>) => {
					events.push("writesSettled")
					windowOpen = true
					return realRefresh(...args)
				},
			)
			vi.spyOn(provider, "postStateToWebview").mockImplementation(async () => {
				windowOpen = false
				events.push("posted")
				return realPostState()
			})
			vi.spyOn(provider, "getState").mockImplementation(async () => {
				// Another writer moves the mode inside this window: architect replaces code after every shared
				// write of the activation has settled and before the per-mode default is written, so only a
				// read taken here can report it.
				if (windowOpen) {
					windowOpen = false
					events.push("stateRead")
					await provider.contextProxy.setValue("mode", "architect")
				}
				return realGetState()
			})

			await provider.activateProviderProfile({ name: "new-profile" }, { expectedCurrentTaskId: "test-task-id" })

			// The per-mode default is written from the read that runs after this activation's own writes, so
			// it persists the mode that actually stands then: a read hoisted above the profile commit would
			// persist code and leave architect unwritten.
			expect(setModeConfigSpy).toHaveBeenCalledWith("architect", "new-profile-id")
			expect(events).toEqual(["writesSettled", "stateRead", "posted"])
		})

		it("moves the task onto the committed profile before rethrowing a failure in the post-commit state read", async () => {
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-profile-id",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "activated-profile-key",
			})
			const setModeConfigSpy = vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue()
			const currentTask = {
				taskId: "test-task-id",
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "pre-activation-key" },
				setTaskApiConfigName: vi.fn<(name: string) => void>(),
				updateApiConfiguration: vi.fn<(settings: unknown) => void>(),
				emit: vi.fn(),
			}
			// Supplies only the members that profile activation touches on the current task.
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(currentTask as unknown as Task)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			const stateFailure = new Error("state read refused")
			const realRefresh = provider.refreshViewLocalStateForUpdatedProfile.bind(provider)
			const realPostState = provider.postStateToWebview.bind(provider)
			const realGetState = provider.getState.bind(provider)
			const events: string[] = []
			let windowOpen = false
			vi.spyOn(provider, "refreshViewLocalStateForUpdatedProfile").mockImplementation(
				async (...args: Parameters<typeof provider.refreshViewLocalStateForUpdatedProfile>) => {
					windowOpen = true
					return realRefresh(...args)
				},
			)
			vi.spyOn(provider, "postStateToWebview").mockImplementation(async () => {
				windowOpen = false
				events.push("posted")
				return realPostState()
			})
			vi.spyOn(provider, "getState").mockImplementation(async () => {
				if (windowOpen) {
					windowOpen = false
					events.push("stateRead")
					return Promise.reject(stateFailure)
				}
				return realGetState()
			})

			const switched = provider.activateProviderProfile(
				{ name: "new-profile" },
				{ expectedCurrentTaskId: currentTask.taskId },
			)
			await expect(switched).rejects.toBe(stateFailure)

			// Every other failure after the commit puts the task onto the profile the manager already
			// committed before rethrowing, so a pending message goes out on the activated profile's handler.
			// A failure in the read that feeds the per-mode default must not be the one exception: without it
			// the profile is switched while the task still runs the handler of the profile it started on.
			expect(currentTask.updateApiConfiguration).toHaveBeenCalledTimes(1)
			// The recovery rebuild carries the committed profile's settings, not the handler
			// configuration the task started with: the payload is pinned exactly, so a rebuild
			// that hands back the old settings cannot pass.
			expect(currentTask.updateApiConfiguration).toHaveBeenCalledWith({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "activated-profile-key",
			})
			// Recovery is one-sided as shipped: the handler moves to the committed profile while
			// the sticky name stays where it was, so reopening the task still selects the old
			// profile until a later write repairs the pin. Pinned as shipped - finding 4733553927
			// proposes pairing the two updates, and this assertion moves if that lands.
			expect(currentTask.setTaskApiConfigName).not.toHaveBeenCalled()
			expect(setModeConfigSpy).not.toHaveBeenCalled()
		})
		it("leaves the rebuild alone for a caller that asked for no task rebuild when the post-commit read fails", async () => {
			// Arm on the manager's own return: resolving activateProfile IS the commit point,
			// so every read that runs before it sees the unrefused implementation.
			let committed = false
			const events: string[] = []
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockImplementation(async () => {
				committed = true
				events.push("committed")
				return { name: "new-profile", id: "new-profile-id", apiProvider: providerIdentifiers.anthropic }
			})
			const setModeConfigSpy = vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue()
			const currentTask = {
				taskId: "test-task-id",
				setTaskApiConfigName: vi.fn<(name: string) => void>(),
				updateApiConfiguration: vi.fn<(settings: unknown) => void>(),
				emit: vi.fn(),
			}
			// Supplies only the members that profile activation touches on the current task.
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(currentTask as unknown as Task)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			// Refusing every call cannot tell where the failure happened: a hoisted read or an
			// absent read would look identical to the one this cell is about. Reject only once
			// the commit seam has been crossed, and record the read, so the assertions below
			// can tell the committed-then-failed world from the never-read and read-too-early
			// worlds.
			const stateFailure = new Error("state read refused")
			const realGetState = provider.getState.bind(provider)
			vi.spyOn(provider, "getState").mockImplementation(async () => {
				events.push("read")
				if (committed) {
					throw stateFailure
				}
				return realGetState()
			})

			const switched = provider.activateProviderProfile(
				{ name: "new-profile" },
				{ expectedCurrentTaskId: currentTask.taskId, skipCurrentTaskRebuild: true },
			)
			await expect(switched).rejects.toBe(stateFailure)
			// Order, not just outcome: the refused read must run after the manager committed. A
			// read hoisted above activateProfile would record the pair without ever rejecting
			// post-commit, and an activation that never reads after committing records no read.
			expect(events).toEqual(["committed", "read"])

			// The same flag that makes the success path skip the rebuild must make the compensation skip it
			// too: a caller that asked for no task rebuild when the profile was committed has not asked
			// for one when the post-commit read failed, and forcing one here would move a task this
			// activation was told to leave alone.
			expect(currentTask.updateApiConfiguration).not.toHaveBeenCalled()
			expect(setModeConfigSpy).not.toHaveBeenCalled()
		})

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

	describe("createTaskWithHistoryItem", () => {
		it("should restore provider profile from history item when reopening task outside CLI runtime", async () => {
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

			// Mock providerSettingsManager.listConfig
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "saved-profile", id: "saved-profile-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify provider profile was restored via activateProviderProfile (restore-only: don't persist mode config)
			expect(activateProviderProfileSpy).toHaveBeenCalledWith(
				{ name: "saved-profile" },
				{ persistModeConfig: false, persistTaskHistory: false, expectedCurrentTaskId: historyItem.id },
			)
		})

		it("should not restore an empty task apiConfigName profile from history", async () => {
			await provider.resolveWebviewView(mockWebviewView)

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

			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "default", id: "default-id" },
			])

			await provider.createTaskWithHistoryItem(historyItem)

			expect(activateProviderProfileSpy).not.toHaveBeenCalled()
		})

		it("should skip restoring task apiConfigName from history in CLI runtime", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			process.env.ROO_CLI_RUNTIME = "1"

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
				apiConfigName: "saved-profile",
			}

			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)
			const logSpy = vi.spyOn(provider, "log")

			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "saved-profile", id: "saved-profile-id", apiProvider: providerIdentifiers.anthropic },
			])

			await provider.createTaskWithHistoryItem(historyItem)

			expect(activateProviderProfileSpy).not.toHaveBeenCalledWith({ name: "saved-profile" }, expect.anything())
			expect(logSpy).toHaveBeenCalledWith(
				expect.stringContaining("Skipping restore of provider profile 'saved-profile'"),
			)
		})

		it("should skip restoring mode-based provider config from history in CLI runtime", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			process.env.ROO_CLI_RUNTIME = "1"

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
			}

			const activateProviderProfileSpy = vi
				.spyOn(provider, "activateProviderProfile")
				.mockResolvedValue(undefined)

			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("mode-config-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "mode-profile", id: "mode-config-id", apiProvider: providerIdentifiers.anthropic },
			])

			await provider.createTaskWithHistoryItem(historyItem)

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

			// Track all activateProviderProfile calls
			const activateCalls: string[] = []
			vi.spyOn(provider, "activateProviderProfile").mockImplementation(async (args) => {
				if ("name" in args) {
					activateCalls.push(args.name)
				}
			})

			// Mock providerSettingsManager methods
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("mode-config-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "mode-preferred-profile", id: "mode-config-id", apiProvider: providerIdentifiers.anthropic },
				{ name: "task-specific-profile", id: "task-profile-id", apiProvider: providerIdentifiers.openai },
			])

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify task's apiConfigName was activated LAST (overriding mode-based config)
			expect(activateCalls[activateCalls.length - 1]).toBe("task-specific-profile")
		})

		it("should handle missing provider profile gracefully", async () => {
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
				apiConfigName: "deleted-profile", // Profile that doesn't exist
			}

			// Mock providerSettingsManager.listConfig to return empty (profile doesn't exist)
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])

			// Mock log to verify warning is logged
			const logSpy = vi.spyOn(provider, "log")

			// Initialize task with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify a warning was logged
			expect(logSpy).toHaveBeenCalledWith(
				expect.stringContaining("Provider profile 'deleted-profile' from history no longer exists"),
			)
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

	describe("Profile restoration with activateProfile failure", () => {
		it("should continue task restoration even if activateProviderProfile fails", async () => {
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

			// Mock providerSettingsManager.listConfig to return the profile
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "failing-profile", id: "failing-profile-id", apiProvider: providerIdentifiers.anthropic },
			])

			// Mock activateProviderProfile to throw error
			vi.spyOn(provider, "activateProviderProfile").mockRejectedValue(new Error("Activation failed"))

			// Mock log to verify error is logged
			const logSpy = vi.spyOn(provider, "log")

			// Initialize task with history item - should not throw even though activation fails
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify error was logged
			expect(logSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to restore API configuration 'failing-profile' for task"),
			)
		})
	})

	describe("deleteProviderProfile", () => {
		it("removes the stored profile so a dangling mode mapping can no longer re-activate it", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Seed the stored profile settings: the default profile plus a child
			// profile (mirroring the cross-profile subtasks e2e scenario), with the
			// "ask" mode mapped to the child profile.
			const defaultId = await provider.providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
				openRouterModelId: "openai/gpt-4.1",
			})
			const childId = await provider.providerSettingsManager.saveConfig("subtask-child-profile", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
				openRouterModelId: "openai/gpt-4.1-mini",
			})
			await provider.providerSettingsManager.setModeConfig("ask", childId)

			// The UI-facing list mirrors the store, as maintained by upsert/activate.
			await provider.contextProxy.setValues({
				listApiConfigMeta: [
					{ name: "default", id: defaultId, apiProvider: providerIdentifiers.openrouter },
					{ name: "subtask-child-profile", id: childId, apiProvider: providerIdentifiers.openrouter },
				],
				currentApiConfigName: "subtask-child-profile",
			})

			await provider.deleteProviderProfile({
				name: "subtask-child-profile",
				id: childId,
				apiProvider: providerIdentifiers.openrouter,
			})

			// The deleted profile's settings are gone from the manager store.
			const remaining = await provider.providerSettingsManager.listConfig()
			expect(remaining.some((config) => config.name === "subtask-child-profile")).toBe(false)
			await expect(
				provider.providerSettingsManager.getProfile({ name: "subtask-child-profile" }),
			).rejects.toThrow(/subtask-child-profile.*not found/)

			// The mode mapping still points at the deleted id, but it no longer
			// resolves to a stored profile, so handleModeSwitch falls through to the
			// current configuration instead of re-activating the deleted profile.
			const savedConfigId = await provider.providerSettingsManager.getModeConfigId("ask")
			expect(savedConfigId).toBe(childId)
			expect(remaining.find(({ id }) => id === savedConfigId)).toBeUndefined()

			// The context was repointed at the surviving profile.
			const values = provider.contextProxy.getValues()
			expect(values.currentApiConfigName).toBe("default")
			expect(values.listApiConfigMeta?.map((entry) => entry.name)).toEqual(["default"])
		})

		it("treats an already-gone secret as success so the stale list entry is still pruned", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Only the default profile exists in the store: the ghost profile's secret
			// was already gone (e.g. pruned by an earlier run) but its list entry
			// survived.
			const defaultId = await provider.providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
				openRouterModelId: "openai/gpt-4.1",
			})
			await provider.contextProxy.setValues({
				listApiConfigMeta: [
					{ name: "default", id: defaultId, apiProvider: providerIdentifiers.openrouter },
					{ name: "ghost-profile", id: "ghost-id", apiProvider: providerIdentifiers.openrouter },
				],
				currentApiConfigName: "ghost-profile",
			})

			// The manager's "not found" rejection must not surface to the caller ...
			await expect(
				provider.deleteProviderProfile({
					name: "ghost-profile",
					id: "ghost-id",
					apiProvider: providerIdentifiers.openrouter,
				}),
			).resolves.not.toThrow()

			// ... it prunes the stale list entry and repoints the selection.
			const values = provider.contextProxy.getValues()
			expect(values.currentApiConfigName).toBe("default")
			expect(values.listApiConfigMeta?.map((entry) => entry.name)).toEqual(["default"])
		})

		it("still refuses to delete the last stored profile when a stale list entry remains", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			const defaultId = await provider.providerSettingsManager.saveConfig("default", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
				openRouterModelId: "openai/gpt-4.1",
			})
			// A ghost list entry survives next to the only real profile, so the
			// provider-level "last profile" guard does not fire: the refusal must come
			// from the settings store itself.
			await provider.contextProxy.setValues({
				listApiConfigMeta: [
					{ name: "default", id: defaultId, apiProvider: providerIdentifiers.openrouter },
					{ name: "ghost-profile", id: "ghost-id", apiProvider: providerIdentifiers.openrouter },
				],
				currentApiConfigName: "default",
			})

			await expect(
				provider.deleteProviderProfile({
					name: "default",
					id: defaultId,
					apiProvider: providerIdentifiers.openrouter,
				}),
			).rejects.toThrow("Cannot delete the last remaining configuration")

			// Nothing was repointed or pruned.
			const values = provider.contextProxy.getValues()
			expect(values.currentApiConfigName).toBe("default")
			expect(values.listApiConfigMeta?.map((entry) => entry.name)).toEqual(["default", "ghost-profile"])
		})
	})
})
