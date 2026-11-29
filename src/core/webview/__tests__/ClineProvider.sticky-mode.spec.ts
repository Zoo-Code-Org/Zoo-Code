import { WebviewFocusTracker } from "../WebviewFocusTracker"
// npx vitest core/webview/__tests__/ClineProvider.sticky-mode.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"
import { TelemetryService } from "@roo-code/telemetry"
import { ClineProvider } from "../ClineProvider"
import { ContextProxy } from "../../config/ContextProxy"
import { Task } from "../../task/Task"
import type { HistoryItem, RooCodeSettings } from "@roo-code/types"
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
				on: vi.fn(),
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
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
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

describe("ClineProvider - Sticky Mode", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: any

	async function seedTaskHistory(items: HistoryItem[]) {
		for (const item of items) {
			await provider.taskHistoryStore.upsert(item)
		}
	}

	afterEach(async () => {
		// Tests construct providers directly and the suite never disposes most of
		// them; dispose the per-test provider first (dispose unregisters it from
		// static registries such as McpServerManager's provider set, which the
		// reset below does not clear), then clear the instance registry so a
		// leaked instance cannot claim a stable view state id ahead of a later
		// test.
		await provider.dispose()
		ClineProvider["activeInstances"] = new Set()
	})

	beforeEach(async () => {
		vi.clearAllMocks()

		// The "mode deletion between sessions" test overrides the module-level
		// getModeBySlug mock to return undefined; vi.clearAllMocks() does not clear
		// mock implementations, so restore the factory default per-test. handleModeSwitch
		// validates slugs through getModeBySlug, so later tests rely on the default.
		const { getModeBySlug } = await import("../../../shared/modes")
		vi.mocked(getModeBySlug).mockReturnValue({
			slug: "code",
			name: "Code Mode",
			roleDefinition: "You are a code assistant",
			groups: ["read", "edit"],
		})

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const globalState: Record<string, string | undefined> = {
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

	describe("handleModeSwitch", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		it("should save mode to task metadata when switching modes", async () => {
			// Create a mock task
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const taskId = (mockTask as any).taskId || "test-task-id"

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: taskId,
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

			// Mock updateTaskHistory to track calls
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Register a stable view id so the durable per-view write is persisted
			await provider["setViewStateId"]("stable-test-view")

			// Switch mode
			await provider.handleModeSwitch("architect")

			// Verify mode was updated in durable per-view state
			expect(mockContext.globalState.update).toHaveBeenCalledWith(
				"viewStates",
				expect.objectContaining({
					["stable-test-view"]: expect.objectContaining({ mode: "architect" }),
				}),
			)

			// Verify task history was updated with new mode
			expect(updateTaskHistorySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					id: taskId,
					mode: "architect",
				}),
			)
		})

		it("should update task's taskMode property when switching modes", async () => {
			// Create a mock task with initial mode
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code", // Initial mode
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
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

			// Switch mode
			await provider.handleModeSwitch("architect")

			// Verify task's _taskMode property was updated (accessed via bracket notation)
			expect(mockTask["_taskMode"]).toBe("architect")

			// Verify emit was called with taskModeSwitched event
			expect(mockTask.emit).toHaveBeenCalledWith("taskModeSwitched", mockTask.taskId, "architect")
		})

		it("should update task history with new mode when active task exists", async () => {
			// Create a mock task with history
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const taskId = (mockTask as any).taskId || "test-task-id"

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: taskId,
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

			// Mock updateTaskHistory to track calls
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Switch mode
			await provider.handleModeSwitch("architect")

			// Verify updateTaskHistory was called with mode in the history item
			expect(updateTaskHistorySpy).toHaveBeenCalledWith(
				expect.objectContaining({
					id: taskId,
					mode: "architect",
				}),
			)
		})

		it("should sync the view-local mode buffer when switching modes after a restored view state", async () => {
			// Simulate the history-restore path: saveViewState is what
			// createTaskWithHistoryItem uses to pin a saved mode into the
			// view-local buffer, leaving a stale mode there until the next mutation.
			await provider.saveViewState("mode", "code")

			// Global-only mode switch with no active task.
			await provider.handleModeSwitch("architect")

			// The durable global write still happens...
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")

			// ...and the in-memory buffer must not keep serving the stale restored
			// mode: getValues() merges viewLocalState on top of the ContextProxy
			// values, so an unsynced buffer would hide the fresh mode from consumers.
			expect(provider["viewLocalState"].mode).toBe("architect")

			// The durable per-view write must land too: a regression that left the
			// persisted entry on the stale restored mode would reload it on restart.
			// setValue awaits the serialized write queue, so the entry is settled here.
			const persisted = provider["getPersistedViewStates"]()[provider["viewStateId"]]
			expect(persisted.mode).toBe("architect")
			expect(provider.getValues().mode).toBe("architect")
		})

		it("bails out before any task write when the mutation signal is already aborted", async () => {
			// A minimal typed double keeps the test focused on the mode-switch contract.
			// The literal is asserted as Partial<Task> so its private members (_taskMode,
			// saveClineMessages) stay out of the Object.assign intersection type, which
			// would otherwise collapse to never.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: undefined as string | undefined,
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})
			await provider.addClineToStack(mockTask)

			const abortedController = new AbortController()
			abortedController.abort()
			await provider["handleModeSwitchUnlocked"]("architect", mockTask, abortedController.signal)

			expect(mockTask.emit).not.toHaveBeenCalledWith("taskModeSwitched", mockTask.taskId, "architect")
			expect(updateTaskHistorySpy).not.toHaveBeenCalled()
			expect(mockTask["_taskMode"]).toBeUndefined()
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", "architect")
		})

		it("rolls back the landed history write and leaves no partial mode state when the signal aborts in flight", async () => {
			// A minimal typed double keeps the test focused on the mode-switch contract.
			// The literal is asserted as Partial<Task> so its private members (_taskMode,
			// saveClineMessages) stay out of the Object.assign intersection type, which
			// would otherwise collapse to never.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)

			// The history write settles only after the abort lands: the first call is
			// controlled, the rollback call resolves immediately.
			let releaseUpdate!: (value: HistoryItem[]) => void
			const updateTaskHistorySpy = vi
				.spyOn(provider, "updateTaskHistory")
				.mockImplementationOnce(
					() =>
						new Promise<HistoryItem[]>((resolve) => {
							releaseUpdate = resolve
						}),
				)
				.mockResolvedValueOnce([])
			await provider.addClineToStack(mockTask)

			const controller = new AbortController()
			const switchPromise = provider["handleModeSwitchUnlocked"]("architect", mockTask, controller.signal)

			await vi.waitFor(() => {
				expect(updateTaskHistorySpy).toHaveBeenCalledTimes(1)
			})
			controller.abort()
			releaseUpdate([])
			await switchPromise

			// The persisted new mode is rolled back to the pre-switch item.
			expect(updateTaskHistorySpy).toHaveBeenCalledTimes(2)
			expect(updateTaskHistorySpy).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({ id: "test-task-id", mode: "architect" }),
			)
			expect(updateTaskHistorySpy).toHaveBeenNthCalledWith(2, historyItem)
			// No partial mode state: the task keeps its previous mode, nothing was
			// emitted, and the durable provider mode write never happened.
			expect(mockTask["_taskMode"]).toBe("code")
			expect(mockTask.emit).not.toHaveBeenCalledWith("taskModeSwitched", mockTask.taskId, "architect")
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", "architect")
		})

		it("rolls back the task mode and history when the view mode pin write fails", async () => {
			// Same typed double as the abort rollback test: the private members stay
			// out of the Object.assign intersection type.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)

			// The task-history write lands; the view's durable mode pin write then
			// rejects. The caller (submitUserMessage) logs the failure and delivers the
			// message, so the task-side writes must not stand.
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			vi.spyOn(provider, "saveViewState").mockRejectedValueOnce(new Error("pin write failed"))
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"pin write failed",
			)

			// No partial application: the task keeps its previous mode and the history
			// entry is restored, so the delivered message cannot run the new task mode
			// against the view's unchanged mode and mode-linked API configuration.
			expect(mockTask["_taskMode"]).toBe("code")
			expect(updateTaskHistorySpy).toHaveBeenLastCalledWith(historyItem)
		})

		it("rolls back every mode-switch write when the mode-linked profile activation fails", async () => {
			// Same typed double as the abort rollback test: the private members stay
			// out of the Object.assign intersection type.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)

			// The task, pin, and shared writes all land; the mode-linked profile
			// activation then rejects. The caller (submitUserMessage) logs the failure
			// and delivers the message, so no write may stand: the message must run the
			// pre-switch mode against the unchanged profile, not a half-applied switch
			// that pairs the new task mode with the old profile's settings.
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			// Seed both pre-switch mode stores explicitly: the pin buffer and the
			// shared ContextProxy value, so the restore assertions have a value that
			// differs from the switched "architect".
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")
			// #2110 consults the live mode-profile lookup only from this window's snapshot of the shared
			// mapping, so seed that snapshot the way a window holds it when the mode is mapped. The empty
			// listing below keeps the seeded id unresolved, which is what routes the read to the manager.
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "architect-profile-id" })
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockRejectedValue(
				new Error("activation read failed"),
			)
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"activation read failed",
			)

			// No partial application: the task keeps its previous mode, the history
			// entry is restored, and the view's durable pin and the shared mode are
			// rolled back too.
			expect(mockTask["_taskMode"]).toBe("code")
			expect(updateTaskHistorySpy).toHaveBeenLastCalledWith(historyItem)
			expect(provider["viewLocalState"].mode).toBe("code")
			expect(provider.getValue("mode")).toBe("code")
		})

		it("keeps the committed mode switch when the post-activation state refresh fails", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The mode-linked profile resolves and its activation lands (writing the
			// shared profile like the real activation does); only the trailing state
			// post rejects. By then the switch has fully committed - ModeChanged was
			// emitted and the activation persisted the new profile - so a UI refresh
			// failure must not roll the mode back: that would pair the old mode with
			// the new profile, the very mismatch the reconcile exists to prevent.
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("architect-profile-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "architect-profile-id", name: "architect-profile", apiProvider: providerIdentifiers.openrouter },
			])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "architect-profile",
				id: "architect-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			provider["activateProviderProfileUnlocked"] = vi.fn().mockImplementation(async () => {
				await provider.contextProxy.setValue("currentApiConfigName", "architect-profile")
			})
			vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("post failed"))
			await provider.addClineToStack(mockTask)

			await provider["handleModeSwitchUnlocked"]("architect", mockTask)

			expect(provider.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(mockTask["_taskMode"]).toBe("architect")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("architect-profile")
			expect(updateTaskHistorySpy).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "code" }))
		})

		it("keeps the switched mode when the mode-linked activation fails after writing", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The mode-linked activation lands its shared writes and only then rejects
			// (e.g. its own state post or setModeConfig step failing). A mode-only rollback
			// would pair the old mode with the profile the activation already switched to,
			// the mismatch the reconcile exists to prevent: the switch must stand and the
			// error must still surface.
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("architect-profile-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "architect-profile-id", name: "architect-profile", apiProvider: providerIdentifiers.openrouter },
			])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "architect-profile",
				id: "architect-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			provider["activateProviderProfileUnlocked"] = vi.fn().mockImplementation(async (_args, options) => {
				// The real activation flips the committed-switch guard when it writes
				// the activated profile; mirror that here.
				options?.onSharedWriteStart?.()
				await provider.contextProxy.setValue("currentApiConfigName", "architect-profile")
				throw new Error("activation step failed")
			})
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"activation step failed",
			)

			expect(provider.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(mockTask["_taskMode"]).toBe("architect")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("architect-profile")
			expect(updateTaskHistorySpy).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "code" }))
		})

		it("keeps the switched mode when the mutation signal aborted before the failure", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The pin and shared writes land; then the mutation timeout aborts this
			// switch and a later step rejects. The queue has already advanced past the
			// timed-out switch, so a newer mutation may own the mode stores: the late
			// rollback must not replay the pre-switch values over them.
			const controller = new AbortController()
			// #2110 consults the live mode-profile lookup only from this window's snapshot of the shared
			// mapping, so seed that snapshot the way a window holds it when the mode is mapped. The empty
			// listing below keeps the seeded id unresolved, which is what routes the read to the manager.
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "architect-profile-id" })
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockImplementation(async () => {
				controller.abort()
				throw new Error("late activation read failure")
			})
			await provider.addClineToStack(mockTask)

			await expect(
				provider["handleModeSwitchUnlocked"]("architect", mockTask, controller.signal),
			).rejects.toThrow("late activation read failure")

			expect(provider.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(mockTask["_taskMode"]).toBe("architect")
			expect(updateTaskHistorySpy).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "code" }))
		})

		it("does not report ModeChanged for a mode switch that gets reconciled", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")
			const emitSpy = vi.spyOn(provider, "emit")

			// The task, pin, and shared writes land and the activation read then rejects:
			// the reconcile rolls every store back, so listeners must not be left tracking
			// the rolled-back mode: ModeChanged must not have fired for it, and the task's
			// TaskModeSwitched must be re-emitted with the restored mode.
			// #2110 consults the live mode-profile lookup only from this window's snapshot of the shared
			// mapping, so seed that snapshot the way a window holds it when the mode is mapped. The empty
			// listing below keeps the seeded id unresolved, which is what routes the read to the manager.
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "architect-profile-id" })
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockRejectedValue(
				new Error("activation read failed"),
			)
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"activation read failed",
			)

			expect(emitSpy).not.toHaveBeenCalledWith("modeChanged", "architect")
			expect(mockTask.emit).toHaveBeenCalledWith("taskModeSwitched", "test-task-id", "architect")
			expect(mockTask.emit).toHaveBeenLastCalledWith("taskModeSwitched", "test-task-id", "code")
		})

		it("keeps the committed switch when the lock-path state refresh fails", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// With the workspace profile lock on the switch commits without a mode-linked
			// activation; the trailing post now runs outside the reconciled region, so its
			// failure must leave the committed switch standing instead of rolling the mode
			// stores back.
			vi.spyOn(provider["context"].workspaceState, "get").mockImplementation((key: unknown, def?: unknown) =>
				key === "lockApiConfigAcrossModes" ? true : def,
			)
			vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("post failed"))
			await provider.addClineToStack(mockTask)

			await provider["handleModeSwitchUnlocked"]("architect", mockTask)

			expect(provider.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(mockTask["_taskMode"]).toBe("architect")
			expect(updateTaskHistorySpy).not.toHaveBeenCalledWith(expect.objectContaining({ mode: "code" }))
		})

		it("records the mode default from the view's pinned profile, not the shared slot", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The view pins profile-x while a sibling view's activation moved the shared
			// slot to profile-y. Recording the mode default from the shared slot would make
			// profile-y the default for the new mode in every view, though this view was
			// running profile-x.
			await provider.setValue("currentApiConfigName", "profile-x")
			await provider.contextProxy.setValue("currentApiConfigName", "profile-y")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "x-id", name: "profile-x", apiProvider: providerIdentifiers.openrouter },
				{ id: "y-id", name: "profile-y", apiProvider: providerIdentifiers.anthropic },
			])
			const setModeConfig = vi
				.spyOn(provider.providerSettingsManager, "setModeConfig")
				.mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.addClineToStack(mockTask)

			await provider["handleModeSwitchUnlocked"]("architect", mockTask)

			// #2110 records this window's mode default in the window-local map; the shared mode map is
			// deliberately left alone, because writing it would publish this view's profile everywhere.
			expect(provider["localModeConfigIds"].get("architect")).toBe("x-id")
			expect(setModeConfig).not.toHaveBeenCalled()
		})

		it("reconciles the switch when the mode-linked profile lookup fails", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The REAL activation is exercised: its profile lookup throws before the
			// activated profile is written, so the committed-switch guard must still be
			// off (the callback fires only after activateProfile resolves) and the
			// reconcile must restore every mode write.
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("architect-profile-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "architect-profile-id", name: "architect-profile", apiProvider: providerIdentifiers.openrouter },
			])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "architect-profile",
				id: "architect-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockRejectedValue(
				new Error("profile not found"),
			)
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"profile not found",
			)

			expect(provider.getValue("mode")).toBe("code")
			expect(provider["viewLocalState"].mode).toBe("code")
			expect(mockTask["_taskMode"]).toBe("code")
			expect(updateTaskHistorySpy).toHaveBeenCalledWith(expect.objectContaining({ mode: "code" }))
		})

		it("keeps the switch when the activation fails after the profile write", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The real activation resolves its profile lookup - flipping the
			// committed-switch guard at that point - and only a later shared write
			// fails: the activated profile is already in place, so the switch must
			// be kept rather than reconciled. The window's snapshot carries the mode
			// mapping (#2110) so the mode-linked activation runs at all.
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("architect-profile-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "architect-profile-id", name: "architect-profile", apiProvider: providerIdentifiers.openrouter },
			])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "architect-profile",
				id: "architect-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				id: "architect-profile-id",
				name: "architect-profile",
				apiProvider: providerIdentifiers.openrouter,
			})
			// #2110 runs the mode-linked activation with persistModeConfig: false, so the shared mode map is
			// no longer written by a mode switch. The first write that still follows the activated profile is
			// the activation's own state post: failing there must keep the committed switch.
			vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("activation post failed"))
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"activation post failed",
			)

			expect(provider.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("architect-profile")
			// The kept switch must leave the task state and history on the
			// committed mode too: rolling the task-side writes back here would
			// diverge the task from the mode stores.
			expect(mockTask["_taskMode"]).toBe("architect")
			expect(updateTaskHistorySpy).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "architect" }))
		})

		it("reports ModeChanged for a switch the catch keeps after activation wrote", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The activation writes the activated profile and only then rejects: the catch
			// keeps the switch, and listeners plus the webview must still learn the
			// committed mode before the error surfaces.
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("architect-profile-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ id: "architect-profile-id", name: "architect-profile", apiProvider: providerIdentifiers.openrouter },
				{ id: "architect-profile-id", name: "architect-profile", apiProvider: providerIdentifiers.openrouter },
			])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "architect-profile",
				id: "architect-profile-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			const emitSpy = vi.spyOn(provider, "emit")
			const postSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			provider["activateProviderProfileUnlocked"] = vi.fn().mockImplementation(async (_args, options) => {
				options?.onSharedWriteStart?.()
				await provider.contextProxy.setValue("currentApiConfigName", "architect-profile")
				throw new Error("activation step failed")
			})
			await provider.addClineToStack(mockTask)

			await expect(provider["handleModeSwitchUnlocked"]("architect", mockTask)).rejects.toThrow(
				"activation step failed",
			)

			expect(emitSpy).toHaveBeenCalledWith("modeChanged", "architect")
			expect(postSpy).toHaveBeenCalled()
			expect(provider.getValue("mode")).toBe("architect")
		})

		it("reports the committed mode when the signal aborts after the mode writes", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The pin and shared mode writes land, then the mutation signal aborts during
			// the activation reads. The activation is skipped, but the committed mode
			// must still reach listeners and the webview through the emit/post tail.
			const emitSpy = vi.spyOn(provider, "emit")
			const postSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const controller = new AbortController()
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockImplementation(async () => {
				controller.abort()
				return undefined
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			await provider.addClineToStack(mockTask)

			await provider["handleModeSwitchUnlocked"]("architect", mockTask, controller.signal)

			expect(provider.getValue("mode")).toBe("architect")
			expect(emitSpy).toHaveBeenCalledWith("modeChanged", "architect")
			expect(postSpy).toHaveBeenCalled()
		})

		it("stays silent when a newer mutation supersedes the aborted switch", async () => {
			// Same typed double as the activation-failure rollback test above.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)
			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)
			vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.contextProxy.setValue("mode", "code")

			// The abort lands after this switch's mode writes, and a newer mutation
			// immediately moves the mode stores to its own mode: this switch's commit
			// is superseded, so announcing it would clobber the newer owner - the
			// emit/post tail must stay silent.
			const emitSpy = vi.spyOn(provider, "emit")
			const postSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const controller = new AbortController()
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockImplementation(async () => {
				controller.abort()
				await provider.setValue("mode", "ask")
				return undefined
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			await provider.addClineToStack(mockTask)

			await provider["handleModeSwitchUnlocked"]("architect", mockTask, controller.signal)

			expect(provider.getValue("mode")).toBe("ask")
			expect(emitSpy).not.toHaveBeenCalledWith("modeChanged", "architect")
			expect(postSpy).not.toHaveBeenCalled()
		})
		it("keeps the cancellation result when the abort rollback write itself fails", async () => {
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			const historyItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			vi.spyOn(provider.taskHistoryStore, "get").mockReturnValue(historyItem)

			// The first write settles after the abort lands; the rollback write rejects:
			// the failure is logged with its own message and the cancelled switch still
			// resolves (it must not surface as the switch's persistence error).
			let releaseUpdate!: (value: HistoryItem[]) => void
			const updateTaskHistorySpy = vi
				.spyOn(provider, "updateTaskHistory")
				.mockImplementationOnce(
					() =>
						new Promise<HistoryItem[]>((resolve) => {
							releaseUpdate = resolve
						}),
				)
				.mockRejectedValueOnce(new Error("rollback write failed"))
			await provider.addClineToStack(mockTask)

			const controller = new AbortController()
			const switchPromise = provider["handleModeSwitchUnlocked"]("architect", mockTask, controller.signal)

			await vi.waitFor(() => {
				expect(updateTaskHistorySpy).toHaveBeenCalledTimes(1)
			})
			controller.abort()
			releaseUpdate([])
			await expect(switchPromise).resolves.toBeUndefined()

			expect(updateTaskHistorySpy).toHaveBeenCalledTimes(2)
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Failed to roll back mode switch"),
			)
		})

		it("preserves fields persisted during the pending window when rolling back the mode", async () => {
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: "code",
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			const preSwitchItem: HistoryItem = {
				id: "test-task-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				cacheWrites: 0,
				cacheReads: 0,
				totalCost: 0,
			}
			// While the history write is in flight the running task persists other fields
			// of the same item; the store now returns that updated item.
			const updatedItem: HistoryItem = {
				...preSwitchItem,
				mode: "architect",
				tokensIn: 42,
				totalCost: 0.5,
			}
			const storeGet = vi
				.spyOn(provider.taskHistoryStore, "get")
				.mockReturnValueOnce(preSwitchItem)
				.mockReturnValue(updatedItem)

			let releaseUpdate!: (value: HistoryItem[]) => void
			const updateTaskHistorySpy = vi
				.spyOn(provider, "updateTaskHistory")
				.mockImplementationOnce(
					() =>
						new Promise<HistoryItem[]>((resolve) => {
							releaseUpdate = resolve
						}),
				)
				.mockResolvedValueOnce([])
			await provider.addClineToStack(mockTask)

			const controller = new AbortController()
			const switchPromise = provider["handleModeSwitchUnlocked"]("architect", mockTask, controller.signal)

			await vi.waitFor(() => {
				expect(updateTaskHistorySpy).toHaveBeenCalledTimes(1)
			})
			controller.abort()
			releaseUpdate([])
			await expect(switchPromise).resolves.toBeUndefined()

			// The rollback restores only the mode: the fields persisted during the
			// pending window (tokensIn, totalCost) survive the rollback write.
			expect(updateTaskHistorySpy).toHaveBeenCalledTimes(2)
			expect(storeGet).toHaveBeenCalledTimes(2)
			expect(updateTaskHistorySpy).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ id: "test-task-id", mode: "code", tokensIn: 42, totalCost: 0.5 }),
			)
		})

		it("proceeds normally when no mutation signal is provided", async () => {
			// A minimal typed double keeps the test focused on the mode-switch contract.
			// The literal is asserted as Partial<Task> so its private members (_taskMode,
			// saveClineMessages) stay out of the Object.assign intersection type, which
			// would otherwise collapse to never.
			const mockTask = Object.assign(
				{} as Task,
				{
					taskId: "test-task-id",
					taskMode: "code",
					_taskMode: undefined as string | undefined,
					emit: vi.fn(),
					saveClineMessages: vi.fn(),
					clineMessages: [],
					apiConversationHistory: [],
					updateApiConfiguration: vi.fn(),
				} as Partial<Task>,
			)

			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})
			await provider.addClineToStack(mockTask)

			await provider["handleModeSwitchUnlocked"]("architect", mockTask, undefined)

			expect(mockTask.emit).toHaveBeenCalledWith("taskModeSwitched", mockTask.taskId, "architect")
			expect(mockTask["_taskMode"]).toBe("architect")
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")
		})
	})

	describe("createTaskWithHistoryItem", () => {
		it("should restore mode from history item when reopening task", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with saved mode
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
				mode: "architect", // Saved mode
			}

			await provider["setViewStateId"]("stable-test-view")

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode was restored into the view-local pin (no shared global write)
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", "architect")
		})

		it("should use current mode if history item has no saved mode", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Set current mode
			mockContext.globalState.get = vi.fn().mockImplementation((key: string) => {
				if (key === "mode") return "code"
				return undefined
			})

			// Create a history item without saved mode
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
				// No mode field
			}

			// Mock getTaskWithId
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/test/path",
				apiConversationHistoryFilePath: "/test/path/api_history.json",
				uiMessagesFilePath: "/test/path/ui_messages.json",
				apiConversationHistory: [],
			})

			// Mock handleModeSwitch to track calls
			const handleModeSwitchSpy = vi.spyOn(provider, "handleModeSwitch").mockResolvedValue()

			// Initialize task with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode was not changed (should use current mode)
			expect(handleModeSwitchSpy).not.toHaveBeenCalled()
		})
	})

	describe("Task metadata persistence", () => {
		it("should include mode in task metadata when creating history items", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Set current mode
			await provider.setValue("mode", "debug")

			// Create a mock task
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const taskId = (mockTask as any).taskId || "test-task-id"

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: taskId,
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

			// Mock updateTaskHistory to capture the updated history item
			let updatedHistoryItem: any
			vi.spyOn(provider, "updateTaskHistory").mockImplementation((item) => {
				updatedHistoryItem = item
				return Promise.resolve([item])
			})

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Trigger a mode switch
			await provider.handleModeSwitch("debug")

			// Verify mode was included in the updated history item
			expect(updatedHistoryItem).toBeDefined()
			expect(updatedHistoryItem.mode).toBe("debug")
		})
	})

	describe("Integration with new_task tool", () => {
		it("should preserve parent task mode when creating subtasks", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// This test verifies that when using the new_task tool to create a subtask,
			// the parent task's mode is preserved and not changed by the subtask's mode switch

			// Set initial mode to architect
			await provider.setValue("mode", "architect")

			// Create parent task
			const parentTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})

			// Get the actual taskId from the mock
			const parentTaskId = (parentTask as any).taskId || "parent-task-id"

			// Create a simple task history tracking object
			const taskModes: Record<string, string> = {
				[parentTaskId]: "architect", // Parent starts with architect mode
			}

			// Read task metadata from the authoritative store's test double.
			vi.spyOn(provider.taskHistoryStore, "get").mockImplementation((id) => {
				const mode = taskModes[id]
				return mode === undefined
					? undefined
					: {
							id,
							ts: Date.now(),
							task: `Task ${id}`,
							number: 1,
							tokensIn: 0,
							tokensOut: 0,
							totalCost: 0,
							mode,
						}
			})

			// Mock updateTaskHistory to track mode changes
			const updateTaskHistoryMock = vi.spyOn(provider, "updateTaskHistory")
			updateTaskHistoryMock.mockImplementation((item) => {
				// The handleModeSwitch method updates the task history for the current task
				// We should only update the task that matches the item.id
				if (item.id && item.mode !== undefined) {
					taskModes[item.id] = item.mode
				}
				return Promise.resolve([])
			})

			// Add parent task to stack
			await provider.addClineToStack(parentTask)

			// Create a subtask (simulating new_task tool behavior)
			const subtask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
				parentTask: parentTask,
			})
			const subtaskId = (subtask as any).taskId || "subtask-id"

			// Initialize subtask with parent's mode
			taskModes[subtaskId] = "architect"

			// Mock getCurrentTask to return the parent task initially
			const getCurrentTaskMock = vi.spyOn(provider, "getCurrentTask")
			getCurrentTaskMock.mockReturnValue(parentTask as any)

			// Add subtask to stack
			await provider.addClineToStack(subtask)

			// Now mock getCurrentTask to return the subtask (simulating stack behavior)
			getCurrentTaskMock.mockReturnValue(subtask as any)

			// Switch subtask to code mode - this should only affect the subtask
			await provider.handleModeSwitch("code")

			// Verify that the parent task's mode is still architect
			expect(taskModes[parentTaskId]).toBe("architect")

			// Verify the subtask has code mode
			expect(taskModes[subtaskId]).toBe("code")
		})
	})

	describe("Error handling", () => {
		it("should handle errors gracefully when saving mode fails", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task that throws on save
			const mockTask = new Task({
				provider,
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter },
			})
			vi.spyOn(mockTask as any, "saveClineMessages").mockRejectedValue(new Error("Save failed"))

			// Add task to provider stack
			await provider.addClineToStack(mockTask)

			// Register a stable view id so the durable per-view write is persisted
			await provider["setViewStateId"]("stable-test-view")

			// Switch mode - should not throw
			await expect(provider.handleModeSwitch("architect")).resolves.not.toThrow()

			// Verify mode was still updated in durable per-view state
			expect(mockContext.globalState.update).toHaveBeenCalledWith(
				"viewStates",
				expect.objectContaining({
					["stable-test-view"]: expect.objectContaining({ mode: "architect" }),
				}),
			)
		})

		it("should handle null/undefined mode gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with null mode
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
				mode: null as any, // Invalid mode
			}

			// Mock getTaskWithId
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/test/path",
				apiConversationHistoryFilePath: "/test/path/api_history.json",
				uiMessagesFilePath: "/test/path/ui_messages.json",
				apiConversationHistory: [],
			})

			// Mock handleModeSwitch to track calls
			const handleModeSwitchSpy = vi.spyOn(provider, "handleModeSwitch").mockResolvedValue()

			// Initialize task with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify mode switch was not called with null
			expect(handleModeSwitchSpy).not.toHaveBeenCalledWith(null)
		})

		it("should restore API configuration when restoring task from history with mode", async () => {
			// Setup: Configure different API configs for different modes
			const codeApiConfig = { apiProvider: providerIdentifiers.anthropic, anthropicApiKey: "code-key" }
			const architectApiConfig = { apiProvider: providerIdentifiers.openai, openAiApiKey: "architect-key" }

			// Save API configs
			await provider.upsertProviderProfile("code-config", codeApiConfig)
			await provider.upsertProviderProfile("architect-config", architectApiConfig)

			// Get the config IDs
			const codeConfigId = provider.getProviderProfileEntry("code-config")?.id
			const architectConfigId = provider.getProviderProfileEntry("architect-config")?.id

			// Associate configs with modes
			await provider.providerSettingsManager.setModeConfig("code", codeConfigId!)
			await provider.providerSettingsManager.setModeConfig("architect", architectConfigId!)

			// Start in code mode with code config
			await provider.handleModeSwitch("code")

			// Create a history item with architect mode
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
				mode: "architect", // Task was created in architect mode
			}

			// Restore the task from history
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify that history restoration reaches both the view-local pin and public state.
			expect(provider["viewLocalState"].mode).toBe("architect")

			const state = await provider.getState()
			expect(state.mode).toBe("architect")

			// Verify that the API configuration was also restored
			expect(state.currentApiConfigName).toBe("architect-config")
			expect(state.apiConfiguration.apiProvider).toBe("openai")
		})

		it("should handle mode deletion between sessions", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with a mode that no longer exists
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
				mode: "deleted-mode", // Mode that doesn't exist
			}

			// Mock getModeBySlug to return undefined for deleted mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue(undefined)

			// Mock getTaskWithId
			vi.spyOn(provider, "getTaskWithId").mockResolvedValue({
				historyItem,
				taskDirPath: "/test/path",
				apiConversationHistoryFilePath: "/test/path/api_history.json",
				uiMessagesFilePath: "/test/path/ui_messages.json",
				apiConversationHistory: [],
			})

			// Mock handleModeSwitch to track calls
			const handleModeSwitchSpy = vi.spyOn(provider, "handleModeSwitch").mockResolvedValue()

			// Initialize task with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify mode switch was not called with deleted mode
			expect(handleModeSwitchSpy).not.toHaveBeenCalledWith("deleted-mode")
		})
	})

	describe("Concurrent mode switches", () => {
		it("should handle concurrent mode switches on the same task", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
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
			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Register a stable view id so the durable per-view writes are persisted
			await provider["setViewStateId"]("stable-test-view")

			// Clear previous calls to globalState.update
			vi.mocked(mockContext.globalState.update).mockClear()

			// Simulate concurrent mode switches
			const switches = [
				provider.handleModeSwitch("architect"),
				provider.handleModeSwitch("debug"),
				provider.handleModeSwitch("code"),
			]

			await Promise.all(switches)

			// Find the last durable view state update call
			const viewStateCalls = vi
				.mocked(mockContext.globalState.update)
				.mock.calls.filter((call) => call[0] === "viewStates")
			const lastViewStateCall = viewStateCalls[viewStateCalls.length - 1]

			// Verify the last mode switch wins
			expect(lastViewStateCall?.[1]).toMatchObject({
				["stable-test-view"]: { mode: "code" },
			})

			// Verify task history was updated with final mode
			const lastCall = updateTaskHistorySpy.mock.calls[updateTaskHistorySpy.mock.calls.length - 1]
			expect(lastCall[0]).toMatchObject({
				id: mockTask.taskId,
				mode: "code",
			})
		})

		it("should handle mode switches during task save operations", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task with slow save operation
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn().mockImplementation(async () => {
					// Simulate slow save
					await new Promise((resolve) => setTimeout(resolve, 100))
				}),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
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
					mode: "code",
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Start a save operation
			const savePromise = mockTask.saveClineMessages()

			// Switch mode during save
			await provider.handleModeSwitch("architect")

			// Wait for save to complete
			await savePromise

			// Task should have the new mode
			expect(mockTask["_taskMode"]).toBe("architect")
		})
	})

	describe("Mode switch failure scenarios", () => {
		it("should ignore invalid modes", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Register a stable view id so a durable write would be observable
			await provider["setViewStateId"]("stable-test-view")

			// Clear previous calls
			vi.mocked(mockContext.globalState.update).mockClear()

			// Simulate an unknown slug: the module mock resolves nothing for it.
			// (The outer beforeEach restores the mock's default return per test, so
			// this override does not leak into later tests.)
			const { getModeBySlug } = await import("../../../shared/modes")
			// Positive control on the same lookup: a valid slug resolves through it,
			// so the undefined below is the guard's input rather than the double
			// answering every slug with nothing.
			expect(getModeBySlug("architect")).toBeDefined()
			vi.mocked(getModeBySlug).mockReturnValue(undefined)

			// An unknown mode slug is ignored: no durable write and no in-memory change
			await provider.handleModeSwitch("invalid-mode")
			// The guard decided from the lookup itself: it asked for this slug and got
			// nothing back.
			expect(getModeBySlug).toHaveBeenCalledWith("invalid-mode")

			expect(mockContext.globalState.update).not.toHaveBeenCalled()
			expect(mockTask["_taskMode"]).toBe("code")
		})

		it("should handle errors during mode switch gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task that throws on emit only for specific events
			let emitCallCount = 0
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn().mockImplementation((event) => {
					emitCallCount++
					// Only throw on the second emit call (taskModeSwitched event)
					// The first call is for TaskFocused in addClineToStack
					if (emitCallCount === 2 && event === "taskModeSwitched") {
						throw new Error("Emit failed")
					}
				}),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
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

			// Mock console.error to suppress error output
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// Clear previous mock calls to isolate this test
			vi.mocked(mockContext.globalState.update).mockClear()

			// The handleModeSwitch method doesn't catch errors from emit, so it will throw
			// The error is thrown before the task's mode is updated
			await expect(provider.handleModeSwitch("architect")).rejects.toThrow("Emit failed")

			// Since the error is thrown before updating the task's _taskMode,
			// neither the task mode nor global state are updated
			const modeCalls = vi.mocked(mockContext.globalState.update).mock.calls.filter((call) => call[0] === "mode")
			expect(modeCalls.length).toBe(0)

			// The task's mode should NOT have been updated since the error occurred first
			expect(mockTask._taskMode).toBe("code")

			consoleErrorSpy.mockRestore()
		})

		it("should handle updateTaskHistory failures", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a mock task
			const mockTask = {
				taskId: "test-task-id",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add task to provider stack
			await provider.addClineToStack(mockTask as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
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

			// Mock updateTaskHistory to throw error
			vi.spyOn(provider, "updateTaskHistory").mockRejectedValue(new Error("Update failed"))

			// Mock console.error
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			// The updateTaskHistory failure will cause handleModeSwitch to throw
			// This is the actual behavior based on the test failure
			await expect(provider.handleModeSwitch("architect")).rejects.toThrow("Update failed")

			consoleErrorSpy.mockRestore()
		})
	})

	describe("Multiple tasks switching modes simultaneously", () => {
		it("should handle multiple tasks switching modes independently", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create multiple mock tasks
			const task1 = {
				taskId: "task-1",
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			const task2 = {
				taskId: "task-2",
				_taskMode: "architect",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			const task3 = {
				taskId: "task-3",
				_taskMode: "debug",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}

			// Add tasks to provider stack
			await provider.addClineToStack(task1 as any)
			await provider.addClineToStack(task2 as any)
			await provider.addClineToStack(task3 as any)

			// Seed the authoritative file-backed task history.
			await seedTaskHistory([
				{
					id: task1.taskId,
					ts: Date.now(),
					task: "Task 1",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "code",
				},
				{
					id: task2.taskId,
					ts: Date.now(),
					task: "Task 2",
					number: 2,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "architect",
				},
				{
					id: task3.taskId,
					ts: Date.now(),
					task: "Task 3",
					number: 3,
					tokensIn: 0,
					tokensOut: 0,
					cacheWrites: 0,
					cacheReads: 0,
					totalCost: 0,
					mode: "debug",
				},
			])

			// Mock updateTaskHistory
			vi.spyOn(provider, "updateTaskHistory").mockImplementation(() => {
				return Promise.resolve([])
			})

			// Simulate simultaneous mode switches for distinct, explicitly targeted tasks.
			// These lightweight task doubles only implement the members exercised by this test.
			const switch1 = provider.handleModeSwitch("architect", task1 as unknown as Task)
			const switch2 = provider.handleModeSwitch("debug", task2 as unknown as Task)
			const switch3 = provider.handleModeSwitch("code", task3 as unknown as Task)

			await Promise.all([switch1, switch2, switch3])

			// Verify each task was updated with its new mode
			expect(task1._taskMode).toBe("architect")
			expect(task2._taskMode).toBe("debug")
			expect(task3._taskMode).toBe("code")

			// Verify emit was called for each task
			expect(task1.emit).toHaveBeenCalledWith("taskModeSwitched", task1.taskId, "architect")
			expect(task2.emit).toHaveBeenCalledWith("taskModeSwitched", task2.taskId, "debug")
			expect(task3.emit).toHaveBeenCalledWith("taskModeSwitched", task3.taskId, "code")
		})
	})

	describe("Task initialization timing edge cases", () => {
		it("should handle mode restoration during slow task initialization", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create a history item with saved mode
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
				mode: "architect",
			}

			// Mock getTaskWithId to be slow
			vi.spyOn(provider, "getTaskWithId").mockImplementation(async () => {
				await new Promise((resolve) => setTimeout(resolve, 100))
				return {
					historyItem,
					taskDirPath: "/test/path",
					apiConversationHistoryFilePath: "/test/path/api_history.json",
					uiMessagesFilePath: "/test/path/ui_messages.json",
					apiConversationHistory: [],
				}
			})

			// Clear any previous calls
			vi.clearAllMocks()

			// Deterministically wait for the restore's early durable mode write: await the
			// write itself (delegating to the real implementation) instead of guessing a
			// timer, so the mid-init switch is issued only after the restore's early write.
			const originalSaveViewState = provider.saveViewState.bind(provider)
			const earlyModeWriteSettled = new Promise<void>((resolve) => {
				vi.spyOn(provider, "saveViewState").mockImplementation(async (key, value) => {
					await originalSaveViewState(key, value)
					if (key === "mode") {
						resolve()
					}
				})
			})

			// Start initialization
			const initPromise = provider.createTaskWithHistoryItem(historyItem)
			// Latch the initialization state without awaiting it: the switch below is
			// only a mid-restore race if the restore has not settled yet.
			let initSettled = false
			void initPromise.then(() => {
				initSettled = true
			})

			// In production the user's switch is issued after the restore's early write, and
			// both durable writes then land in that order, so the mid-init switch wins.
			await earlyModeWriteSettled

			// Try to switch mode during initialization
			const switchPromise = provider.handleModeSwitch("code")
			// Issued while the history restoration is still pending: only the early
			// durable write had settled, so the outcome below is a race the restore
			// lost rather than a value the restore never saw.
			expect(initSettled).toBe(false)
			await switchPromise

			// Wait for initialization to complete
			await initPromise

			// Both mutations now land in the view-local buffer. The history restore runs
			// early (before the slow getTaskWithId), so the mid-init switch to "code" wins.
			expect(provider["viewLocalState"].mode).toBe("code")
		})

		it("should handle rapid task switches during mode changes", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Create multiple tasks
			const tasks = Array.from({ length: 5 }, (_, i) => ({
				taskId: `task-${i}`,
				_taskMode: "code",
				emit: vi.fn(),
				saveClineMessages: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				updateApiConfiguration: vi.fn(),
			}))

			// Add all tasks to provider
			for (const task of tasks) {
				await provider.addClineToStack(task as any)
			}

			// Mock getCurrentTask
			const getCurrentTaskSpy = vi.spyOn(provider, "getCurrentTask")

			// Rapidly switch between tasks and modes
			const switches: Promise<void>[] = []
			tasks.forEach((task, index) => {
				getCurrentTaskSpy.mockReturnValue(task as any)
				const mode = ["architect", "debug", "code"][index % 3]
				switches.push(provider.handleModeSwitch(mode as any))
			})

			await Promise.all(switches)

			// Each task should have been updated
			tasks.forEach((task) => {
				expect(task.emit).toHaveBeenCalled()
			})
		})
	})

	describe("persisted view state keys", () => {
		it("does not resolve a view id that names an Object.prototype key through the chain", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Seed through the durable write path so later writes land in the same
			// backing map the assertions read: a frozen get() literal would make every
			// post-write assertion read the seed no matter what the provider wrote.
			await provider.contextProxy.setValue("viewStates", { "stable-test-view": { mode: "architect" } })

			// Give the registration an entry to re-key. A mode saved while the view still holds its
			// temporary pre-launch id is durable under that id, so the registration below has to move
			// it. Without such an entry the rekey returns before it ever looks at the destination, and
			// the assertions below could not catch a registration that dropped the temporary entry.
			await provider.saveViewState("mode", "debug")

			const states = provider["getPersistedViewStates"]({ fresh: true })
			expect(Object.getPrototypeOf(states)).toBeNull()
			// A view id such as "constructor" must read as an absent entry, not as the
			// inherited Object function, otherwise the rekey deletes the temporary entry
			// and never writes it under the stable key.
			expect(states["constructor"]).toBeUndefined()
			expect(states["stable-test-view"]).toEqual({ mode: "architect" })
			// The entry the registration is about to re-key, held under this instance's temporary id.
			expect(states[provider["viewId"]]).toMatchObject({ mode: "debug" })

			// Registering such an id must not make an inherited member look like a persisted entry:
			// the destination still reads as absent, so the rekey moves this view's temporary entry
			// onto the registered id instead of dropping it.
			await provider["setViewStateId"]("constructor")
			const registered = provider["getPersistedViewStates"]({ fresh: true })
			expect(registered["constructor"]).toMatchObject({ mode: "debug" })
			expect(registered["stable-test-view"]).toEqual({ mode: "architect" })
			// The temporary entry is gone rather than left orphaned beside the new one.
			expect(registered[provider["viewId"]]).toBeUndefined()
		})

		it("drops a persisted entry whose fields hydration cannot use", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// A crafted globalState can hold any JSON shape despite the declared type - a numeric
			// profile name or a bare string entry are what a corrupted or third-party-written
			// store carries. Asserted through the same durable backing map the ordinary reads use.
			const crafted = {
				"stable-test-view": { mode: "architect" },
				"bad-field-view": { currentApiConfigName: 42 },
				"not-an-object-view": "architect",
			} as unknown as RooCodeSettings["viewStates"]
			await provider.contextProxy.setValue("viewStates", crafted)

			const states = provider["getPersistedViewStates"]({ fresh: true })

			expect(states["stable-test-view"]).toEqual({ mode: "architect" })
			// An object-only check let { currentApiConfigName: 42 } through hydration, where getState
			// reported 42 as a profile name. The schema the settings layer already applies to
			// viewStates drops it here instead, together with the entry that is not an object.
			expect(states["bad-field-view"]).toBeUndefined()
			expect(states["not-an-object-view"]).toBeUndefined()
			expect(Object.keys(states)).toEqual(["stable-test-view"])
		})

		it("does not load a temporary-id entry that an earlier session wrote", async () => {
			// Temporary names restart from 0 on every host start, so storage can still hold
			// an entry under this instance's name from a previous session. Seed the entry
			// through the ContextProxy before the provider is constructed so the ordinary
			// loadViewState read (which goes through the proxy cache) actually sees it.
			const tempId = `sidebar-${ClineProvider["nextViewId"]}`
			const proxy = new ContextProxy(mockContext)
			await proxy.setValue("viewStates", {
				[tempId]: { mode: "architect", currentApiConfigName: "stale-profile" },
			})

			const fresh = new ClineProvider(mockContext, mockOutputChannel, "sidebar", proxy, new WebviewFocusTracker())
			try {
				expect(fresh.viewId).toBe(tempId)

				// Await the load itself instead of a fixed timer: the negative
				// assertion must run after the load has definitely finished.
				await fresh["loadViewState"]()

				// The unowned temporary-id entry must not be adopted...
				expect(fresh["viewLocalState"]).toStrictEqual({})

				// ...and the shared values still win, so the stale entry cannot reach getState().
				const state = await fresh.getState()
				expect(state.mode).toBe("code")
				expect(state.currentApiConfigName).not.toBe("stale-profile")
			} finally {
				await fresh.dispose()
			}
		})

		it("does not merge a stale temporary-id entry into this instance's first durable write", async () => {
			// A first write under an unowned temporary id claims the slot: fields left by an
			// earlier session under the same name must not be adopted (and later re-keyed to
			// the stable id) by merging into the colliding entry.
			const tempId = `sidebar-${ClineProvider["nextViewId"]}`
			const proxy = new ContextProxy(mockContext)
			await proxy.setValue("viewStates", { [tempId]: { currentApiConfigName: "old-profile", updatedAt: 1 } })

			const fresh = new ClineProvider(mockContext, mockOutputChannel, "sidebar", proxy, new WebviewFocusTracker())
			try {
				expect(fresh.viewId).toBe(tempId)

				await fresh.saveViewState("mode", "code")

				const states = fresh["getPersistedViewStates"]({ fresh: true })
				expect(states[tempId]).toEqual({ mode: "code", updatedAt: expect.any(Number) })
				expect(fresh["viewLocalState"].currentApiConfigName).toBeUndefined()
			} finally {
				await fresh.dispose()
			}
		})

		it("does not mark the temporary id as authored when the durable write fails", async () => {
			// Authorship must be recorded only after the write lands: a failed persistence
			// that still marked the id owned would let a later load adopt an entry that was
			// never actually stored.
			const tempId = `sidebar-${ClineProvider["nextViewId"]}`
			const proxy = new ContextProxy(mockContext)
			const fresh = new ClineProvider(mockContext, mockOutputChannel, "sidebar", proxy, new WebviewFocusTracker())
			// Captured before the try below so its finally block can put the mock back.
			const originalUpdate = mockContext.globalState.update
			try {
				expect(fresh.viewId).toBe(tempId)

				mockContext.globalState.update = vi.fn().mockImplementation((key: string, _value: unknown) => {
					if (key === "viewStates") {
						return Promise.reject(new Error("storage unavailable"))
					}
					return Promise.resolve()
				})

				await expect(fresh.saveViewState("mode", "code")).rejects.toThrow("storage unavailable")
				expect(fresh["wroteUnderTemporaryViewStateId"]).toBe(false)
			} finally {
				// Restored first: dispose below writes globalState, and the rejecting
				// mock would make that teardown reject and swallow the assertion failure.
				mockContext.globalState.update = originalUpdate
				await fresh.dispose()
			}
		})

		it("does not adopt an entry under the temporary name that this instance never wrote", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Temporary ids restart from 0 on every host start, so the same name can
			// belong to a different session. An entry this instance never wrote must not
			// be adopted as this view's state.
			// Seed through the durable write path so the assertions below read the
			// same backing map a re-key adoption would write to: a frozen get()
			// literal made the negative assertion unable to fail.
			await provider.contextProxy.setValue("viewStates", { [provider.viewId]: { mode: "architect" } })

			await provider["setViewStateId"]("stable-test-view")

			const states = provider["getPersistedViewStates"]({ fresh: true })
			expect(states[provider.viewId]).toEqual({ mode: "architect" })
			expect(states["stable-test-view"]).toBeUndefined()
		})
	})

	describe("setViewStateId input validation", () => {
		it("ignores a non-string viewStateId from a crafted message", async () => {
			const before = provider["viewStateId"]
			// A crafted postMessage can carry any JSON value despite the declared type.
			await provider.setViewStateId(42 as unknown as string)
			expect(provider["viewStateId"]).toBe(before)
		})

		it("ignores an oversized viewStateId", async () => {
			const before = provider["viewStateId"]
			await provider.setViewStateId("x".repeat(200))
			expect(provider["viewStateId"]).toBe(before)
		})

		it("refuses a viewStateId already claimed by another live view", async () => {
			const other = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				await other.setViewStateId("claimed-by-other-view")
				await provider.setViewStateId("claimed-by-other-view")
				expect(provider["viewStateId"]).not.toBe("claimed-by-other-view")
				expect(other["viewStateId"]).toBe("claimed-by-other-view")
			} finally {
				await other.dispose()
			}
		})
	})
})
