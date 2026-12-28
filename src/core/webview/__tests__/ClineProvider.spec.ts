vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))
import { replaceProviderSettings } from "../../../test-utils/providerSettings"
import { flushMacrotasks } from "../../../test-utils/timers"
// pnpm --filter roo-cline test core/webview/__tests__/ClineProvider.spec.ts

import fsPromises from "fs/promises"
import * as path from "path"
import { ZodError } from "zod"
import { TaskRegistry } from "../../task/TaskRegistry"

import Anthropic from "@anthropic-ai/sdk"
import * as vscode from "vscode"
import axios from "axios"
import pWaitFor from "p-wait-for"

import {
	type HistoryItem,
	type ProviderSettingsEntry,
	type ProviderSettings,
	type ClineMessage,
	type ExtensionMessage,
	type ExtensionState,
	type RooCodeSettings,
	type WebviewMessage,
	ORGANIZATION_ALLOW_ALL,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	DEFAULT_DIFF_FUZZY_THRESHOLD,
	DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED,
	DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
	DEFAULT_WRITE_DELAY_MS,
	providerIdentifiers,
	RooCodeEventName,
	openAiModelInfoSaneDefaults,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { defaultModeSlug } from "../../../shared/modes"
import { joinSegments } from "../../../shared/mentionSegments"
import type { MentionSegment } from "@roo-code/types"
import { experimentDefault } from "../../../shared/experiments"
import { setTtsEnabled } from "../../../utils/tts"
import { makeUri, makeWorkspaceConfiguration } from "../../../test-utils/vscode"
import {
	ContextProxy,
	ProviderSettingsConflictError,
	ProviderSettingsResetCleanupError,
} from "../../config/ContextProxy"
import { ProviderRevisionReadError } from "../../config/providerSettingsLock"
import { LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../../config/activeProviderSettings"
import { ProviderSettingsManager } from "../../config/ProviderSettingsManager"
import { importSettingsFromPath } from "../../config/importExport"
import { WorkspaceIndexingEnablementManager } from "../../../services/code-index/workspace-indexing-enablement-manager"
import { Task, TaskOptions } from "../../task/Task"
import { safeWriteJson } from "../../../utils/safeWriteJson"

import { checkAutoApproval } from "../../auto-approval"
import { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"
import { Terminal } from "../../../integrations/terminal/Terminal"
import { MessageManager } from "../../message-manager"
import { forceFullModelDetailsLoad, hasLoadedFullDetails } from "../../../api/providers/fetchers/lmstudio"
import { makeCompositeDisposable, makeEventEmitter } from "../../../test-utils/vscode"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { resolveChatProvider } from "../../../activate/resolveChatProvider"
import { t } from "../../../i18n"

// Mock setup must come before imports.
vi.mock("../../prompts/sections/custom-instructions")

vi.mock("p-wait-for", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs/promises")>()
	const mocked = {
		mkdir: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		readFile: vi.fn().mockResolvedValue(""),
		unlink: vi.fn().mockResolvedValue(undefined),
		rmdir: vi.fn().mockResolvedValue(undefined),
	}

	return {
		...actual,
		...mocked,
		default: {
			...actual,
			...mocked,
		},
	}
})

vi.mock("axios", async (importOriginal) => ({
	default: {
		isAxiosError: (await importOriginal<typeof import("axios")>()).default.isAxiosError,
		get: vi.fn().mockResolvedValue({ data: { data: [] } }),
		post: vi.fn(),
	},
	get: vi.fn().mockResolvedValue({ data: { data: [] } }),
	post: vi.fn(),
}))

vi.mock("../../../utils/safeWriteJson")

vi.mock("../../../utils/path", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/path")>()
	return {
		...actual,
		getWorkspacePath: vi.fn().mockReturnValue(""),
	}
})

vi.mock("../../../utils/storage", () => ({
	getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
	// Deletion resolves the tasks directory before it removes a history
	// file, so the harness must provide the passthrough base path.
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
}))

vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
	CallToolResultSchema: {},
	ListResourcesResultSchema: {},
	ListResourceTemplatesResultSchema: {},
	ListToolsResultSchema: {},
	ReadResourceResultSchema: {},
	ErrorCode: {
		InvalidRequest: "InvalidRequest",
		MethodNotFound: "MethodNotFound",
		InternalError: "InternalError",
	},
	McpError: class McpError extends Error {
		code: string
		constructor(code: string, message: string) {
			super(message)
			this.code = code
			this.name = "McpError"
		}
	},
}))

// Remove duplicate mock - it's already defined below.

const mockAddCustomInstructions = vi.fn().mockResolvedValue("Combined instructions")

;(vi.mocked(await import("../../prompts/sections/custom-instructions")) as any).addCustomInstructions =
	mockAddCustomInstructions

vi.mock("delay", () => {
	const delayFn = (_ms: number) => Promise.resolve()
	delayFn.createDelay = () => delayFn
	delayFn.reject = () => Promise.reject(new Error("Delay rejected"))
	delayFn.range = () => Promise.resolve()
	return { default: delayFn }
})

// MCP-related modules are mocked once above (lines 87-109).

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: vi.fn().mockImplementation(function () {
		return {
			connect: vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined),
			listTools: vi.fn().mockResolvedValue({ tools: [] }),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
		}
	}),
}))

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
	StdioClientTransport: vi.fn().mockImplementation(function () {
		return {
			connect: vi.fn().mockResolvedValue(undefined),
			close: vi.fn().mockResolvedValue(undefined),
		}
	}),
}))

vi.mock("vscode", () => ({
	ExtensionContext: vi.fn(),
	OutputChannel: vi.fn(),
	WebviewView: vi.fn(),
	RelativePattern: class RelativePattern {},
	Disposable: { from: (...subscriptions: vscode.Disposable[]) => makeCompositeDisposable(...subscriptions) },
	EventEmitter: vi.fn().mockImplementation(function () {
		return {
			event: vi.fn(),
			fire: vi.fn(),
			dispose: vi.fn(),
		}
	}),
	Uri: {
		joinPath: vi.fn(),
		file: vi.fn(),
	},
	CodeActionKind: {
		QuickFix: { value: "quickfix" },
		RefactorRewrite: { value: "refactor.rewrite" },
	},
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	ViewColumn: { Active: -1 },
	commands: {
		getCommands: vi.fn().mockResolvedValue([]),
		executeCommand: vi.fn().mockResolvedValue(undefined),
	},
	window: {
		createWebviewPanel: vi.fn(),
		showInformationMessage: vi.fn(),
		showWarningMessage: vi.fn().mockResolvedValue(undefined),
		showErrorMessage: vi.fn(),
		createTextEditorDecorationType: vi.fn(() => ({ dispose: vi.fn() })),
		showSaveDialog: vi.fn(),
		showOpenDialog: vi.fn(),
		activeTextEditor: undefined,
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
		createFileSystemWatcher: vi.fn(() => ({
			onDidCreate: vi.fn(),
			onDidChange: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		})),
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue([]),
			update: vi.fn(),
		}),
		getWorkspaceFolder: vi.fn(),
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

vi.mock("../../../utils/tts", () => ({
	playTts: vi.fn().mockResolvedValue(undefined),
	setTtsEnabled: vi.fn(),
	setTtsSpeed: vi.fn(),
	stopTts: vi.fn(),
}))

vi.mock("../../../integrations/misc/open-file", () => ({
	openFile: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../integrations/misc/image-handler", () => ({
	openImage: vi.fn().mockResolvedValue(undefined),
	saveImage: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../mentions", () => ({
	openMention: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../utils/export", () => ({
	resolveDefaultSaveUri: vi.fn().mockResolvedValue({ fsPath: "/test/default-export.yaml" }),
	saveLastExportPath: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../integrations/openai-codex/oauth", () => ({
	openAiCodexOAuthManager: {
		getAccessToken: vi.fn(),
		getAccountId: vi.fn(),
	},
}))

vi.mock("../../../integrations/openai-codex/rate-limits", () => ({
	fetchOpenAiCodexRateLimitInfo: vi.fn(),
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn(),
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockImplementation(async () => "mocked system prompt"),
	codeMode: "code",
}))

vi.mock("../../../integrations/workspace/WorkspaceTracker", () => {
	return {
		default: vi.fn().mockImplementation(function () {
			return {
				initializeFilePaths: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
			}
		}),
	}
})

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function (options: TaskOptions) {
		return {
			api: undefined,
			abortTask: vi.fn(),
			requestAbort: vi.fn<Task["requestAbort"]>(),
			run: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
			handleWebviewAskResponse: vi.fn(),
			clineMessages: [],
			apiConversationHistory: [],
			overwriteClineMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
			getTaskNumber: vi.fn().mockReturnValue(0),
			setTaskNumber: vi.fn(),
			setParentTask: vi.fn(),
			setRootTask: vi.fn(),
			setTaskApiConfigName: vi.fn(),
			taskId: options?.taskId || options?.historyItem?.id || "test-task-id",
			emit: vi.fn(),
		}
	}),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockImplementation(async (_filePath: string) => {
		const content = "const x = 1;\nconst y = 2;\nconst z = 3;"
		const lines = content.split("\n")
		return lines.map((line, index) => `${index + 1} | ${line}`).join("\n")
	}),
}))

vi.mock("../../../api/providers/fetchers/lmstudio", () => ({
	hasLoadedFullDetails: vi.fn().mockReturnValue(false),
	forceFullModelDetailsLoad: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../services/zoo-code-auth", () => ({
	getZooCodeBaseUrl: vi.fn(() => "https://www.zoocode.dev"),
	getCachedZooCodeToken: vi.fn(),
	hasManagedZooCodeSession: vi.fn().mockResolvedValue(true),
	handleAuthCallback: vi.fn(),
	setZooCodeUserInfo: vi.fn(),
	disconnectZooCode: vi.fn(),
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
		{
			slug: "ask",
			name: "Ask Mode",
			roleDefinition: "You are a helpful assistant",
			groups: ["read"],
		},
	],
	getModeBySlug: vi.fn().mockReturnValue({
		slug: "code",
		name: "Code Mode",
		roleDefinition: "You are a code assistant",
		groups: ["read", "edit"],
	}),
	getGroupName: vi.fn().mockImplementation((group: string) => {
		// Return appropriate group names for different tool groups
		switch (group) {
			case "read":
				return "Read Tools"
			case "edit":
				return "Edit Tools"
			case "mcp":
				return "MCP Tools"
			default:
				return "General Tools"
		}
	}),
	defaultModeSlug: "code",
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockResolvedValue("mocked system prompt"),
	codeMode: "code",
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({
			id: "claude-3-sonnet",
		}),
	}),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockImplementation(async (_filePath: string) => {
		const content = "const x = 1;\nconst y = 2;\nconst z = 3;"
		const lines = content.split("\n")
		return lines.map((line, index) => `${index + 1} | ${line}`).join("\n")
	}),
}))

vi.mock("../../../api/providers/fetchers/modelCache", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../api/providers/fetchers/modelCache")>()),
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
}))

vi.mock("../diff/strategies/multi-search-replace", () => ({
	MultiSearchReplaceDiffStrategy: vi.fn().mockImplementation(function () {
		return {
			getToolDescription: () => "test",
			getName: () => "test-strategy",
			applyDiff: vi.fn(),
		}
	}),
}))

const cloudGetAllowList = vi.hoisted(() => vi.fn().mockResolvedValue({ allowAll: true, providers: {} }))

vi.mock("@roo-code/cloud", () => ({
	CloudService: {
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return {
				isAuthenticated: vi.fn().mockReturnValue(false),
				getAllowList: cloudGetAllowList,
				login: vi.fn().mockResolvedValue(undefined),
				logout: vi.fn().mockResolvedValue(undefined),
				off: vi.fn(),
			}
		},
	},
	getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}))

afterAll(() => {
	vi.restoreAllMocks()
})

// Matches a non-empty segment list that holds only generated text.
const noUserSegments = {
	asymmetricMatch: (value: unknown) =>
		Array.isArray(value) && value.length > 0 && value.every((segment) => segment?.source === "generated"),
	toString: () => "onlyGeneratedSegments",
}

// The text equals the joined parts, and only the typed input is a user part.
// The generated context holds a mention and stays generated.
function expectMixedPayload(call: unknown[], context: string, sources: MentionSegment["source"][]) {
	const [text, , , options] = call as [string, unknown, unknown, { segments: MentionSegment[] }]
	const { segments } = options
	expect(joinSegments(segments)).toBe(text)
	expect(segments.map((s) => s.source)).toEqual(sources)
	expect(segments.filter((s) => s.source === "user")).toEqual([{ text: "@/allowed", source: "user" }])
	expect(segments.filter((s) => s.source === "generated").some((s) => s.text.includes(context))).toBe(true)
	expect(segments.filter((s) => s.source === "user").some((s) => s.text.includes("@/generated"))).toBe(false)
}

describe("ClineProvider", () => {
	beforeAll(() => {
		vi.mocked(Task).mockImplementation(function (options: any) {
			const task: any = {
				api: undefined,
				abortTask: vi.fn(),
				requestAbort: vi.fn<Task["requestAbort"]>(),
				run: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn().mockResolvedValue(undefined),
				handleWebviewAskResponse: vi.fn(),
				clineMessages: [],
				apiConversationHistory: [],
				overwriteClineMessages: vi.fn(),
				overwriteApiConversationHistory: vi.fn(),
				getTaskNumber: vi.fn().mockReturnValue(0),
				setTaskNumber: vi.fn(),
				setParentTask: vi.fn(),
				setRootTask: vi.fn(),
				setTaskApiConfigName: vi.fn(),
				taskId: options?.taskId || options?.historyItem?.id || "test-task-id",
				emit: vi.fn(),
			}

			Object.defineProperty(task, "messageManager", {
				get: () => new MessageManager(task),
			})

			return task
		})
	})

	let defaultTaskOptions: TaskOptions

	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: any
	let mockPostMessage: any
	let updateGlobalStateSpy: any

	beforeEach(async () => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const globalState: Record<string, string | undefined> = {
			mode: "architect",
			currentApiConfigName: "current-config",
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

		// Mock CustomModesManager
		const mockCustomModesManager = {
			updateCustomMode: vi.fn().mockResolvedValue(undefined),
			getCustomModes: vi.fn().mockResolvedValue([]),
			resetCustomModes: vi.fn().mockResolvedValue(undefined),
			clearCache: vi.fn(),
			dispose: vi.fn(),
		}

		// Mock output channel
		mockOutputChannel = {
			show: vi.fn(),
			appendLine: vi.fn(),
			clear: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		// Mock webview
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
			show: vi.fn(),
			onDidDispose: vi.fn().mockImplementation(() => {
				return { dispose: vi.fn() }
			}),
			onDidChangeVisibility: vi.fn().mockImplementation(() => {
				return { dispose: vi.fn() }
			}),
		}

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

		defaultTaskOptions = {
			provider,
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
			},
		}

		// @ts-ignore - Access private property for testing
		updateGlobalStateSpy = vi.spyOn(provider.contextProxy, "setValue")

		// @ts-ignore - Accessing private property for testing.
		provider.customModesManager = mockCustomModesManager

		// Mock getMcpHub method for generateSystemPrompt
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	test("exposes only the explicitly associated workspace without a fallback", () => {
		provider["currentWorkspacePath"] = "/workspace-a"
		expect(provider.workspacePath).toBe("/workspace-a")
		provider["currentWorkspacePath"] = "/workspace-b"
		expect(provider.workspacePath).toBe("/workspace-b")
		provider["currentWorkspacePath"] = undefined
		expect(provider.workspacePath).toBeUndefined()
	})

	test("constructor initializes correctly", () => {
		expect(provider).toBeInstanceOf(ClineProvider)
		// Since getVisibleInstance returns the last instance where view.visible is true
		// @ts-ignore - accessing private property for testing
		provider.view = mockWebviewView
		expect(ClineProvider.getVisibleInstance()).toBe(provider)
	})

	test("reports an unresolved webview as not visible", () => {
		expect(provider.isViewVisible).toBe(false)
	})

	describe("manual context condensation", () => {
		beforeEach(async () => {
			vi.spyOn(await import("../../../i18n"), "t").mockImplementation((key) => key)
		})

		afterEach(() => {
			vi.mocked(t).mockRestore()
		})
		// A partial Task double: condenseTaskContext reads only taskId, abort, abandoned, and condenseContext.
		const registerTask = (
			condenseContext: () => Promise<void>,
			state: { abort?: boolean; abandoned?: boolean } = {},
		) => {
			const task = { taskId: "selected-task", abandoned: false, abort: false, condenseContext, ...state }
			Object.assign(provider, { taskRegistry: new TaskRegistry() })
			provider["taskRegistry"].push(task as unknown as Task)
			return task
		}
		const expectResponse = (postMessage: ReturnType<typeof vi.spyOn>, taskId: string) =>
			expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "condenseTaskContextResponse", text: taskId })

		it("responds and reports an unavailable task", async () => {
			const postMessage = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			Object.assign(provider, { taskRegistry: new TaskRegistry() })

			await provider.condenseTaskContext("missing-task")

			expectResponse(postMessage, "missing-task")
			expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
				"common:errors.condense_task_unavailable",
			)
		})

		it.each([new Error("summary request exploded"), "provider unavailable"])(
			"responds and reports an unexpected throw: %s",
			async (error) => {
				const postMessage = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
				registerTask(vi.fn().mockRejectedValue(error))

				await provider.condenseTaskContext("selected-task")

				expectResponse(postMessage, "selected-task")
				expect(t).toHaveBeenCalledWith("common:errors.condense_failed_with_reason", {
					reason: error instanceof Error ? error.message : error,
				})
				expect(vscode.window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
					"common:errors.condense_failed_with_reason",
				)
			},
		)

		it.each(["success", "expected rejection"])("responds without a duplicate popup after %s", async (outcome) => {
			const postMessage = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			const reported = vi.fn()
			const condenseContext = vi.fn(async () => {
				reported(outcome === "success" ? "condense_context" : "condense_context_error")
			})
			registerTask(condenseContext)

			await provider.condenseTaskContext("selected-task")

			expect(reported).toHaveBeenCalledExactlyOnceWith(
				outcome === "success" ? "condense_context" : "condense_context_error",
			)
			expect(condenseContext).toHaveBeenCalledOnce()
			expectResponse(postMessage, "selected-task")
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
		})

		it.each(["abort", "abandoned"] as const)("ends the wait without a popup after %s", async (state) => {
			const postMessage = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			const task = registerTask(vi.fn())
			task.condenseContext = vi.fn(async () => {
				task[state] = true
				throw new Error("task selected-task aborted")
			})

			await provider.condenseTaskContext("selected-task")

			expectResponse(postMessage, "selected-task")
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
		})

		it("posts the response only after condensation settles", async () => {
			const postMessage = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			let settle: () => void = () => {}
			registerTask(() => new Promise<void>((resolve) => (settle = resolve)))

			const pending = provider.condenseTaskContext("selected-task")
			await Promise.resolve()
			expect(postMessage).not.toHaveBeenCalled()

			settle()
			await pending
			expectResponse(postMessage, "selected-task")
		})

		it("does not reject when the final response cannot be posted", async () => {
			vi.spyOn(provider, "postMessageToWebview").mockRejectedValue(new Error("webview disposed"))
			registerTask(vi.fn().mockResolvedValue(undefined))

			await expect(provider.condenseTaskContext("selected-task")).resolves.toBeUndefined()
		})
	})

	describe("instance registry", () => {
		let originalInstances: Set<ClineProvider>

		beforeEach(() => {
			originalInstances = ClineProvider["activeInstances"]
			ClineProvider["activeInstances"] = new Set()
		})

		afterEach(() => {
			ClineProvider["activeInstances"] = originalInstances
		})

		const newProvider = () =>
			new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				provider.webviewFocusTracker,
			)

		it("lists a provider from the moment it is constructed, so extension-wide broadcasts reach it", () => {
			const created = newProvider()
			expect(ClineProvider.getAllInstances()).toEqual([created])
		})

		it("lists every provider that is open, in the sidebar or an editor tab", () => {
			const first = newProvider()
			const second = newProvider()
			expect(ClineProvider.getAllInstances()).toEqual([first, second])
		})

		it("stops listing a provider once it is disposed, so broadcasts do not reach a closed view", async () => {
			const kept = newProvider()
			const closed = newProvider()

			await closed.dispose()

			expect(ClineProvider.getAllInstances()).toEqual([kept])
		})
	})

	describe("Add to Context destination", () => {
		let originalInstances: Set<ClineProvider>
		let tabProvider: ClineProvider
		let sidebar: ReturnType<typeof createView>
		let tab: ReturnType<typeof createView>
		let panel: vscode.WebviewPanel
		let panelState: vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>

		function createView() {
			const messages = makeEventEmitter<WebviewMessage>()
			const visibility = makeEventEmitter<void>()
			const disposed = makeEventEmitter<void>()
			const postMessage = vi.fn<(message: ExtensionMessage) => Promise<boolean>>().mockResolvedValue(true)
			const view: vscode.WebviewView = {
				viewType: ClineProvider.sideBarId,
				visible: true,
				webview: {
					html: "",
					options: {},
					cspSource: "vscode-webview://test-csp-source",
					asWebviewUri: (uri) => uri,
					postMessage,
					onDidReceiveMessage: messages.event,
				},
				onDidChangeVisibility: visibility.event,
				onDidDispose: disposed.event,
				show: vi.fn(),
			}
			return { view, messages, visibility, disposed, postMessage }
		}

		beforeEach(async () => {
			originalInstances = ClineProvider["activeInstances"]
			ClineProvider["activeInstances"] = new Set([provider])
			tabProvider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				provider.webviewFocusTracker,
			)
			sidebar = createView()
			tab = createView()
			panelState = makeEventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>()
			panel = {
				viewType: ClineProvider.tabPanelId,
				title: "Zoo Code",
				viewColumn: undefined,
				webview: tab.view.webview,
				options: {},
				active: false,
				visible: true,
				onDidChangeViewState: panelState.event,
				onDidDispose: tab.disposed.event,
				reveal: vi.fn(),
				dispose: vi.fn(),
			}
			await provider.resolveWebviewView(sidebar.view)
			await tabProvider.resolveWebviewView(panel)
			sidebar.postMessage.mockClear()
			tab.postMessage.mockClear()
		})

		afterEach(async () => {
			await provider.dispose()
			await tabProvider.dispose()
			ClineProvider["activeInstances"] = originalInstances
		})

		const addSelection = async () => {
			const target = await resolveChatProvider(provider.webviewFocusTracker)
			await target?.handleCodeAction("addToContext", "ADD_TO_CONTEXT", { selectedText: "selected code" })
		}

		test("reports current visibility independently of panel activation", () => {
			expect(provider.isViewVisible).toBe(true)
			expect(tabProvider.isViewVisible).toBe(true)
			expect(panel.active).toBe(false)
			Object.defineProperty(sidebar.view, "visible", { value: false, configurable: true })
			Object.defineProperty(panel, "visible", { value: false, configurable: true })
			expect(provider.isViewVisible).toBe(false)
			expect(tabProvider.isViewVisible).toBe(false)
			Object.defineProperty(sidebar.view, "visible", { value: true, configurable: true })
			Object.defineProperty(panel, "visible", { value: true, configurable: true })
			expect(provider.isViewVisible).toBe(true)
			expect(tabProvider.isViewVisible).toBe(true)
		})

		test("follows chat focus rather than registration order after returning to the source editor", async () => {
			sidebar.messages.fire({ type: "webviewDidFocus" })
			// Both views stay visible while the source editor has focus.
			expect(ClineProvider.getVisibleInstance()).toBe(tabProvider)
			await addSelection()
			expect(sidebar.postMessage).toHaveBeenCalledWith({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: expect.stringContaining("selected code"),
				// Generated context has no user segment.
				segments: noUserSegments,
			})
			expect(sidebar.postMessage).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
			expect(tab.postMessage).not.toHaveBeenCalled()

			sidebar.postMessage.mockClear()
			tab.messages.fire({ type: "webviewDidFocus" })
			await addSelection()
			expect(tab.postMessage).toHaveBeenCalledTimes(2)
			expect(sidebar.postMessage).not.toHaveBeenCalled()
		})

		test("remembers explicit chat focus after panel deactivation and background visibility events", async () => {
			tab.messages.fire({ type: "webviewDidFocus" })
			Object.defineProperty(panel, "active", { value: false, configurable: true })
			panelState.fire({ webviewPanel: panel })
			sidebar.visibility.fire()
			sidebar.postMessage.mockClear()
			tab.postMessage.mockClear()
			await addSelection()
			expect(tab.postMessage).toHaveBeenCalledTimes(2)
			expect(sidebar.postMessage).not.toHaveBeenCalled()
		})

		test.each([
			{ change: "activation", property: "active", value: true },
			{ change: "visibility", property: "visible", value: false },
			{ change: "position", property: "viewColumn", value: 2 },
		])("panel $change does not overwrite a more recent sidebar interaction", async ({ property, value }) => {
			Object.defineProperty(panel, "active", { value: property !== "active", configurable: true })
			tab.messages.fire({ type: "webviewDidFocus" })
			sidebar.messages.fire({ type: "webviewDidFocus" })
			Object.defineProperty(panel, property, { value, configurable: true })
			panelState.fire({ webviewPanel: panel })
			expect(provider.webviewFocusTracker.getLastActiveProvider()).toBe(provider)

			sidebar.postMessage.mockClear()
			tab.postMessage.mockClear()
			await addSelection()
			expect(sidebar.postMessage).toHaveBeenCalledTimes(2)
			expect(tab.postMessage).not.toHaveBeenCalled()
		})

		it.each([
			{
				message: {
					type: "diagnosticsResponse",
					requestId: "request-1",
					diagnostics: { capturedAt: "2026-11-01T00:00:00.000Z" },
				},
				routed: true,
			},
			{
				message: { type: "diagnosticsResponse", diagnostics: { capturedAt: "2026-11-01T00:00:00.000Z" } },
				routed: false,
			},
			{ message: { type: "themeFixtureProbeResponse", requestId: "request-1" }, routed: false },
		] satisfies { message: WebviewMessage; routed: boolean }[])(
			"routes $message to the diagnostics broker only when addressed",
			async ({ message, routed }) => {
				const handler = vi
					.spyOn(await import("../webviewMessageHandler"), "webviewMessageHandler")
					.mockResolvedValue(undefined)
				const resolve = vi.spyOn(provider["diagnosticsRequestBroker"], "resolve")
				try {
					sidebar.messages.fire(message)
					if (routed) {
						expect(resolve).toHaveBeenCalledExactlyOnceWith("request-1", message.diagnostics)
						expect(handler).not.toHaveBeenCalled()
					} else {
						expect(resolve).not.toHaveBeenCalled()
						expect(handler).toHaveBeenCalledOnce()
						expect(handler.mock.calls[0].slice(0, 2)).toEqual([provider, message])
					}
				} finally {
					handler.mockRestore()
					resolve.mockRestore()
				}
			},
		)

		test("background messages reach the provider handler without changing the last focused chat", async () => {
			sidebar.messages.fire({ type: "webviewDidFocus" })
			const handler = vi
				.spyOn(await import("../webviewMessageHandler"), "webviewMessageHandler")
				.mockResolvedValue(undefined)
			try {
				const message: WebviewMessage = { type: "themeFixtureProbeResponse" }
				tab.messages.fire(message)
				expect(handler).toHaveBeenCalledOnce()
				expect(handler.mock.calls[0].slice(0, 2)).toEqual([tabProvider, message])
				expect(provider.webviewFocusTracker.getLastActiveProvider()).toBe(provider)
			} finally {
				handler.mockRestore()
			}
			await addSelection()
			expect(sidebar.postMessage).toHaveBeenCalledTimes(2)
			expect(tab.postMessage).not.toHaveBeenCalled()
		})

		test("waits for explicit focus even when a panel is already active during registration", () => {
			const state = makeEventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>()
			const activePanel = { ...panel, active: true, onDidChangeViewState: state.event }
			const tracker = new WebviewFocusTracker()
			tracker.init(tabProvider, activePanel)
			expect(tracker.getLastActiveProvider()).toBeUndefined()
			state.fire({ webviewPanel: activePanel })
			expect(tracker.getLastActiveProvider()).toBeUndefined()
			tab.messages.fire({ type: "webviewDidFocus" })
			expect(tracker.getLastActiveProvider()).toBe(tabProvider)
			tracker.dispose()
			expect(tracker.getLastActiveProvider()).toBeUndefined()
			tab.messages.fire({ type: "webviewDidFocus" })
			expect(tracker.getLastActiveProvider()).toBeUndefined()
		})

		test("closing a different chat does not clear the last focused chat", async () => {
			tab.messages.fire({ type: "webviewDidFocus" })
			sidebar.disposed.fire()
			await addSelection()
			expect(tab.postMessage).toHaveBeenCalledTimes(2)
			expect(sidebar.postMessage).not.toHaveBeenCalled()
		})

		test("tracks focus using only message and disposal events", () => {
			const tracker = new WebviewFocusTracker()
			const messages = makeEventEmitter<WebviewMessage>()
			const disposed = makeEventEmitter<void>()
			tracker.init(provider, {
				webview: { onDidReceiveMessage: messages.event },
				onDidDispose: disposed.event,
			})
			messages.fire({ type: "webviewDidFocus" })
			expect(tracker.getLastActiveProvider()).toBe(provider)
			disposed.fire()
			expect(tracker.getLastActiveProvider()).toBeUndefined()
			messages.fire({ type: "webviewDidFocus" })
			expect(tracker.getLastActiveProvider()).toBeUndefined()
			tracker.dispose()
		})

		test("tracker instances keep focus state and disposal independent", () => {
			const first = new WebviewFocusTracker()
			const second = new WebviewFocusTracker()
			const firstView = createView()
			const secondView = createView()
			const firstRegistration = first.init(provider, firstView.view)
			second.init(tabProvider, secondView.view)
			firstView.messages.fire({ type: "webviewDidFocus" })
			secondView.messages.fire({ type: "webviewDidFocus" })

			expect(first.getLastActiveProvider()).toBe(provider)
			expect(second.getLastActiveProvider()).toBe(tabProvider)
			firstRegistration.dispose()
			firstRegistration.dispose()
			firstView.messages.fire({ type: "webviewDidFocus" })
			expect(first.getLastActiveProvider()).toBeUndefined()
			expect(second.getLastActiveProvider()).toBe(tabProvider)
			first.dispose()
			second.dispose()
			second.dispose()
			secondView.messages.fire({ type: "webviewDidFocus" })
			expect(second.getLastActiveProvider()).toBeUndefined()
		})

		test("preserves the visible-provider fallback when no chat has been focused", async () => {
			await addSelection()
			expect(tab.postMessage).toHaveBeenCalledTimes(2)
			expect(sidebar.postMessage).not.toHaveBeenCalled()
		})

		test.each(["sidebar", "tab"])(
			"falls back to the visible chat when the last focused %s is hidden",
			async (source) => {
				const hidden = source === "sidebar" ? sidebar : tab
				const visible = source === "sidebar" ? tab : sidebar
				hidden.messages.fire({ type: "webviewDidFocus" })
				Object.defineProperty(source === "sidebar" ? sidebar.view : panel, "visible", {
					value: false,
					configurable: true,
				})

				const target = await resolveChatProvider(provider.webviewFocusTracker)
				expect(target).toBe(source === "sidebar" ? tabProvider : provider)
				await target?.handleCodeAction("addToContext", "ADD_TO_CONTEXT", { selectedText: "selected code" })

				expect(hidden.postMessage).not.toHaveBeenCalled()
				expect(visible.postMessage).toHaveBeenCalledWith({
					type: "invoke",
					invoke: "setChatBoxMessage",
					text: expect.stringContaining("selected code"),
					// Generated context is never the authorized substring.
					segments: noUserSegments,
				})
				expect(visible.postMessage).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
				expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
			},
		)

		test.each(["sidebar", "tab"])(
			"opens the sidebar when the last focused %s and all other chats are hidden",
			async (source) => {
				const focused = source === "sidebar" ? sidebar : tab
				focused.messages.fire({ type: "webviewDidFocus" })
				Object.defineProperty(sidebar.view, "visible", { value: false, configurable: true })
				Object.defineProperty(panel, "visible", { value: false, configurable: true })
				vi.mocked(vscode.commands.executeCommand).mockImplementationOnce(async () => {
					Object.defineProperty(sidebar.view, "visible", { value: true, configurable: true })
				})

				const target = await resolveChatProvider(provider.webviewFocusTracker)
				expect(target).toBe(provider)
				await target?.handleCodeAction("addToContext", "ADD_TO_CONTEXT", { selectedText: "selected code" })

				expect(vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith(
					`${ClineProvider.sideBarId}.focus`,
				)
				expect(sidebar.postMessage).toHaveBeenCalledWith({
					type: "invoke",
					invoke: "setChatBoxMessage",
					text: expect.stringContaining("selected code"),
					// Generated context is never the authorized substring.
					segments: noUserSegments,
				})
				expect(tab.postMessage).not.toHaveBeenCalled()
				expect(panel.reveal).not.toHaveBeenCalled()
			},
		)

		test("remembers the last focused chat across hiding and showing it without another interaction", async () => {
			sidebar.messages.fire({ type: "webviewDidFocus" })
			Object.defineProperty(sidebar.view, "visible", { value: false, configurable: true })
			expect(await resolveChatProvider(provider.webviewFocusTracker)).toBe(tabProvider)
			expect(provider.webviewFocusTracker.getLastActiveProvider()).toBe(provider)
			Object.defineProperty(sidebar.view, "visible", { value: true, configurable: true })
			expect(await resolveChatProvider(provider.webviewFocusTracker)).toBe(provider)
		})

		test("preserves single-view behavior", async () => {
			await tabProvider.dispose()
			await addSelection()
			expect(sidebar.postMessage).toHaveBeenCalledTimes(2)
		})

		test("preserves the sidebar fallback when the last focused tab is disposed", async () => {
			tab.messages.fire({ type: "webviewDidFocus" })
			await tabProvider.dispose()
			Object.defineProperty(sidebar.view, "visible", { value: false, configurable: true })
			vi.mocked(vscode.commands.executeCommand).mockImplementationOnce(async () => {
				Object.defineProperty(sidebar.view, "visible", { value: true, configurable: true })
			})
			await addSelection()
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith(`${ClineProvider.sideBarId}.focus`)
			expect(sidebar.postMessage).toHaveBeenCalledTimes(2)
			expect(tab.postMessage).not.toHaveBeenCalled()
		})

		test("forgets a disposed sidebar webview even while its provider remains registered", async () => {
			sidebar.messages.fire({ type: "webviewDidFocus" })
			sidebar.disposed.fire()
			expect(provider.webviewFocusTracker.getLastActiveProvider()).toBeUndefined()
			await addSelection()
			expect(tab.postMessage).toHaveBeenCalledTimes(2)
			expect(sidebar.postMessage).not.toHaveBeenCalled()
		})

		test.each([
			["explainCode", "EXPLAIN"],
			["fixCode", "FIX"],
			["improveCode", "IMPROVE"],
		] as const)("creates a task only in the last focused chat for %s", async (command, promptType) => {
			sidebar.messages.fire({ type: "webviewDidFocus" })
			const task = new Task(defaultTaskOptions)
			const sidebarTask = vi.spyOn(provider, "createTask").mockResolvedValue(task)
			const tabTask = vi.spyOn(tabProvider, "createTask").mockResolvedValue(task)
			try {
				const target = provider.webviewFocusTracker.getLastActiveProvider()!
				await target.handleCodeAction(command, promptType, { selectedText: "selected code" })
				expect(sidebarTask).toHaveBeenCalledOnce()
				expect(sidebarTask).toHaveBeenCalledWith(
					expect.stringContaining("selected code"),
					undefined,
					undefined,
					{ segments: noUserSegments },
				)
				expect(tabTask).not.toHaveBeenCalled()
			} finally {
				sidebarTask.mockRestore()
				tabTask.mockRestore()
			}
		})

		test("preserves visible-provider fallback for task creation when no chat has been focused", async () => {
			const task = new Task(defaultTaskOptions)
			const sidebarTask = vi.spyOn(provider, "createTask").mockResolvedValue(task)
			const tabTask = vi.spyOn(tabProvider, "createTask").mockResolvedValue(task)
			const target = await ClineProvider.getInstance()
			await target?.handleCodeAction("explainCode", "EXPLAIN", { selectedText: "selected code" })
			expect(tabTask).toHaveBeenCalledOnce()
			expect(sidebarTask).not.toHaveBeenCalled()
			sidebarTask.mockRestore()
			tabTask.mockRestore()
		})

		test.each([
			["explainCode", "EXPLAIN"],
			["fixCode", "FIX"],
			["improveCode", "IMPROVE"],
		] as const)(
			"forwards user-authored code action input as a user segment for %s",
			async (command, promptType) => {
				const task = new Task(defaultTaskOptions)
				const createTask = vi.spyOn(provider, "createTask").mockResolvedValue(task)
				try {
					await provider.handleCodeAction(command, promptType, {
						selectedText: "selected @/generated",
						userInput: "@/allowed",
					})
					expectMixedPayload(createTask.mock.calls[0], "selected @/generated", [
						"generated",
						"user",
						"generated",
					])
				} finally {
					createTask.mockRestore()
				}
			},
		)

		test("forwards user-authored terminal action input as a user segment", async () => {
			const task = new Task(defaultTaskOptions)
			const sidebarTask = vi.spyOn(provider, "createTask").mockResolvedValue(task)
			const tabTask = vi.spyOn(tabProvider, "createTask").mockResolvedValue(task)
			try {
				// No chat focus fired, so the last registered visible provider
				// (the tab) receives the task, as in the fallback test above.
				await ClineProvider.handleTerminalAction("terminalFixCommand", "TERMINAL_FIX", {
					terminalContent: "output @/generated",
					userInput: "@/allowed",
				})
				expect(tabTask).toHaveBeenCalledOnce()
				expectMixedPayload(tabTask.mock.calls[0], "output @/generated", ["user", "generated"])
				expect(sidebarTask).not.toHaveBeenCalled()
			} finally {
				sidebarTask.mockRestore()
				tabTask.mockRestore()
			}
		})
	})

	test.each([undefined, "http://localhost:1234"])(
		"loads full model details when preparing an LM Studio task at %s",
		async (lmStudioBaseUrl) => {
			// buildApiHandler is a module-level mock shared across describes; pin its return value
			// so this test always passes a handler double to forceFullModelDetailsLoad.
			const { buildApiHandler } = await import("../../../api")
			vi.mocked(buildApiHandler).mockReturnValue({
				getModel: vi.fn().mockReturnValue({ id: "claude-3-sonnet" }),
			} as unknown as ReturnType<typeof buildApiHandler>)

			await provider.performPreparationTasks({
				apiConfiguration: {
					apiProvider: providerIdentifiers.lmstudio,
					lmStudioBaseUrl,
					lmStudioModelId: "test-model",
				},
			} as Task)

			expect(forceFullModelDetailsLoad).toHaveBeenCalledWith(
				lmStudioBaseUrl,
				"test-model",
				expect.anything(),
				expect.any(AbortSignal),
			)
		},
	)

	test.each([false, true])("cancels LM Studio preparation through cancelTask (history=%s)", async (history) => {
		const { Task: RealTask } = await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
		const fetcher = await vi.importActual<typeof import("../../../api/providers/fetchers/lmstudio")>(
			"../../../api/providers/fetchers/lmstudio",
		)
		const baseUrl = "http://cancel-startup:1234"
		const modelId = "smollm2"
		const apiConfiguration = {
			apiProvider: providerIdentifiers.lmstudio,
			lmStudioBaseUrl: baseUrl,
			lmStudioModelId: modelId,
		}
		const state = await provider.getState()
		vi.spyOn(provider, "getState").mockResolvedValue({ ...state, apiConfiguration })
		const historyItem = {
			id: "saved-lm-studio-task",
			number: 1,
			ts: 1,
			task: "cancel during model load",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		}
		const historyLookup = vi.spyOn(provider, "getTaskWithId")
		if (history) {
			historyLookup.mockResolvedValue({
				historyItem,
				taskDirPath: "/test/task",
				apiConversationHistoryFilePath: "/test/task/api.json",
				uiMessagesFilePath: "/test/task/ui.json",
				apiConversationHistory: [],
			})
		} else {
			historyLookup.mockRejectedValue(new Error("Task not found"))
		}
		function createRealTask(options: TaskOptions) {
			return new RealTask(options)
		}
		vi.mocked(Task).mockImplementationOnce(createRealTask)
		if (history) vi.mocked(Task).mockImplementationOnce(createRealTask)
		vi.mocked(hasLoadedFullDetails).mockImplementationOnce(fetcher.hasLoadedFullDetails)
		vi.mocked(forceFullModelDetailsLoad).mockImplementation(fetcher.forceFullModelDetailsLoad)
		vi.mocked(axios.get).mockResolvedValueOnce({
			data: { models: [{ type: "llm", key: modelId, loaded_instances: [] }] },
		})
		vi.mocked(axios.post).mockImplementationOnce((_url, _body, options) => {
			return new Promise((_, reject) => {
				options?.signal?.addEventListener?.("abort", () => {
					reject(new DOMException("Load cancelled", "AbortError"))
				})
			})
		})
		const run = vi.spyOn(RealTask.prototype, "run").mockResolvedValue(undefined)
		try {
			const creating = history
				? provider.createTaskWithHistoryItem(historyItem)
				: provider.createTask(historyItem.task)
			await Promise.race([
				vi.waitFor(() => expect(axios.post).toHaveBeenCalledOnce()),
				creating.then(() => {
					throw new Error("Task creation finished before cancellation")
				}),
			])
			const signal = vi.mocked(axios.post).mock.calls[0][2]?.signal
			expect(signal?.aborted).toBe(false)
			// Ignore unrelated profile setup notifications before the cancellation.
			vi.mocked(vscode.window.showErrorMessage).mockClear()
			await provider.cancelTask()
			const task = await creating

			expect(signal?.aborted).toBe(true)
			expect(task.abort).toBe(true)
			expect(run.mock.contexts).not.toContain(task)
			expect(forceFullModelDetailsLoad).toHaveBeenCalledOnce()
			expect(axios.post).toHaveBeenCalledOnce()
			expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
		} finally {
			vi.mocked(forceFullModelDetailsLoad).mockReset().mockResolvedValue(undefined)
			run.mockRestore()
		}
	})

	test.each([false, true])("releases only its own preparation controller (replaced=%s)", async (replaced) => {
		// Preparation uses only the configuration and metadata controller of this task double.
		const task = {
			apiConfiguration: { apiProvider: providerIdentifiers.lmstudio, lmStudioModelId: "test-model" },
			metadataFetchAbortController: undefined,
		} as unknown as Task
		let ownedSignal: AbortSignal | undefined
		let signalAtEntry: AbortSignal | undefined
		let abortedAtEntry: boolean | undefined
		const replacement = new AbortController()
		vi.mocked(forceFullModelDetailsLoad).mockImplementationOnce(async (_url, _model, _handler, signal) => {
			ownedSignal = signal
			signalAtEntry = task.metadataFetchAbortController?.signal
			abortedAtEntry = signal?.aborted
			if (replaced) task.metadataFetchAbortController = replacement
		})
		await provider.performPreparationTasks(task)
		expect(ownedSignal).toBe(signalAtEntry)
		expect(abortedAtEntry).toBe(false)
		expect(ownedSignal?.aborted).toBe(true)
		expect(task.metadataFetchAbortController).toBe(replaced ? replacement : undefined)
		expect(replacement.signal.aborted).toBe(false)
	})

	test.each([undefined, "http://localhost:1234"])(
		"does not reload full model details already loaded at %s",
		async (lmStudioBaseUrl) => {
			vi.mocked(hasLoadedFullDetails).mockReturnValue(true)

			await provider.performPreparationTasks({
				apiConfiguration: {
					apiProvider: providerIdentifiers.lmstudio,
					lmStudioBaseUrl,
					lmStudioModelId: "test-model",
				},
			} as Task)

			expect(hasLoadedFullDetails).toHaveBeenCalledWith("test-model", lmStudioBaseUrl)
			expect(forceFullModelDetailsLoad).not.toHaveBeenCalled()
		},
	)

	test("resolveWebviewView hydrates the saved terminalProfile into the process-wide Terminal state", async () => {
		const setTerminalProfileSpy = vi.spyOn(Terminal, "setTerminalProfile").mockImplementation(() => {})
		// Seed the persisted setting so the real getState() returns it during hydration.
		await (provider as any).contextProxy.setValue("terminalProfile", "Git Bash")

		await provider.resolveWebviewView(mockWebviewView)
		// The hydration runs in a getState().then(...) callback, so flush microtasks.
		await new Promise((resolve) => setImmediate(resolve))

		expect(setTerminalProfileSpy).toHaveBeenCalledWith("Git Bash")

		setTerminalProfileSpy.mockRestore()
	})

	test("resolveWebviewView hydrates the saved execaShellPath into the process-wide Terminal state", async () => {
		const setExecaShellPathSpy = vi.spyOn(Terminal, "setExecaShellPath").mockImplementation(() => {})
		// Seed the persisted setting so the real getState() returns it during hydration.
		await provider.contextProxy.setValue("execaShellPath", "/bin/zsh")

		await provider.resolveWebviewView(mockWebviewView)
		// The hydration runs in a getState().then(...) callback, so flush microtasks.
		await new Promise((resolve) => setImmediate(resolve))

		expect(setExecaShellPathSpy).toHaveBeenCalledWith("/bin/zsh")

		setExecaShellPathSpy.mockRestore()
	})

	test("getStateToPostToWebview returns the saved execaShellPath", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("execaShellPath", "/bin/zsh")

		const state = await provider.getStateToPostToWebview()

		expect(state.execaShellPath).toBe("/bin/zsh")
	})

	test("getStateToPostToWebview returns an empty string when execaShellPath is unset", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("execaShellPath", "/bin/zsh")
		// An unset override has no key to project. The state must still carry the
		// field, because JSON.stringify drops undefined keys and the webview would
		// then keep the path it last received.
		await provider.contextProxy.setValue("execaShellPath", undefined)

		const state = await provider.getStateToPostToWebview()

		expect(state.execaShellPath).toBe("")
	})

	test("resolveWebviewView sets up webview correctly", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		expect(mockWebviewView.webview.options).toEqual({
			enableScripts: true,
			localResourceRoots: [mockContext.extensionUri],
		})

		expect(mockWebviewView.webview.html).toContain("<!DOCTYPE html>")
		expect(mockWebviewView.webview.html).toContain("<title>Zoo Code</title>")
	})

	describe("logWebviewHiddenDiagnostics", () => {
		let visibilityCallback: () => void

		beforeEach(async () => {
			// Capture the visibility callback registered during resolveWebviewView
			mockWebviewView.onDidChangeVisibility = vi.fn().mockImplementation((cb: () => void) => {
				visibilityCallback = cb
				return { dispose: vi.fn() }
			})
			// @ts-ignore - accessing private property for testing
			provider.view = mockWebviewView
			await provider.resolveWebviewView(mockWebviewView)
			;(mockOutputChannel.appendLine as ReturnType<typeof vi.fn>).mockClear()
		})

		test("does not log when no task is active", () => {
			// view becomes hidden with no task on the stack
			Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
			visibilityCallback()
			expect(mockOutputChannel.appendLine).not.toHaveBeenCalled()
		})

		test("does not log when the active task is aborted", async () => {
			const task = new Task(defaultTaskOptions)
			Object.defineProperty(task, "taskId", { value: "aborted-task", writable: true })
			Object.assign(task, { abort: true })
			await provider.addClineToStack(task)
			Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
			visibilityCallback()
			expect(mockOutputChannel.appendLine).not.toHaveBeenCalled()
		})

		test("logs task state to output channel when an active task is running", async () => {
			const task = new Task(defaultTaskOptions)
			Object.defineProperty(task, "taskId", { value: "running-task", writable: true })
			await provider.addClineToStack(task)
			Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
			visibilityCallback()
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(expect.stringContaining("running-task"))
		})
	})

	describe("webview heartbeat watchdog", () => {
		let visibilityCallback: () => void
		let disposeCallback: () => void

		function trackHtmlAssignments() {
			let html = mockWebviewView.webview.html
			const assignHtml = vi.fn((value: string) => {
				html = value
			})
			Object.defineProperty(mockWebviewView.webview, "html", {
				configurable: true,
				get: () => html,
				set: assignHtml,
			})
			return assignHtml
		}

		beforeEach(() => {
			vi.mocked(vscode.commands.executeCommand).mockReset().mockResolvedValue(undefined)
			vi.mocked(vscode.window.showWarningMessage).mockResolvedValue(undefined)
			vi.mocked(vscode.commands.getCommands).mockResolvedValue([
				`${ClineProvider.sideBarId}.removeView`,
				`${ClineProvider.sideBarId}.focus`,
			])
			// Fake timers must be active before resolveWebviewView so the
			// watchdog interval is registered on the fake clock.
			vi.useFakeTimers()
			mockWebviewView.onDidChangeVisibility = vi.fn().mockImplementation((cb: () => void) => {
				visibilityCallback = cb
				return { dispose: vi.fn() }
			})
			// VS Code events are multi-listener: the provider and the focus
			// tracker each register a disposal callback, and both must fire.
			const disposeCallbacks: Array<() => void> = []
			disposeCallback = () => disposeCallbacks.forEach((cb) => cb())
			mockWebviewView.onDidDispose = vi.fn().mockImplementation((cb: () => void) => {
				disposeCallbacks.push(cb)
				return { dispose: vi.fn() }
			})
		})

		afterEach(async () => {
			await provider.dispose()
			vi.useRealTimers()
		})

		test("does not reload the webview while heartbeats are fresh", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			await vi.advanceTimersByTimeAsync(110_000)
			await webviewMessageHandler(provider, { type: "webviewHeartbeat", timestamp: Date.now() })
			await vi.advanceTimersByTimeAsync(60_000)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("reloads the webview with fresh HTML when the heartbeat is stale and the view is visible", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			await vi.advanceTimersByTimeAsync(120_000)

			// Reassigning webview.html with a fresh nonce is what forces the reload.
			expect(mockWebviewView.webview.html).not.toBe(htmlAfterResolve)
			expect(mockWebviewView.webview.html).toContain("<title>Zoo Code</title>")
		})

		test.each([
			{ age: 89_999, reloads: 0 },
			{ age: 90_000, reloads: 0 },
			{ age: 90_001, reloads: 1 },
		])("at heartbeat age $age ms performs $reloads reloads", async ({ age, reloads }) => {
			await provider.resolveWebviewView(mockWebviewView)
			const assignHtml = trackHtmlAssignments()
			// Keep the next tick ordinary while placing heartbeat age exactly on
			// either side of the stale threshold at that tick.
			provider["lastWebviewHeartbeatAt"] = Date.now() + 60_000 - age

			await vi.advanceTimersByTimeAsync(60_000)

			expect(assignHtml).toHaveBeenCalledTimes(reloads)
		})

		test.each([
			{ gap: 89_999, reloads: 1 },
			{ gap: 90_000, reloads: 1 },
			{ gap: 90_001, reloads: 0 },
		])("at watchdog tick gap $gap ms performs $reloads reloads", async ({ gap, reloads }) => {
			await provider.resolveWebviewView(mockWebviewView)
			const assignHtml = trackHtmlAssignments()
			// The heartbeat is stale in every row; only the suspend-gap guard
			// can suppress recovery. No wall-clock jumps or extra ticks mask it.
			provider["lastWebviewHeartbeatAt"] = Date.now() - 120_000
			provider["lastWebviewWatchdogTickAt"] = Date.now() + 60_000 - gap

			await vi.advanceTimersByTimeAsync(60_000)

			expect(assignHtml).toHaveBeenCalledTimes(reloads)
		})

		test.each(["none", "disposed", "epoch"] as const)(
			"checks only the %s post-await recovery guard",
			async (guard) => {
				await provider.resolveWebviewView(mockWebviewView)
				const assignHtml = trackHtmlAssignments()
				let finishReload: (html: string) => void = () => {
					throw new Error("Recovery HTML generation has not started")
				}
				provider["getWebviewHtml"] = vi.fn(
					() =>
						new Promise<string>((resolve) => {
							finishReload = resolve
						}),
				)
				const recovery = provider["reloadWebviewForRecovery"]()
				// Change one field only: real dispose/re-resolve paths change
				// multiple fields and would let other guards mask this one.
				if (guard === "disposed") provider["_disposed"] = true
				if (guard === "epoch") provider["webviewRecoveryEpoch"]++
				try {
					finishReload("recovered-html")
					await recovery
					expect(assignHtml).toHaveBeenCalledTimes(guard === "none" ? 1 : 0)
					if (guard === "none") expect(mockWebviewView.webview.html).toBe("recovered-html")
				} finally {
					// Allow the regular afterEach to dispose the provider's resources.
					provider["_disposed"] = false
				}
			},
		)

		test("grants a new grace window after recovery and caps reloads until sustained heartbeats", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const assignHtml = trackHtmlAssignments()

			await vi.advanceTimersByTimeAsync(120_000)
			expect(assignHtml).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(60_000)
			expect(assignHtml).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(180_000)
			expect(assignHtml).toHaveBeenCalledTimes(3)

			const log = vi.spyOn(provider, "log")

			// Visibility changes and host suspension grant grace, but cannot
			// replenish attempts for a renderer that has never responded.
			visibilityCallback()
			vi.setSystemTime(Date.now() + 120_000)
			await vi.advanceTimersByTimeAsync(600_000)
			expect(assignHtml).toHaveBeenCalledTimes(3)
			expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Webview heartbeat stale"))

			await webviewMessageHandler(provider, { type: "webviewHeartbeat" })
			await vi.advanceTimersByTimeAsync(120_000)
			expect(assignHtml).toHaveBeenCalledTimes(3)
			// One mount heartbeat is insufficient: a new healthy window must
			// span a full minute of periodic heartbeats before replenishing.
			const attempts = provider["webviewRecoveryAttempts"]
			expect(attempts).toBe(3)
			provider.updateWebviewHeartbeat()
			expect(provider["webviewRecoveryAttempts"]).toBe(attempts)
			await vi.advanceTimersByTimeAsync(30_000)
			provider.updateWebviewHeartbeat()
			expect(provider["webviewRecoveryAttempts"]).toBe(attempts)
			await vi.advanceTimersByTimeAsync(30_000)
			provider.updateWebviewHeartbeat()
			expect(provider["webviewRecoveryAttempts"]).toBe(0)
			await vi.advanceTimersByTimeAsync(120_000)
			expect(assignHtml).toHaveBeenCalledTimes(4)
		})

		test.each([false, true])(
			"recreates only the failed sidebar host, retaining its task and budget (interrupted: %s)",
			async (interrupted) => {
				await provider.resolveWebviewView(mockWebviewView)
				const task = new Task(defaultTaskOptions)
				Object.assign(task, { abort: interrupted })
				provider["taskRegistry"].push(task)
				const evict = vi.spyOn(provider, "evictCurrentTask")
				const remove = vi.spyOn(provider, "removeClineFromStack")
				const replacement = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
					if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
					if (command === `${ClineProvider.sideBarId}.focus`) await provider.resolveWebviewView(replacement)
				})

				await vi.advanceTimersByTimeAsync(120_000)
				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(`${ClineProvider.sideBarId}.removeView`)
				await vi.advanceTimersByTimeAsync(10_000)

				expect(vscode.commands.executeCommand).toHaveBeenCalledWith(`${ClineProvider.sideBarId}.removeView`)
				expect(vscode.commands.executeCommand).toHaveBeenCalledWith(`${ClineProvider.sideBarId}.focus`, {
					preserveFocus: true,
				})
				expect(provider["view"]).toBe(replacement)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(provider["webviewRecoveryAttempts"]).toBe(1)
				expect(provider.getCurrentTask()).toBe(task)
				expect(evict).not.toHaveBeenCalled()
				expect(remove).not.toHaveBeenCalled()
				expect(task.dispose).not.toHaveBeenCalled()
				expect(task.abortTask).not.toHaveBeenCalled()
			},
		)

		test.each(["HTML generation", "state hydration"] as const)(
			"preserves normal sidebar startup rejection for failed %s outside recovery",
			async (stage) => {
				const error = new Error("initial view failed")
				provider["getWebviewHtml"] = vi.fn().mockResolvedValue("initial-html")
				if (stage === "HTML generation") vi.mocked(provider["getWebviewHtml"]).mockRejectedValueOnce(error)
				else vi.spyOn(provider, "getState").mockRejectedValueOnce(error)

				await expect(provider.resolveWebviewView(mockWebviewView)).rejects.toBe(error)

				expect(provider["webviewWatchdogInterval"]).toBeNull()
				expect(provider["webviewRecoveryAttempts"]).toBe(0)
				expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
			},
		)

		describe("sidebar replacement timing", () => {
			beforeEach(async () => {
				const actual = await vi.importActual<typeof import("p-wait-for")>("p-wait-for")
				vi.mocked(pWaitFor).mockImplementation(actual.default)
			})

			afterEach(() => {
				vi.mocked(pWaitFor).mockReset().mockResolvedValue(undefined)
			})

			function removeSidebarOnCommand() {
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
					if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
				})
			}

			test.each([false, true])(
				"explicit retry renews a timed-out sidebar incident after ambiguous reopen: %s",
				async (reopened) => {
					await provider.resolveWebviewView(mockWebviewView)
					const task = new Task(defaultTaskOptions)
					Object.assign(task, { abort: true })
					provider["taskRegistry"].push(task)
					const remove = vi.spyOn(provider, "removeClineFromStack")
					let choose: (value: string) => void = () => {
						throw new Error("No warning")
					}
					vi.mocked(vscode.window.showWarningMessage).mockImplementation(
						vi.fn().mockReturnValue(
							new Promise<string>((resolve) => {
								choose = resolve
							}),
						),
					)
					removeSidebarOnCommand()
					await vi.advanceTimersByTimeAsync(140_000)
					expect(provider["pendingSidebarRecovery"]).toBe(true)
					expect(provider["webviewRecoveryAttempts"]).toBe(3)
					if (reopened) {
						await provider.resolveWebviewView({
							...mockWebviewView,
							webview: { ...mockWebviewView.webview, html: "" },
						})
						expect(provider["webviewRecoveryAttempts"]).toBe(3)
						expect(provider.getCurrentTask()).toBe(task)
					}
					const healthy = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
					vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
						if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
						if (command === `${ClineProvider.sideBarId}.focus`) await provider.resolveWebviewView(healthy)
					})

					choose("Retry Interface Recovery")
					await vi.advanceTimersByTimeAsync(50)

					expect(provider["view"]).toBe(healthy)
					expect(provider["webviewRecoveryAttempts"]).toBe(1)
					expect(provider["webviewRecoveryRequestGeneration"]).toBe(1)
					expect(provider["webviewRecoveryFailureReported"]).toBe(false)
					expect(provider["webviewRecoveryStopLogged"]).toBe(false)
					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(provider.getCurrentTask()).toBe(task)
					expect(remove).not.toHaveBeenCalled()
					expect(task.abortTask).not.toHaveBeenCalled()
					expect(task.dispose).not.toHaveBeenCalled()
					expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.reloadWindow")
				},
			)

			test.each(["focus failure", "replacement timeout"] as const)(
				"explicit retry reports %s without an automatic retry loop",
				async (failure) => {
					await provider.resolveWebviewView(mockWebviewView)
					removeSidebarOnCommand()
					await vi.advanceTimersByTimeAsync(140_000)
					if (failure === "focus failure")
						vi.mocked(vscode.commands.executeCommand).mockRejectedValue(new Error("focus unavailable"))
					const retry = provider.retryWebviewRecovery()
					await vi.advanceTimersByTimeAsync(10_000)
					await retry
					expect(provider["webviewRecoveryAttempts"]).toBe(3)
					expect(provider["pendingSidebarRecovery"]).toBe(failure === "replacement timeout")
					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(2)
					await vi.advanceTimersByTimeAsync(120_000)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(2)
				},
			)

			test("warns once after ten seconds without a replacement and releases recovery ownership", async () => {
				await provider.resolveWebviewView(mockWebviewView)
				removeSidebarOnCommand()
				await vi.advanceTimersByTimeAsync(130_000)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(true)
				await vi.advanceTimersByTimeAsync(9_999)
				expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
				await vi.advanceTimersByTimeAsync(1)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(provider["webviewRecoveryAttempts"]).toBe(3)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
				await vi.advanceTimersByTimeAsync(120_000)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
			})

			test("settles the replacement wait when the provider is disposed", async () => {
				await provider.resolveWebviewView(mockWebviewView)
				removeSidebarOnCommand()
				await vi.advanceTimersByTimeAsync(130_000)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(true)
				await provider.dispose()
				await vi.advanceTimersByTimeAsync(50)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
			})

			test.each([5_000, 11_000])(
				"retains an interrupted task and budget when replacement starts after %s ms",
				async (delay) => {
					await provider.resolveWebviewView(mockWebviewView)
					const task = new Task(defaultTaskOptions)
					Object.assign(task, { abort: true })
					provider["taskRegistry"].push(task)
					const remove = vi.spyOn(provider, "removeClineFromStack")
					removeSidebarOnCommand()
					await vi.advanceTimersByTimeAsync(130_000 + delay)
					const attempts = delay < 10_000 ? 1 : 3
					expect(provider["webviewRecoveryAttempts"]).toBe(attempts)
					expect(provider["webviewHostRecoveryInProgress"]).toBe(delay < 10_000)

					const replacement = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
					await provider.resolveWebviewView(replacement)
					await vi.advanceTimersByTimeAsync(50)

					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(provider["pendingSidebarRecovery"]).toBe(false)
					expect(provider["webviewRecoveryAttempts"]).toBe(attempts)
					expect(provider["webviewRecoveryFailureReported"]).toBe(delay >= 10_000)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(delay < 10_000 ? 0 : 1)
					expect(provider.getCurrentTask()).toBe(task)
					expect(remove).not.toHaveBeenCalled()
					expect(task.dispose).not.toHaveBeenCalled()
					expect(task.abortTask).not.toHaveBeenCalled()
				},
			)

			test.each(["HTML generation", "state hydration"] as const)(
				"recovers an interrupted sidebar task after failed replacement %s",
				async (stage) => {
					await provider.resolveWebviewView(mockWebviewView)
					const task = new Task(defaultTaskOptions)
					Object.assign(task, { abort: true })
					provider["taskRegistry"].push(task)
					const remove = vi.spyOn(provider, "removeClineFromStack")
					provider["getWebviewHtml"] = vi.fn().mockResolvedValue("recovered-html")
					const failed = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
					const healthy = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
					const replacements = [failed, healthy]
					let resolution: Promise<void> | undefined
					vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
						if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
						if (command === `${ClineProvider.sideBarId}.focus`) {
							const next = replacements.shift()
							if (!next) throw new Error("Unexpected third replacement")
							if (next === failed) {
								if (stage === "HTML generation")
									vi.mocked(provider["getWebviewHtml"]).mockRejectedValueOnce(
										new Error("HTML failed"),
									)
								else vi.spyOn(provider, "getState").mockRejectedValueOnce(new Error("hydration failed"))
							}
							// VS Code resolves the view independently of its focus command.
							resolution = provider.resolveWebviewView(next)
						}
					})

					await vi.advanceTimersByTimeAsync(130_050)
					await expect(resolution).resolves.toBeUndefined()

					expect(provider["view"]).toBe(failed)
					expect(provider["webviewWatchdogInterval"]).not.toBeNull()
					expect(provider["webviewRecoveryAttempts"]).toBe(1)
					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
					expect(provider.getCurrentTask()).toBe(task)
					expect(remove).not.toHaveBeenCalled()

					await vi.advanceTimersByTimeAsync(130_000)
					await expect(resolution).resolves.toBeUndefined()

					expect(provider["view"]).toBe(healthy)
					expect(healthy.webview.html).toBe("recovered-html")
					expect(provider["webviewRecoveryAttempts"]).toBe(2)
					expect(replacements).toHaveLength(0)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
					expect(provider.getCurrentTask()).toBe(task)
					expect(remove).not.toHaveBeenCalled()
					expect(task.abortTask).not.toHaveBeenCalled()
					expect(task.dispose).not.toHaveBeenCalled()
				},
			)

			test("caps repeated failed sidebar replacements without evicting the task", async () => {
				await provider.resolveWebviewView(mockWebviewView)
				const task = new Task(defaultTaskOptions)
				provider["taskRegistry"].push(task)
				provider["getWebviewHtml"] = vi.fn().mockResolvedValue("recovered-html")
				const resolutions: Promise<void>[] = []
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
					if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
					if (command === `${ClineProvider.sideBarId}.focus`) {
						vi.spyOn(provider, "getState").mockRejectedValueOnce(new Error("hydration failed"))
						const replacement = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
						resolutions.push(provider.resolveWebviewView(replacement))
					}
				})

				await vi.advanceTimersByTimeAsync(720_000)
				await Promise.all(resolutions)

				expect(resolutions).toHaveLength(3)
				expect(provider["webviewRecoveryAttempts"]).toBe(3)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
				expect(provider.getCurrentTask()).toBe(task)
				expect(task.abortTask).not.toHaveBeenCalled()
				expect(task.dispose).not.toHaveBeenCalled()
			})

			test("keeps retries available when a published sidebar rejects after the replacement wait", async () => {
				await provider.resolveWebviewView(mockWebviewView)
				removeSidebarOnCommand()
				await vi.advanceTimersByTimeAsync(130_000)
				let rejectHtml: (error: Error) => void = () => {
					throw new Error("HTML generation has not started")
				}
				provider["getWebviewHtml"] = vi.fn(
					() =>
						new Promise<string>((_resolve, reject) => {
							rejectHtml = reject
						}),
				)
				const replacement = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
				const resolution = provider.resolveWebviewView(replacement)
				await vi.advanceTimersByTimeAsync(10_000)
				expect(provider["webviewRecoveryAttempts"]).toBe(1)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)

				rejectHtml(new Error("late HTML failure"))
				await expect(resolution).resolves.toBeUndefined()

				expect(provider["view"]).toBe(replacement)
				expect(provider["webviewWatchdogInterval"]).not.toBeNull()
				expect(provider["webviewRecoveryAttempts"]).toBe(1)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
			})

			test("retains recovery intent and remaining attempts while replacement HTML generation outlasts the wait", async () => {
				await provider.resolveWebviewView(mockWebviewView)
				const task = new Task(defaultTaskOptions)
				Object.assign(task, { abort: true })
				provider["taskRegistry"].push(task)
				const remove = vi.spyOn(provider, "removeClineFromStack")
				removeSidebarOnCommand()
				await vi.advanceTimersByTimeAsync(130_000)
				let finishHtml: (html: string) => void = () => {
					throw new Error("HTML generation has not started")
				}
				provider["getWebviewHtml"] = vi.fn(
					() =>
						new Promise<string>((resolve) => {
							finishHtml = resolve
						}),
				)
				const replacement = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
				const resolving = provider.resolveWebviewView(replacement)
				await vi.advanceTimersByTimeAsync(10_000)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				finishHtml("replacement-html")
				await resolving
				expect(provider["webviewRecoveryAttempts"]).toBe(1)
				expect(provider.getCurrentTask()).toBe(task)
				expect(remove).not.toHaveBeenCalled()
			})
		})

		test("recreates the sidebar again after a second incident", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const replacements = [0, 1].map(() => ({
				...mockWebviewView,
				webview: { ...mockWebviewView.webview, html: "" },
			}))
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
				if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
				if (command === `${ClineProvider.sideBarId}.focus`) {
					const next = replacements.shift()
					if (!next) throw new Error("Unexpected third replacement")
					await provider.resolveWebviewView(next)
				}
			})
			await vi.advanceTimersByTimeAsync(130_000)
			expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
			provider.updateWebviewHeartbeat()
			await vi.advanceTimersByTimeAsync(30_000)
			provider.updateWebviewHeartbeat()
			await vi.advanceTimersByTimeAsync(30_000)
			provider.updateWebviewHeartbeat()
			expect(provider["webviewRecoveryAttempts"]).toBe(0)
			await vi.advanceTimersByTimeAsync(130_000)
			expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
			expect(provider["webviewRecoveryAttempts"]).toBe(1)
			expect(replacements).toHaveLength(0)
			expect(
				vi
					.mocked(vscode.commands.executeCommand)
					.mock.calls.filter(([command]) => command === `${ClineProvider.sideBarId}.removeView`),
			).toHaveLength(2)
		})

		test.each(["heartbeat", "hidden", "disposed", "suspended"] as const)(
			"does not recreate the host after %s during the confirmation window",
			async (event) => {
				await provider.resolveWebviewView(mockWebviewView)
				await vi.advanceTimersByTimeAsync(120_000)
				if (event === "heartbeat") provider.updateWebviewHeartbeat()
				if (event === "hidden")
					Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
				if (event === "disposed") await provider.dispose()
				if (event === "suspended") vi.setSystemTime(Date.now() + 120_000)

				await vi.advanceTimersByTimeAsync(10_000)

				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(`${ClineProvider.sideBarId}.removeView`)
			},
		)

		test.each(["heartbeat", "hidden", "disposed", "replacement"] as const)(
			"cancels host recreation after %s during command discovery",
			async (event) => {
				await provider.resolveWebviewView(mockWebviewView)
				vi.mocked(vscode.commands.getCommands).mockImplementation(async () => {
					if (event === "heartbeat") provider.updateWebviewHeartbeat()
					if (event === "hidden")
						Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
					if (event === "disposed") await provider.dispose()
					if (event === "replacement") provider["view"] = { ...mockWebviewView }
					// Even an unavailable-command result must be ignored after cancellation.
					return []
				})

				await vi.advanceTimersByTimeAsync(130_000)

				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(`${ClineProvider.sideBarId}.removeView`)
				expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
			},
		)

		test("ignores a late command-discovery error after a heartbeat returns", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			vi.mocked(vscode.commands.getCommands).mockImplementation(async () => {
				provider.updateWebviewHeartbeat()
				throw new Error("discovery failed")
			})

			await vi.advanceTimersByTimeAsync(130_000)

			expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
		})

		test.each(["unavailable commands", "failed removal"] as const)(
			"stops and notifies once when scoped recovery has %s",
			async (failure) => {
				await provider.resolveWebviewView(mockWebviewView)
				if (failure === "unavailable commands") vi.mocked(vscode.commands.getCommands).mockResolvedValue([])
				if (failure === "failed removal")
					vi.mocked(vscode.commands.executeCommand).mockRejectedValue(new Error("removal failed"))
				const assignHtml = trackHtmlAssignments()

				await vi.advanceTimersByTimeAsync(600_000)

				expect(assignHtml).toHaveBeenCalledTimes(1)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(provider["pendingSidebarRecovery"]).toBe(false)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.reloadWindow")
				expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
					expect.stringContaining("Webview recovery stopped:"),
				)
			},
		)

		test("clears a failed focus incident before a manual sidebar open", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const task = new Task(defaultTaskOptions)
			Object.assign(task, { abort: true })
			provider["taskRegistry"].push(task)
			const remove = vi.spyOn(provider, "removeClineFromStack")
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
				if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
				if (command === `${ClineProvider.sideBarId}.focus`) throw new Error("focus failed")
			})

			await vi.advanceTimersByTimeAsync(130_000)

			expect(provider["view"]).toBeUndefined()
			expect(provider["pendingSidebarRecovery"]).toBe(false)
			expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
			expect(provider["webviewRecoveryAttempts"]).toBe(3)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
			expect(remove).not.toHaveBeenCalled()

			const manualView = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
			await provider.resolveWebviewView(manualView)

			expect(provider["view"]).toBe(manualView)
			expect(provider["webviewRecoveryAttempts"]).toBe(0)
			expect(provider["webviewRecoveryFailureReported"]).toBe(false)
			expect(remove).toHaveBeenCalledTimes(1)
			expect(provider.getCurrentTask()).toBeUndefined()
		})

		test.each([false, true])(
			"logs one terminal stop and notification despite repeated ticks (prior retry warning: %s)",
			async (priorWarning) => {
				await provider.resolveWebviewView(mockWebviewView)
				const html = mockWebviewView.webview.html
				const log = vi.spyOn(provider, "log")
				if (priorWarning) {
					provider["reportWebviewRecoveryFailure"]("Initialization failed; retry pending", false)
					expect(provider["webviewRecoveryAttempts"]).toBe(0)
					expect(log).toHaveBeenCalledWith(
						"[Zoo Code] Webview recovery will retry: Initialization failed; retry pending",
					)
				}

				provider["reportWebviewRecoveryFailure"]("Recovery is unavailable")
				expect(log).toHaveBeenCalledWith("[Zoo Code] Webview recovery stopped: Recovery is unavailable")
				await vi.advanceTimersByTimeAsync(300_000)

				expect(provider["webviewRecoveryAttempts"]).toBe(3)
				expect(mockWebviewView.webview.html).toBe(html)
				expect(log.mock.calls.filter(([line]) => line.includes("Webview recovery stopped:"))).toEqual([
					["[Zoo Code] Webview recovery stopped: Recovery is unavailable"],
				])
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
			},
		)

		test.each(["heartbeat", "manual reopen"] as const)(
			"logs a new terminal stop after %s begins a new incident",
			async (reset) => {
				await provider.resolveWebviewView(mockWebviewView)
				const log = vi.spyOn(provider, "log")
				provider["reportWebviewRecoveryFailure"]("First incident")
				if (reset === "heartbeat") provider.updateWebviewHeartbeat()
				else {
					disposeCallback()
					await provider.resolveWebviewView({
						...mockWebviewView,
						webview: { ...mockWebviewView.webview, html: "" },
					})
				}
				expect(provider["webviewRecoveryStopLogged"]).toBe(false)

				provider["reportWebviewRecoveryFailure"]("Second incident")
				await vi.advanceTimersByTimeAsync(300_000)

				expect(log.mock.calls.filter(([line]) => line.includes("Webview recovery stopped:"))).toEqual([
					["[Zoo Code] Webview recovery stopped: First incident"],
					["[Zoo Code] Webview recovery stopped: Second incident"],
				])
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(2)
			},
		)

		test.each(["Retry Interface Recovery", "Reload Window", "Show Logs"] as const)(
			"an old notification action cannot restart a renewed generation: %s",
			async (choice) => {
				await provider.resolveWebviewView(mockWebviewView)
				let choose: (value: string) => void = () => {
					throw new Error("No warning")
				}
				vi.mocked(vscode.window.showWarningMessage).mockImplementation(
					vi.fn().mockReturnValue(
						new Promise<string>((resolve) => {
							choose = resolve
						}),
					),
				)
				provider["reportWebviewRecoveryFailure"]("Old incident")
				const healthy = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
					if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
					if (command === `${ClineProvider.sideBarId}.focus`) await provider.resolveWebviewView(healthy)
				})
				await provider.retryWebviewRecovery()
				choose(choice)
				await vi.advanceTimersByTimeAsync(0)
				expect(provider["webviewRecoveryRequestGeneration"]).toBe(1)
				expect(provider["webviewRecoveryAttempts"]).toBe(1)
				expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.reloadWindow")
				expect(mockOutputChannel.show).toHaveBeenCalledTimes(choice === "Show Logs" ? 1 : 0)
			},
		)

		test.each(["disposed", "stale notification"] as const)("does not renew recovery after %s", async (event) => {
			await provider.resolveWebviewView(mockWebviewView)
			if (event === "disposed") await provider.dispose()
			else provider["webviewRecoveryRequestGeneration"] = 1
			vi.mocked(vscode.commands.executeCommand).mockClear()
			await provider.retryWebviewRecovery(0)
			expect(provider["webviewRecoveryRequestGeneration"]).toBe(event === "disposed" ? 0 : 1)
			expect(vscode.commands.executeCommand).not.toHaveBeenCalled()
		})

		test("an old focus rejection cannot release or stop a newer explicit retry", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			let rejectOldFocus: (error: Error) => void = () => {
				throw new Error("Old focus has not started")
			}
			let finishNewFocus: () => void = () => {
				throw new Error("New focus has not started")
			}
			let focusCount = 0
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
				if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
				if (command === `${ClineProvider.sideBarId}.focus`) {
					focusCount++
					if (focusCount === 1)
						await new Promise<void>((_resolve, reject) => {
							rejectOldFocus = reject
						})
					else
						await new Promise<void>((resolve) => {
							finishNewFocus = resolve
						})
				}
			})
			const old = provider["recreateWebviewHostForRecovery"](mockWebviewView)
			await vi.advanceTimersByTimeAsync(0)
			const retry = provider.retryWebviewRecovery()
			await vi.advanceTimersByTimeAsync(0)
			rejectOldFocus(new Error("obsolete focus rejection"))
			await old
			expect(provider["webviewHostRecoveryInProgress"]).toBe(true)
			expect(provider["pendingSidebarRecovery"]).toBe(true)
			expect(provider["webviewRecoveryAttempts"]).toBe(1)
			expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
			await provider.resolveWebviewView({ ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } })
			finishNewFocus()
			await retry
			expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
		})

		test.each(["resolve", "reject"] as const)(
			"ignores old initialization that completes on the same view after explicit retry: %s",
			async (completion) => {
				let finishHtml: (html: string) => void = () => {
					throw new Error("HTML has not started")
				}
				let rejectHtml: (error: Error) => void = () => {
					throw new Error("HTML has not started")
				}
				provider["getWebviewHtml"] = vi
					.fn()
					.mockImplementationOnce(
						() =>
							new Promise<string>((resolve, reject) => {
								finishHtml = resolve
								rejectHtml = reject
							}),
					)
					.mockResolvedValue("fresh-html")
				const old = provider.resolveWebviewView(mockWebviewView)
				let finishDiscovery: (commands: string[]) => void = () => {
					throw new Error("Discovery has not started")
				}
				vi.mocked(vscode.commands.getCommands).mockImplementationOnce(
					() =>
						new Promise<string[]>((resolve) => {
							finishDiscovery = resolve
						}),
				)
				const retry = provider.retryWebviewRecovery()
				await vi.advanceTimersByTimeAsync(0)
				if (completion === "resolve") finishHtml("obsolete-html")
				else rejectHtml(new Error("obsolete initialization failure"))
				await old
				expect(mockWebviewView.webview.html).toBe("")
				expect(mockWebviewView.webview.onDidReceiveMessage).not.toHaveBeenCalled()
				expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
				const healthy = { ...mockWebviewView, webview: { ...mockWebviewView.webview, html: "" } }
				vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
					if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
					if (command === `${ClineProvider.sideBarId}.focus`) await provider.resolveWebviewView(healthy)
				})
				finishDiscovery([`${ClineProvider.sideBarId}.removeView`, `${ClineProvider.sideBarId}.focus`])
				await retry
				expect(provider["view"]).toBe(healthy)
				expect(healthy.webview.html).toBe("fresh-html")
			},
		)

		test("old hydration cannot change terminal settings after explicit retry renews the same view", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const state = await provider.getState()
			provider["getWebviewHtml"] = vi.fn().mockResolvedValue("fresh-html")
			let finishHydration: (value: typeof state) => void = () => {
				throw new Error("Hydration has not started")
			}
			vi.spyOn(provider, "getState").mockImplementationOnce(
				() =>
					new Promise<typeof state>((resolve) => {
						finishHydration = resolve
					}),
			)
			const old = provider.resolveWebviewView(mockWebviewView)
			await vi.advanceTimersByTimeAsync(0)
			let finishDiscovery: (commands: string[]) => void = () => {
				throw new Error("Discovery has not started")
			}
			vi.mocked(vscode.commands.getCommands).mockImplementationOnce(
				() =>
					new Promise<string[]>((resolve) => {
						finishDiscovery = resolve
					}),
			)
			const retry = provider.retryWebviewRecovery()
			await vi.advanceTimersByTimeAsync(0)
			const terminal = vi.spyOn(Terminal, "setTerminalProfile")
			finishHydration({ ...state, terminalProfile: "obsolete-profile" })
			await old
			expect(terminal).not.toHaveBeenCalled()
			vi.mocked(vscode.commands.executeCommand).mockImplementation(async (command) => {
				if (command === `${ClineProvider.sideBarId}.removeView`) disposeCallback()
				if (command === `${ClineProvider.sideBarId}.focus`)
					await provider.resolveWebviewView({
						...mockWebviewView,
						webview: { ...mockWebviewView.webview, html: "" },
					})
			})
			finishDiscovery([`${ClineProvider.sideBarId}.removeView`, `${ClineProvider.sideBarId}.focus`])
			await retry
			expect(terminal).not.toHaveBeenCalledWith("obsolete-profile")
		})

		test.each(["Reload Window", "Show Logs"] as const)(
			"runs only the selected recovery action: %s",
			async (action) => {
				await provider.resolveWebviewView(mockWebviewView)
				vi.mocked(vscode.commands.getCommands).mockResolvedValue([])
				vi.mocked(vscode.window.showWarningMessage).mockImplementation(vi.fn().mockResolvedValue(action))

				await vi.advanceTimersByTimeAsync(130_000)

				if (action === "Reload Window")
					expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.reloadWindow")
				if (action === "Show Logs") {
					expect(mockOutputChannel.show).toHaveBeenCalledTimes(1)
					expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.reloadWindow")
				}
			},
		)

		test("ignores an old Reload Window choice after a heartbeat returns", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			vi.mocked(vscode.commands.getCommands).mockResolvedValue([])
			let choose: (value: string) => void = () => {
				throw new Error("Notification not shown")
			}
			const choice = new Promise<string>((resolve) => {
				choose = resolve
			})
			vi.mocked(vscode.window.showWarningMessage).mockImplementation(vi.fn().mockReturnValue(choice))
			await vi.advanceTimersByTimeAsync(130_000)

			provider.updateWebviewHeartbeat()
			choose("Reload Window")
			await vi.advanceTimersByTimeAsync(0)

			expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.reloadWindow")
		})

		test("offers a fresh actionable warning when one heartbeat is followed by another stall", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			vi.mocked(vscode.commands.getCommands).mockResolvedValue([])
			let chooseOld: (value: string) => void = () => {
				throw new Error("Notification not shown")
			}
			const oldChoice = new Promise<string>((resolve) => {
				chooseOld = resolve
			})
			vi.mocked(vscode.window.showWarningMessage).mockImplementationOnce(vi.fn().mockReturnValue(oldChoice))
			await vi.advanceTimersByTimeAsync(130_000)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)

			provider.updateWebviewHeartbeat()
			expect(provider["webviewRecoveryAttempts"]).toBe(3)
			chooseOld("Reload Window")
			await vi.advanceTimersByTimeAsync(0)
			expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.reloadWindow")

			vi.mocked(vscode.window.showWarningMessage).mockImplementation(vi.fn().mockResolvedValue("Reload Window"))
			await vi.advanceTimersByTimeAsync(170_000)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(2)
			expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.reloadWindow")
			await vi.advanceTimersByTimeAsync(240_000)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(2)
		})

		test("keeps the Reload Window action available after visibility grace resets", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			vi.mocked(vscode.commands.getCommands).mockResolvedValue([])
			let choose: (value: string) => void = () => {
				throw new Error("Notification not shown")
			}
			const choice = new Promise<string>((resolve) => {
				choose = resolve
			})
			vi.mocked(vscode.window.showWarningMessage).mockImplementation(vi.fn().mockReturnValue(choice))
			await vi.advanceTimersByTimeAsync(130_000)

			visibilityCallback()
			choose("Reload Window")
			await vi.advanceTimersByTimeAsync(0)

			expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.reloadWindow")
		})

		test("waits for the final HTML attempt to settle before reporting the limit", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider["webviewRecoveryAttempts"] = 2
			let rejectHtml: (error: Error) => void = () => {
				throw new Error("HTML not requested")
			}
			const html = new Promise<string>((_resolve, reject) => {
				rejectHtml = reject
			})
			provider["getWebviewHtml"] = vi.fn<(webview: vscode.Webview) => Promise<string>>().mockReturnValue(html)
			await vi.advanceTimersByTimeAsync(240_000)
			expect(provider["webviewRecoveryAttempts"]).toBe(3)
			expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()

			rejectHtml(new Error("cannot generate"))
			await vi.advanceTimersByTimeAsync(60_000)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
		})

		test("bounds failed HTML generation and reports the exhausted budget once", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const generate = vi.fn().mockRejectedValue(new Error("cannot generate"))
			provider["getWebviewHtml"] = generate
			const assignHtml = trackHtmlAssignments()

			await vi.advanceTimersByTimeAsync(600_000)

			expect(generate).toHaveBeenCalledTimes(3)
			expect(assignHtml).not.toHaveBeenCalled()
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
		})

		test("does not replenish attempts in a mount-heartbeat-crash loop", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const assignHtml = trackHtmlAssignments()
			for (let attempt = 0; attempt < 3; attempt++) {
				await vi.advanceTimersByTimeAsync(120_000)
				provider.updateWebviewHeartbeat()
			}
			await vi.advanceTimersByTimeAsync(240_000)

			expect(assignHtml).toHaveBeenCalledTimes(3)
			expect(provider["webviewRecoveryAttempts"]).toBe(3)
			expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
		})

		test("gives a user-opened replacement a fresh budget after unavailable host recovery", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			vi.mocked(vscode.commands.getCommands).mockResolvedValue([])
			const generateHtml = vi.fn(provider["getWebviewHtml"].bind(provider))
			provider["getWebviewHtml"] = generateHtml

			await vi.advanceTimersByTimeAsync(130_000)
			expect(generateHtml).toHaveBeenCalledTimes(1)
			expect(provider["webviewRecoveryAttempts"]).toBe(3)

			disposeCallback()
			const replacementView = {
				...mockWebviewView,
				webview: { ...mockWebviewView.webview, html: "" },
			}
			await provider.resolveWebviewView(replacementView)
			const htmlAfterResolve = replacementView.webview.html
			generateHtml.mockClear()

			await vi.advanceTimersByTimeAsync(60_000)
			expect(replacementView.webview.html).toBe(htmlAfterResolve)
			await vi.advanceTimersByTimeAsync(60_000)

			expect(generateHtml).toHaveBeenCalledTimes(1)
			expect(replacementView.webview.html).not.toBe(htmlAfterResolve)
			expect(replacementView.webview.html).toContain("<title>Zoo Code</title>")
		})

		test("does not reload while the view is hidden even when the heartbeat is stale", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
			const htmlAfterResolve = mockWebviewView.webview.html
			const log = vi.spyOn(provider, "log")

			await vi.advanceTimersByTimeAsync(180_000)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
			expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Webview heartbeat stale"))
		})

		test("resets the grace window when the view becomes visible", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })
			const htmlAfterResolve = mockWebviewView.webview.html

			await vi.advanceTimersByTimeAsync(120_000)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			Object.defineProperty(mockWebviewView, "visible", { value: true, configurable: true })
			visibilityCallback()
			const htmlAfterBecomingVisible = mockWebviewView.webview.html

			await vi.advanceTimersByTimeAsync(60_000)
			expect(mockWebviewView.webview.html).toBe(htmlAfterBecomingVisible)

			// Watchdog ticks every 60s; 120s after the flip the heartbeat is stale again.
			await vi.advanceTimersByTimeAsync(60_000)
			expect(mockWebviewView.webview.html).not.toBe(htmlAfterBecomingVisible)
		})

		test("restarts the grace window when a tick gap shows the host slept", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			// One ordinary tick, then a wall-clock jump past the stale
			// threshold before the next tick. The gap means the host slept
			// while both timers were paused, not that the renderer died.
			await vi.advanceTimersByTimeAsync(60_000)
			vi.setSystemTime(Date.now() + 120_000)
			await vi.advanceTimersByTimeAsync(60_000)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			// The grace window restarted at the post-sleep tick, so the
			// watchdog still reloads once the heartbeat genuinely goes stale.
			await vi.advanceTimersByTimeAsync(60_000)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			await vi.advanceTimersByTimeAsync(60_000)
			expect(mockWebviewView.webview.html).not.toBe(htmlAfterResolve)
		})

		test("stops watching after the provider is disposed", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			await provider.dispose()
			await vi.advanceTimersByTimeAsync(180_000)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("stops watching and clears the view when the sidebar webview is disposed", async () => {
			mockWebviewView.webview.onDidReceiveMessage = vi.fn(() => ({ dispose: vi.fn() }))
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html
			const epochBefore = provider["webviewRecoveryEpoch"]
			const trackedDisposables = [...provider["webviewDisposables"]]
			expect(trackedDisposables).not.toHaveLength(0)
			const disposeSpies = trackedDisposables.map((disposable) => vi.spyOn(disposable, "dispose"))

			// Precondition: the watchdog interval was actually scheduled, so the
			// null check below proves disposal stopped it rather than it never
			// having started.
			expect(provider["webviewWatchdogInterval"]).not.toBeNull()

			// The provider outlives a disposed sidebar view; VS Code re-resolves
			// a fresh view later. Disposal must stop the watchdog and drop the
			// stale view reference so no recovery reload targets the dead view.
			disposeCallback()
			expect(provider["webviewWatchdogInterval"]).toBeNull()
			expect(provider["view"]).toBeUndefined()
			expect(provider["webviewDisposables"]).toHaveLength(0)
			for (const disposeSpy of disposeSpies) {
				expect(disposeSpy).toHaveBeenCalled()
			}
			expect(provider["webviewRecoveryEpoch"]).toBe(epochBefore + 1)

			await vi.advanceTimersByTimeAsync(180_000)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("does not stack watchdog intervals when resolveWebviewView runs again", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const timersAfterFirstResolve = vi.getTimerCount()
			await provider.resolveWebviewView(mockWebviewView)
			expect(vi.getTimerCount()).toBe(timersAfterFirstResolve)

			// Each watchdog reload regenerates the HTML once, so calls after this point count reloads.
			const regenerate = vi.fn(provider["getWebviewHtml"].bind(provider))
			provider["getWebviewHtml"] = regenerate

			await vi.advanceTimersByTimeAsync(120_000)

			expect(regenerate).toHaveBeenCalledTimes(1)
		})

		test("logs when regenerating the reload HTML fails", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider["getWebviewHtml"] = vi.fn().mockRejectedValue(new Error("regen boom"))
			;(mockOutputChannel.appendLine as ReturnType<typeof vi.fn>).mockClear()

			await vi.advanceTimersByTimeAsync(120_000)

			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("[Zoo Code] Failed to reload webview: regen boom"),
			)
		})

		test("logs and keeps the webview html when the recovery reload rejects", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html
			// The watchdog reload no longer goes through a VS Code command; stub
			// the recovery HTML regeneration itself to reject.
			provider["getWebviewHtml"] = vi.fn().mockRejectedValue(new Error("reload boom"))
			;(mockOutputChannel.appendLine as ReturnType<typeof vi.fn>).mockClear()

			await vi.advanceTimersByTimeAsync(120_000)

			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("[Zoo Code] Failed to reload webview: reload boom"),
			)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("does not reassign html when the provider is disposed mid-recovery", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						finishReload = resolve
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			await provider.dispose()
			finishReload("<!DOCTYPE html><html><body>recovered</body></html>")
			await vi.advanceTimersByTimeAsync(0)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("does not reassign html when the sidebar view is disposed mid-recovery", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			// Defer the recovery reload's own HTML generation so the test proves
			// the disposal lands while recovery is in flight, not before it starts.
			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						finishReload = resolve
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			// The stale heartbeat started a recovery reload, and its HTML
			// generation is still pending.
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			disposeCallback()
			finishReload("<!DOCTYPE html><html><body>recovered</body></html>")
			await vi.advanceTimersByTimeAsync(0)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("does not reassign html when the watched view is replaced mid-recovery", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			// Defer the recovery reload's own HTML generation so the test proves
			// the replacement lands while recovery is in flight, not before it
			// starts.
			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						finishReload = resolve
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			// The stale heartbeat started a recovery reload, and its HTML
			// generation is still pending.
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			// VS Code re-resolves a fresh view (e.g. sidebar re-opened) while the
			// recovery reload for the old view is still awaiting its HTML.
			// @ts-ignore - accessing private property for testing
			provider.view = {
				webview: {
					postMessage: vi.fn(),
					html: "",
					options: {},
					onDidReceiveMessage: vi.fn(),
					asWebviewUri: vi.fn(),
					cspSource: "vscode-webview://test-csp-source",
				},
				visible: true,
			}

			finishReload("<!DOCTYPE html><html><body>recovered</body></html>")
			await vi.advanceTimersByTimeAsync(0)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("skips the recovery reload when a heartbeat arrives while regenerating HTML", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						finishReload = resolve
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			// The renderer process reported in again while the recovery HTML was
			// still being generated, so the webview is alive and must not reload.
			provider.updateWebviewHeartbeat()

			finishReload("<!DOCTYPE html><html><body>recovered</body></html>")
			await vi.advanceTimersByTimeAsync(0)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("skips the recovery reload when two heartbeats land in the same millisecond during recovery", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						finishReload = resolve
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			// Pin the clock to the timestamp captured before recovery: both
			// heartbeats stamp the same millisecond, so a timestamp comparison
			// would see no change, but the heartbeat revision moved, so the
			// reload must still be skipped.
			const heartbeatAtCapture = provider["lastWebviewHeartbeatAt"]
			const nowSpy = vi.spyOn(Date, "now").mockReturnValue(heartbeatAtCapture)
			provider.updateWebviewHeartbeat()
			expect(provider["lastWebviewHeartbeatAt"]).toBe(heartbeatAtCapture)
			provider.updateWebviewHeartbeat()
			expect(provider["lastWebviewHeartbeatAt"]).toBe(heartbeatAtCapture)
			nowSpy.mockRestore()

			finishReload("<!DOCTYPE html><html><body>recovered</body></html>")
			await vi.advanceTimersByTimeAsync(0)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("skips the recovery reload when the view hides while regenerating HTML", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						finishReload = resolve
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)

			// The view hid while the recovery HTML was still being generated; a
			// hidden webview throttles heartbeats, so the stale heartbeat no
			// longer proves a dead renderer.
			Object.defineProperty(mockWebviewView, "visible", { value: false, configurable: true })

			finishReload("<!DOCTYPE html><html><body>recovered</body></html>")
			await vi.advanceTimersByTimeAsync(0)

			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
		})

		test("does not start a second recovery while one is in flight and recovers after a failure", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			// The first recovery blocks on a controlled pending generation; the
			// retry (second call) gets its own deferred generation.
			let failFirst: (error: Error) => void = () => {}
			let finishRetry: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi
				.fn()
				.mockImplementationOnce(
					() =>
						new Promise<string>((_resolve, reject) => {
							failFirst = reject
						}),
				)
				.mockImplementationOnce(
					() =>
						new Promise<string>((resolve) => {
							finishRetry = resolve
						}),
				)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)

			// The watchdog ticks again while the first recovery still awaits
			// its HTML; no second generation may start for the same view.
			await vi.advanceTimersByTimeAsync(60_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)

			// The pending generation rejects; the finally block must clear the
			// in-flight state so a later watchdog tick can start a fresh
			// recovery instead of being blocked forever.
			failFirst(new Error("reload boom"))
			await vi.advanceTimersByTimeAsync(0)

			await vi.advanceTimersByTimeAsync(60_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(2)

			// The retry's generation resolves with fresh HTML and must land in
			// the webview.
			finishRetry("<!DOCTYPE html><html><body>recovered-retry</body></html>")
			await vi.advanceTimersByTimeAsync(0)
			expect(mockWebviewView.webview.html).toContain("recovered-retry")
		})

		test("lets the replacement view's recovery start while a stale one is pending", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html

			// Each recovery generation gets its own deferred finish callback.
			const generations: Array<{ finish: (html: string) => void }> = []
			provider["getWebviewHtml"] = vi.fn().mockImplementation(
				() =>
					new Promise<string>((resolve) => {
						generations.push({ finish: resolve })
					}),
			)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)

			// The sidebar view is disposed (bumping webviewRecoveryEpoch) and a
			// replacement view takes over while recovery A's HTML generation is
			// still pending, making A stale.
			disposeCallback()
			// @ts-ignore - accessing private property for testing
			provider.view = {
				webview: {
					postMessage: vi.fn(),
					html: "",
					options: {},
					onDidReceiveMessage: vi.fn(),
					asWebviewUri: vi.fn(),
					cspSource: "vscode-webview://test-csp-source",
				},
				visible: true,
			}
			const replacementEpoch = provider["webviewRecoveryEpoch"]

			// Recovery B for the new view must start even though A is still
			// pending: the in-flight guard is scoped to the epoch.
			void provider["reloadWebviewForRecovery"]()
			await vi.advanceTimersByTimeAsync(0)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(2)

			// A's completion is stale: it must not reassign the old view's html,
			// and its finally must NOT release the ownership B took.
			generations[0].finish("<!DOCTYPE html><html><body>stale-A</body></html>")
			await vi.advanceTimersByTimeAsync(0)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
			expect(provider["webviewRecoveryInFlightEpoch"]).toBe(replacementEpoch)

			// B completes and lands its HTML on the new view, then releases
			// ownership so future recoveries can start.
			generations[1].finish("<!DOCTYPE html><html><body>recovered-B</body></html>")
			await vi.advanceTimersByTimeAsync(0)
			// @ts-ignore - accessing private property for testing
			expect(provider.view.webview.html).toContain("recovered-B")
			expect(provider["webviewRecoveryInFlightEpoch"]).toBeUndefined()
		})

		test("advances the recovery epoch when resolveWebviewView replaces the view and lets the new recovery start", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const htmlAfterResolve = mockWebviewView.webview.html
			const epochBeforeReplacement = provider["webviewRecoveryEpoch"]

			// Recovery generations get their own deferred finish callbacks; the
			// replacement view's initial HTML generation resolves immediately so
			// resolveWebviewView can complete.
			const generations: Array<{ finish: (html: string) => void }> = []
			provider["getWebviewHtml"] = vi
				.fn()
				.mockImplementationOnce(
					() =>
						new Promise<string>((resolve) => {
							generations.push({ finish: resolve })
						}),
				)
				.mockImplementationOnce(() => Promise.resolve("<!DOCTYPE html><html><body>view2-initial</body></html>"))
				.mockImplementation(
					() =>
						new Promise<string>((resolve) => {
							generations.push({ finish: resolve })
						}),
				)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)

			// VS Code re-resolves a DIFFERENT view without a disposal in between
			// (the gap path): the epoch must advance so the stale recovery can
			// neither block nor reassign the replacement view's recovery.
			const mockWebviewView2 = {
				webview: {
					postMessage: vi.fn(),
					html: "",
					options: {},
					onDidReceiveMessage: vi.fn(),
					asWebviewUri: vi.fn(),
					cspSource: "vscode-webview://test-csp-source",
				},
				visible: true,
				onDidDispose: vi.fn(),
				onDidChangeVisibility: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
			} as unknown as vscode.WebviewView
			await provider.resolveWebviewView(mockWebviewView2)
			expect(provider["webviewRecoveryEpoch"]).toBe(epochBeforeReplacement + 1)

			// Recovery B for the replacement view starts immediately, unblocked
			// by A's still-pending generation.
			void provider["reloadWebviewForRecovery"]()
			await vi.advanceTimersByTimeAsync(0)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(3)

			// A's completion is stale: the old view's html is untouched and A's
			// finally does not release the ownership B took.
			generations[0].finish("<!DOCTYPE html><html><body>stale-A</body></html>")
			await vi.advanceTimersByTimeAsync(0)
			expect(mockWebviewView.webview.html).toBe(htmlAfterResolve)
			expect(provider["webviewRecoveryInFlightEpoch"]).toBe(provider["webviewRecoveryEpoch"])

			// B completes and lands its HTML on the replacement view, then
			// releases ownership.
			generations[1].finish("<!DOCTYPE html><html><body>recovered-B</body></html>")
			await vi.advanceTimersByTimeAsync(0)
			expect(mockWebviewView2.webview.html).toContain("recovered-B")
			expect(provider["webviewRecoveryInFlightEpoch"]).toBeUndefined()
		})

		test("does not advance the recovery epoch when the same view is re-resolved and keeps the pending recovery intact", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const epochAfterFirstResolve = provider["webviewRecoveryEpoch"]

			// Recovery A blocks on a controlled pending generation; the same
			// view's re-resolve initial HTML resolves immediately.
			let finishReload: (html: string) => void = () => {}
			provider["getWebviewHtml"] = vi
				.fn()
				.mockImplementationOnce(
					() =>
						new Promise<string>((resolve) => {
							finishReload = resolve
						}),
				)
				.mockImplementation(() =>
					Promise.resolve("<!DOCTYPE html><html><body>same-view-reresolve</body></html>"),
				)

			await vi.advanceTimersByTimeAsync(120_000)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(1)

			// Re-resolving the SAME view must not bump the epoch nor disrupt the
			// pending recovery that belongs to it.
			await provider.resolveWebviewView(mockWebviewView)
			expect(provider["webviewRecoveryEpoch"]).toBe(epochAfterFirstResolve)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(2)
			expect(provider["webviewRecoveryInFlightEpoch"]).toBe(epochAfterFirstResolve)

			// A still owns the view across the re-resolve: another recovery
			// attempt is blocked until A settles.
			void provider["reloadWebviewForRecovery"]()
			await vi.advanceTimersByTimeAsync(0)
			expect(provider["getWebviewHtml"]).toHaveBeenCalledTimes(2)

			// A settles cleanly: the re-resolve restarted the watchdog, which
			// re-stamped the heartbeat, so the revision guard (not the epoch)
			// skips the stale assignment; the ownership A held is released.
			finishReload("<!DOCTYPE html><html><body>recovered-A</body></html>")
			await vi.advanceTimersByTimeAsync(0)
			expect(mockWebviewView.webview.html).toContain("same-view-reresolve")
			expect(provider["webviewRecoveryInFlightEpoch"]).toBeUndefined()
		})

		test("reloads only its own webview when multiple providers are active", async () => {
			// Structural stand-in for the VS Code webview API surface this scenario
			// exercises, same as the mockContext cast below.
			const mockWebviewViewB = {
				webview: {
					postMessage: vi.fn(),
					html: "",
					options: {},
					onDidReceiveMessage: vi.fn(),
					asWebviewUri: vi.fn(),
					cspSource: "vscode-webview://test-csp-source",
				},
				visible: true,
				onDidDispose: vi.fn(),
				onDidChangeVisibility: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
			} as unknown as vscode.WebviewView
			const providerB = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				await provider.resolveWebviewView(mockWebviewView)
				await providerB.resolveWebviewView(mockWebviewViewB)

				const htmlBeforeA = mockWebviewView.webview.html
				const htmlBeforeB = mockWebviewViewB.webview.html

				// The pre-PR reload path fired the global
				// workbench.action.webview.reloadWebviewAction command, which
				// resets every webview. The html assertions below cannot catch a
				// regression back to that command because the vscode mock
				// swallows executeCommand without touching any view, so also
				// assert the global command was never invoked.
				const executeCommandMock = vscode.commands.executeCommand as ReturnType<typeof vi.fn>

				await vi.advanceTimersByTimeAsync(119_000)
				// B's view is still alive; refresh its heartbeat so a stale one
				// would reload it too, leaving only A's watchdog to fire.
				await webviewMessageHandler(providerB, { type: "webviewHeartbeat", timestamp: Date.now() })
				await vi.advanceTimersByTimeAsync(1_000)

				expect(mockWebviewView.webview.html).not.toBe(htmlBeforeA)
				expect(mockWebviewViewB.webview.html).toBe(htmlBeforeB)
				expect(executeCommandMock).not.toHaveBeenCalledWith("workbench.action.webview.reloadWebviewAction")
			} finally {
				await providerB.dispose()
			}
		})

		describe("tab panel (WebviewPanel shape)", () => {
			let viewStateCallback: () => void
			// Structural stand-in for the VS Code webview API surface this
			// scenario exercises, same as the mockWebviewViewB cast below.
			let mockWebviewPanel: vscode.WebviewPanel

			beforeEach(() => {
				// WebviewPanel-shaped stand-in: same webview surface, but the
				// visibility listener is onDidChangeViewState instead of
				// onDidChangeVisibility, matching resolveWebviewView's tab branch.
				mockWebviewPanel = {
					webview: {
						postMessage: vi.fn(),
						html: "",
						options: {},
						onDidReceiveMessage: vi.fn(),
						asWebviewUri: vi.fn(),
						cspSource: "vscode-webview://test-csp-source",
					},
					visible: true,
					onDidDispose: vi.fn().mockImplementation(() => ({ dispose: vi.fn() })),
					onDidChangeViewState: vi.fn().mockImplementation((cb: () => void) => {
						viewStateCallback = cb
						return { dispose: vi.fn() }
					}),
					dispose: vi.fn(),
					reveal: vi.fn(),
				} as unknown as vscode.WebviewPanel
			})

			test("disposes the current tab provider and its watchdog registration", async () => {
				const onDispose: Array<() => unknown> = []
				const registration = { dispose: vi.fn() }
				vi.mocked(mockWebviewPanel.onDidDispose).mockImplementation((listener, _thisArg, disposables) => {
					onDispose.push(listener)
					const disposable = onDispose.length === 1 ? registration : { dispose: vi.fn() }
					disposables?.push(disposable)
					return disposable
				})
				await provider.resolveWebviewView(mockWebviewPanel)
				expect(provider["webviewWatchdogInterval"]).not.toBeNull()
				const dispose = vi.spyOn(provider, "dispose")
				const html = mockWebviewPanel.webview.html

				await onDispose[0]()

				expect(dispose).toHaveBeenCalledTimes(1)
				expect(provider["_disposed"]).toBe(true)
				expect(provider["webviewWatchdogInterval"]).toBeNull()
				expect(registration.dispose).toHaveBeenCalledTimes(1)
				await vi.advanceTimersByTimeAsync(600_000)
				expect(mockWebviewPanel.webview.html).toBe(html)
			})

			test.each([false, true])(
				"replaces the tab host without disposing its provider or task (interrupted: %s)",
				async (interrupted) => {
					const callbacks: Array<() => unknown> = []
					vi.mocked(mockWebviewPanel.onDidDispose).mockImplementation((listener) => {
						callbacks.push(listener)
						return { dispose: vi.fn() }
					})
					vi.mocked(mockWebviewPanel.dispose).mockImplementation(() => {
						callbacks.forEach((callback) => callback())
					})
					mockWebviewPanel.title = "Zoo Code task"
					await provider.resolveWebviewView(mockWebviewPanel)
					const task = new Task(defaultTaskOptions)
					Object.assign(task, { abort: interrupted })
					provider["taskRegistry"].push(task)
					const evict = vi.spyOn(provider, "evictCurrentTask")
					const remove = vi.spyOn(provider, "removeClineFromStack")
					const replacement = {
						...mockWebviewPanel,
						webview: { ...mockWebviewPanel.webview, html: "" },
						onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
						dispose: vi.fn(),
					}
					vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(replacement)

					await vi.advanceTimersByTimeAsync(130_000)

					expect(mockWebviewPanel.dispose).toHaveBeenCalledTimes(1)
					expect(provider["view"]).toBe(replacement)
					expect(provider["_disposed"]).toBe(false)
					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(provider["webviewRecoveryAttempts"]).toBe(1)
					expect(provider.getCurrentTask()).toBe(task)
					expect(evict).not.toHaveBeenCalled()
					expect(remove).not.toHaveBeenCalled()
					expect(task.dispose).not.toHaveBeenCalled()
					expect(task.abortTask).not.toHaveBeenCalled()
					expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
						`${ClineProvider.sideBarId}.removeView`,
					)
				},
			)

			test("explicit retry replaces an exhausted tab without evicting its interrupted task", async () => {
				await provider.resolveWebviewView(mockWebviewPanel)
				const task = new Task(defaultTaskOptions)
				Object.assign(task, { abort: true })
				provider["taskRegistry"].push(task)
				const remove = vi.spyOn(provider, "removeClineFromStack")
				provider["reportWebviewRecoveryFailure"]("Exhausted incident")
				const healthy = replacementPanel()
				vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(healthy)
				await provider.retryWebviewRecovery()
				expect(provider["view"]).toBe(healthy)
				expect(provider["webviewRecoveryAttempts"]).toBe(1)
				expect(provider.getCurrentTask()).toBe(task)
				expect(remove).not.toHaveBeenCalled()
				expect(task.dispose).not.toHaveBeenCalled()
				expect(task.abortTask).not.toHaveBeenCalled()
			})

			test("keeps the old tab and its task when replacement resolution fails before publication", async () => {
				await provider.resolveWebviewView(mockWebviewPanel)
				const task = new Task(defaultTaskOptions)
				provider["taskRegistry"].push(task)
				const replacement = { ...mockWebviewPanel, dispose: vi.fn() }
				vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(replacement)
				vi.spyOn(provider, "resolveWebviewView").mockRejectedValue(new Error("resolver unavailable"))

				await provider["recreateWebviewHostForRecovery"](mockWebviewPanel)

				expect(mockWebviewPanel.dispose).not.toHaveBeenCalled()
				expect(replacement.dispose).toHaveBeenCalledTimes(1)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(provider["view"]).toBe(mockWebviewPanel)
				expect(provider.getCurrentTask()).toBe(task)
				expect(task.dispose).not.toHaveBeenCalled()
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
			})

			function replacementPanel() {
				return {
					...mockWebviewPanel,
					webview: {
						...mockWebviewPanel.webview,
						html: "",
						onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
					},
					onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
					dispose: vi.fn(),
				}
			}

			test.each(["HTML generation", "state hydration"] as const)(
				"retries a published tab after failed %s without disposing its interrupted task",
				async (stage) => {
					await provider.resolveWebviewView(mockWebviewPanel)
					const task = new Task(defaultTaskOptions)
					Object.assign(task, { abort: true })
					provider["taskRegistry"].push(task)
					const remove = vi.spyOn(provider, "removeClineFromStack")
					provider["getWebviewHtml"] = vi.fn().mockResolvedValue("recovered-html")
					await provider["reloadWebviewForRecovery"]()
					const failed = replacementPanel()
					const healthy = replacementPanel()
					vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(failed).mockReturnValue(healthy)
					if (stage === "HTML generation") {
						vi.mocked(provider["getWebviewHtml"]).mockRejectedValueOnce(new Error("HTML failed"))
					} else {
						vi.spyOn(provider, "getState").mockRejectedValueOnce(new Error("hydration failed"))
					}
					await vi.advanceTimersByTimeAsync(10_000)

					expect(provider["view"]).toBe(failed)
					expect(failed.webview.onDidReceiveMessage).not.toHaveBeenCalled()
					expect(failed.dispose).not.toHaveBeenCalled()
					expect(provider["webviewWatchdogInterval"]).not.toBeNull()
					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(provider["webviewRecoveryAttempts"]).toBe(1)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
					expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
						expect.stringContaining("interface is not responding"),
						"Retry Interface Recovery",
						"Reload Window",
						"Show Logs",
					)
					expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
						expect.stringContaining("Failed to initialize replacement tab"),
					)

					await vi.advanceTimersByTimeAsync(130_000)

					expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2)
					expect(provider["view"]).toBe(healthy)
					// The provider and focus tracker each install one message listener.
					expect(healthy.webview.onDidReceiveMessage).toHaveBeenCalledTimes(2)
					expect(failed.dispose).toHaveBeenCalledTimes(1)
					expect(provider["webviewRecoveryAttempts"]).toBe(2)
					expect(provider.getCurrentTask()).toBe(task)
					expect(provider["_disposed"]).toBe(false)
					expect(remove).not.toHaveBeenCalled()
					expect(task.dispose).not.toHaveBeenCalled()
					expect(task.abortTask).not.toHaveBeenCalled()
				},
			)

			test.each(["disposed", "replaced"] as const)(
				"does not restart a stale replacement watchdog after the provider is %s",
				async (event) => {
					await provider.resolveWebviewView(mockWebviewPanel)
					provider["getWebviewHtml"] = vi.fn().mockResolvedValue("recovered-html")
					await provider["reloadWebviewForRecovery"]()
					let rejectHtml: (error: Error) => void = () => {
						throw new Error("Replacement HTML generation has not started")
					}
					vi.mocked(provider["getWebviewHtml"]).mockImplementationOnce(
						() =>
							new Promise<string>((_resolve, reject) => {
								rejectHtml = reject
							}),
					)
					const failed = replacementPanel()
					vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(failed)
					await vi.advanceTimersByTimeAsync(10_000)
					expect(provider["view"]).toBe(failed)
					if (event === "disposed") await provider.dispose()
					else await provider.resolveWebviewView(replacementPanel())
					const watchdog = provider["webviewWatchdogInterval"]
					rejectHtml(new Error("stale HTML failure"))
					await vi.advanceTimersByTimeAsync(0)
					expect(provider["webviewWatchdogInterval"]).toBe(watchdog)
					expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
					expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
				},
			)

			test("bounds repeated published-tab initialization failures and keeps the task available", async () => {
				await provider.resolveWebviewView(mockWebviewPanel)
				const task = new Task(defaultTaskOptions)
				provider["taskRegistry"].push(task)
				provider["getWebviewHtml"] = vi.fn().mockResolvedValue("recovered-html")
				vi.mocked(vscode.window.createWebviewPanel).mockImplementation(() => {
					const replacement = replacementPanel()
					// Fail after publication, before any message listener is installed.
					vi.spyOn(provider, "getState").mockRejectedValueOnce(new Error("hydration failed"))
					return replacement
				})

				await vi.advanceTimersByTimeAsync(720_000)

				expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(3)
				expect(provider["webviewRecoveryAttempts"]).toBe(3)
				expect(provider["webviewHostRecoveryInProgress"]).toBe(false)
				expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1)
				expect(
					vi
						.mocked(mockOutputChannel.appendLine)
						.mock.calls.filter(([line]) => line.includes("Webview recovery stopped:")),
				).toHaveLength(1)
				expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
					expect.stringContaining(
						"Webview recovery stopped: Recovery attempt limit reached without sustained heartbeats",
					),
				)
				expect(provider["_disposed"]).toBe(false)
				expect(provider.getCurrentTask()).toBe(task)
				expect(task.dispose).not.toHaveBeenCalled()
				expect(task.abortTask).not.toHaveBeenCalled()
			})

			test("reloads the tab webview when the heartbeat is stale and the tab is visible", async () => {
				await provider.resolveWebviewView(mockWebviewPanel)
				const htmlAfterResolve = mockWebviewPanel.webview.html

				await vi.advanceTimersByTimeAsync(120_000)

				expect(mockWebviewPanel.webview.html).not.toBe(htmlAfterResolve)
				expect(mockWebviewPanel.webview.html).toContain("<title>Zoo Code</title>")
			})

			test("does not reload a hidden tab even when the heartbeat is stale", async () => {
				await provider.resolveWebviewView(mockWebviewPanel)
				Object.defineProperty(mockWebviewPanel, "visible", { value: false, configurable: true })
				const htmlAfterResolve = mockWebviewPanel.webview.html

				await vi.advanceTimersByTimeAsync(180_000)

				expect(mockWebviewPanel.webview.html).toBe(htmlAfterResolve)
			})

			test("resets the grace window when the tab becomes visible", async () => {
				await provider.resolveWebviewView(mockWebviewPanel)
				Object.defineProperty(mockWebviewPanel, "visible", { value: false, configurable: true })
				const htmlAfterResolve = mockWebviewPanel.webview.html

				await vi.advanceTimersByTimeAsync(120_000)
				expect(mockWebviewPanel.webview.html).toBe(htmlAfterResolve)

				Object.defineProperty(mockWebviewPanel, "visible", { value: true, configurable: true })
				viewStateCallback()
				const htmlAfterBecomingVisible = mockWebviewPanel.webview.html

				await vi.advanceTimersByTimeAsync(60_000)
				expect(mockWebviewPanel.webview.html).toBe(htmlAfterBecomingVisible)

				// Watchdog ticks every 60s; 120s after the flip the heartbeat is stale again.
				await vi.advanceTimersByTimeAsync(60_000)
				expect(mockWebviewPanel.webview.html).not.toBe(htmlAfterBecomingVisible)
			})
		})
	})

	// Provider lookups run in the extension host, so configured endpoints must never reach the CSP.
	test("keeps configured provider endpoints out of the CSP", async () => {
		const state = await provider.getState()
		vi.spyOn(provider, "getState").mockResolvedValue({
			...state,
			apiConfiguration: {
				...state.apiConfiguration,
				openRouterBaseUrl: "https://evil.example;script-src 'unsafe-inline'\"><script>attack()</script>",
				requestyBaseUrl: "https://requesty.example",
			},
		})

		const html = await provider["getWebviewHtml"](mockWebviewView.webview)
		const csp = html.match(
			/http-equiv="Content-Security-Policy" content="([\s\S]*?)">\s*<link rel="stylesheet"/,
		)?.[1]

		expect(csp).toBeDefined()
		expect(csp).toContain("connect-src vscode-webview://test-csp-source ")
		expect(csp).toContain("connect-src vscode-webview://test-csp-source https://us.i.posthog.com;")
		expect(csp).not.toContain("evil.example")
		expect(csp).not.toContain("requesty")
		expect(csp).not.toContain("openrouter")
		expect(csp?.match(/script-src /g)).toHaveLength(1)
		expect(html).not.toContain("attack()")
	})

	test("resolveWebviewView uses extension assets in development without probing a local server", async () => {
		const developmentContext = { ...mockContext, extensionMode: vscode.ExtensionMode.Development }
		provider = new ClineProvider(
			developmentContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(developmentContext),
			new WebviewFocusTracker(),
		)
		vi.mocked(axios.get).mockClear()

		await provider.resolveWebviewView(mockWebviewView)

		expect(mockWebviewView.webview.options).toEqual({
			enableScripts: true,
			localResourceRoots: [mockContext.extensionUri],
		})

		expect(mockWebviewView.webview.html).toContain("<!DOCTYPE html>")
		expect(vscode.Uri.joinPath).toHaveBeenCalledWith(
			mockContext.extensionUri,
			"webview-ui",
			"build",
			"assets",
			"index.js",
		)
		expect(axios.get).not.toHaveBeenCalled()
		expect(mockWebviewView.webview.html).not.toMatch(/127\.0\.0\.1|localhost|0\.0\.0\.0|@react-refresh/)

		// Verify Content Security Policy contains the necessary PostHog domains
		expect(mockWebviewView.webview.html).toContain(
			"connect-src vscode-webview://test-csp-source https://us.i.posthog.com",
		)

		// Extract the script-src directive section and verify required security elements
		const html = mockWebviewView.webview.html
		const scriptSrcMatch = html.match(/script-src[^;]*;/)
		expect(scriptSrcMatch).not.toBeNull()
		expect(scriptSrcMatch![0]).toContain("'nonce-")
		// Verify wasm-unsafe-eval is present for Shiki syntax highlighting
		expect(scriptSrcMatch![0]).toContain("'wasm-unsafe-eval'")
	})

	test("broadcasts consent with provider configuration to launched webviews other than the origin", async () => {
		const active = vi.spyOn(ClineProvider, "getAllInstances").mockReturnValue([provider])
		const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
		try {
			const apiConfiguration = { apiProvider: providerIdentifiers.anthropic, apiKey: "test-key" }
			await replaceProviderSettings(provider.contextProxy, apiConfiguration)
			await provider.contextProxy.setValue("telemetrySetting", "disabled")
			await ClineProvider.broadcastTelemetryState()
			expect(post).not.toHaveBeenCalled()

			provider.isViewLaunched = true
			await ClineProvider.broadcastTelemetryState(provider)
			expect(post).not.toHaveBeenCalled()

			await ClineProvider.broadcastTelemetryState()
			expect(post).toHaveBeenCalledExactlyOnceWith({
				type: "state",
				state: expect.objectContaining({
					apiConfiguration: expect.objectContaining(apiConfiguration),
					telemetrySetting: "disabled",
					vscodeTelemetryEnabled: vscode.env.isTelemetryEnabled,
				}),
			})

			const [message] = post.mock.calls[0]
			expect(message.state).not.toHaveProperty("clineMessages")
			expect(message.state).not.toHaveProperty("taskHistory")
		} finally {
			post.mockRestore()
			active.mockRestore()
		}
	})

	test("postMessageToWebview sends message to webview", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const mockState: ExtensionState = {
			version: "1.0.0",
			clineMessages: [],
			taskHistory: [],
			shouldShowAnnouncement: false,
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
			},
			customInstructions: undefined,
			alwaysAllowReadOnly: false,
			alwaysAllowReadOnlyOutsideWorkspace: false,
			alwaysAllowWrite: false,
			codebaseIndexConfig: {
				codebaseIndexEnabled: true,
				codebaseIndexQdrantUrl: "",
				codebaseIndexEmbedderProvider: providerIdentifiers.openai,
				codebaseIndexEmbedderBaseUrl: "",
				codebaseIndexEmbedderModelId: "",
			},
			alwaysAllowWriteOutsideWorkspace: false,
			alwaysAllowExecute: false,
			alwaysAllowMcp: false,
			uriScheme: "vscode",
			soundEnabled: false,
			ttsEnabled: false,
			enableCheckpoints: false,
			writeDelayMs: 1000,
			mcpEnabled: true,
			mode: defaultModeSlug,
			customModes: [],
			experiments: experimentDefault,
			maxOpenTabsContext: 20,
			maxWorkspaceFiles: 200,
			telemetrySetting: "unset",
			showRooIgnoredFiles: false,
			enableSubfolderRules: false,
			renderContext: "sidebar",
			maxImageFileSize: 5,
			maxTotalImageSize: 20,
			cloudUserInfo: null,
			organizationAllowList: ORGANIZATION_ALLOW_ALL,
			autoCondenseContext: true,
			autoCondenseContextPercent: 100,
			cloudIsAuthenticated: false,
			sharingEnabled: false,
			publicSharingEnabled: false,
			profileThresholds: {},
			hasOpenedModeSelector: false,
			diagnosticsEnabled: true,
			openRouterImageApiKey: undefined,
			openRouterImageGenerationSelectedModel: undefined,
			taskSyncEnabled: false,
			checkpointTimeout: DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
			diffFuzzyThreshold: DEFAULT_DIFF_FUZZY_THRESHOLD,
		}

		const message: ExtensionMessage = {
			type: "state",
			state: mockState,
		}
		await provider.postMessageToWebview(message)

		expect(mockPostMessage).toHaveBeenCalledWith(message)
	})

	test("postMessageToWebview does not throw when webview is disposed", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Simulate postMessage throwing after webview disposal
		mockPostMessage.mockRejectedValueOnce(new Error("Webview is disposed"))

		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		// Should not throw
		await expect(provider.postMessageToWebview(message)).resolves.toBeUndefined()
	})

	test("postMessageToWebview leaves originalContent of file-edit tool messages out of the state it posts", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const originalFile = "line of the original file\n".repeat(500)
		const toolText = JSON.stringify({
			tool: "appliedDiff",
			path: "a.ts",
			diff: "@@ d",
			originalContent: originalFile,
		})
		// Only the field under test is populated; the rest of ExtensionState is irrelevant here.
		const message = {
			type: "state",
			state: { clineMessages: [{ ts: 1, type: "ask", ask: "tool", text: toolText }] },
		} as unknown as ExtensionMessage

		await provider.postMessageToWebview(message)

		const posted = mockPostMessage.mock.calls.at(-1)![0] as ExtensionMessage
		const postedText = posted.state!.clineMessages![0]!.text!

		expect(JSON.parse(postedText)).toEqual({
			tool: "appliedDiff",
			path: "a.ts",
			diff: "@@ d",
			originalContentLength: originalFile.length,
		})
		// the extension's own message (and so the persisted task) keeps the full content
		expect(message.state!.clineMessages![0]!.text).toBe(toolText)
	})

	test("postMessageToWebview leaves originalContent out of messageUpdated", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const toolText = JSON.stringify({
			tool: "appliedDiff",
			path: "a.ts",
			originalContent: "original file\n".repeat(100),
		})

		await provider.postMessageToWebview({
			type: "messageUpdated",
			clineMessage: { ts: 2, type: "ask", ask: "tool", text: toolText },
		})

		const posted = mockPostMessage.mock.calls.at(-1)![0] as ExtensionMessage

		expect(JSON.parse(posted.clineMessage!.text!)).toEqual({
			tool: "appliedDiff",
			path: "a.ts",
			originalContentLength: "original file\n".length * 100,
		})
	})

	describe("theme fixture probes", () => {
		const fixture = {
			themeId: "Default Dark Modern",
			bodyClass: "vscode-dark",
			variables: { "--vscode-foreground": "#cccccc" },
		}
		const originalProbeSetting = process.env.ROO_CODE_THEME_FIXTURE_PROBE

		beforeEach(() => {
			process.env.ROO_CODE_THEME_FIXTURE_PROBE = "1"
		})

		afterEach(() => {
			if (originalProbeSetting === undefined) {
				delete process.env.ROO_CODE_THEME_FIXTURE_PROBE
			} else {
				process.env.ROO_CODE_THEME_FIXTURE_PROBE = originalProbeSetting
			}
			vi.useRealTimers()
		})

		test("rejects requests when probing is disabled", async () => {
			delete process.env.ROO_CODE_THEME_FIXTURE_PROBE

			await expect(provider.requestWebviewThemeFixture()).rejects.toThrow("Theme fixture probing is disabled")
		})

		test("posts a request and resolves the matching response", async () => {
			const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			const request = provider.requestWebviewThemeFixture()
			await Promise.resolve()
			const requestId = postMessageSpy.mock.calls[0]?.[0].requestId
			const unknownFixture = { ...fixture, themeId: "Unexpected Theme" }

			expect(requestId).toBeTruthy()
			expect(postMessageSpy).toHaveBeenCalledWith({ type: "themeFixtureProbeRequest", requestId })
			provider.resolveWebviewThemeFixtureProbe("unknown-request", unknownFixture)
			provider.resolveWebviewThemeFixtureProbe(requestId!, fixture)

			await expect(request).resolves.toEqual(fixture)
		})

		test("rejects a request after its timeout", async () => {
			vi.useFakeTimers()
			vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			const request = provider.requestWebviewThemeFixture(100)
			const rejection = expect(request).rejects.toThrow("Theme fixture probe timed out after 100ms")

			await vi.advanceTimersByTimeAsync(100)
			await rejection
		})

		test("rejects pending requests when webview resources are cleared", async () => {
			vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			const request = provider.requestWebviewThemeFixture()
			const rejection = expect(request).rejects.toThrow(
				"Webview was disposed before the theme fixture probe completed",
			)

			provider["clearWebviewResources"]()
			await rejection
		})
	})

	test("postStateToWebview does not force action navigation for non-compliant MDM state", async () => {
		const mdmService = {
			requiresCloudAuth: vi.fn().mockReturnValue(true),
			isCompliant: vi.fn().mockReturnValue({ compliant: false, reason: "auth required" }),
		} as any

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
			mdmService,
		)

		const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockImplementation(async () => undefined)
		vi.spyOn(provider as any, "getStateToPostToWebview").mockResolvedValue({ version: "1.0.0" })

		await provider.postStateToWebview()

		expect(postMessageSpy).toHaveBeenCalledTimes(1)
		expect(postMessageSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "action" }))
	})

	test("postStateToWebviewWithoutTaskHistory waits for the webview post boundary", async () => {
		let releasePost!: () => void
		const pendingPost = new Promise<void>((resolve) => {
			releasePost = resolve
		})
		let statePostSettled = false

		vi.spyOn(provider, "getStateToPostToWebview").mockResolvedValue({
			taskHistory: [],
		} as unknown as ExtensionState)
		const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockReturnValue(pendingPost)

		const statePost = provider.postStateToWebviewWithoutTaskHistory()
		void statePost.then(() => {
			statePostSettled = true
		})
		await Promise.resolve()

		expect(postMessageSpy).toHaveBeenCalledOnce()
		expect(statePostSettled).toBe(false)

		releasePost()
		await statePost
		expect(statePostSettled).toBe(true)
	})

	test.each([
		["postStateToWebview", (currentProvider: ClineProvider) => currentProvider.postStateToWebview()],
		[
			"postStateToWebviewWithoutTaskHistory",
			(currentProvider: ClineProvider) => currentProvider.postStateToWebviewWithoutTaskHistory(),
		],
	])("%s assigns message sequence numbers before asynchronous state construction", async (_methodName, postState) => {
		let releaseOlderSnapshot!: (state: ExtensionState) => void
		const olderSnapshot = new Promise<ExtensionState>((resolve) => {
			releaseOlderSnapshot = resolve
		})
		const baseState = await provider.getStateToPostToWebview({ includeTaskHistory: false })
		const emptyState: ExtensionState = { ...baseState, taskHistory: [], clineMessages: [] }
		const readyState: ExtensionState = {
			...baseState,
			taskHistory: [],
			clineMessages: [{ ts: 1, type: "say", say: "text", text: "child ready" }],
		}

		vi.spyOn(provider, "getStateToPostToWebview")
			.mockReturnValueOnce(olderSnapshot)
			.mockResolvedValueOnce(readyState)
		const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

		const olderPost = postState(provider)
		await Promise.resolve()
		const newerPost = postState(provider)
		await newerPost
		releaseOlderSnapshot(emptyState)
		await olderPost

		expect(postMessageSpy.mock.calls.map(([message]) => message.state?.clineMessages)).toEqual([
			readyState.clineMessages,
			emptyState.clineMessages,
		])
		expect(postMessageSpy.mock.calls.map(([message]) => message.state?.clineMessagesSeq)).toEqual([2, 1])
	})

	test.each([
		[
			"postStateToWebviewWithoutTaskHistory",
			(currentProvider: ClineProvider) => currentProvider.postStateToWebviewWithoutTaskHistory(),
		],
		[
			"postStateToWebviewWithoutClineMessages",
			(currentProvider: ClineProvider) => currentProvider.postStateToWebviewWithoutClineMessages(),
		],
	])("%s skips task history computation", async (_methodName, postState) => {
		const getAllSpy = vi.spyOn(provider.taskHistoryStore, "getAll")
		const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

		await postState(provider)

		expect(getAllSpy).not.toHaveBeenCalled()
		expect(postMessageSpy).toHaveBeenCalledOnce()
		expect(postMessageSpy.mock.calls[0]?.[0].state).not.toHaveProperty("taskHistory")
	})

	test("getStateToPostToWebview computes task history once after its base state resolves", async () => {
		const historyItem = {
			id: "history-task",
			number: 1,
			ts: 1,
			task: "History task",
			tokensIn: 0,
			tokensOut: 0,
			totalCost: 0,
		}
		const originalGetState = provider.getState.bind(provider)
		let baseStateResolved = false
		const getStateSpy = vi.spyOn(provider, "getState").mockImplementation(async (options) => {
			const state = await originalGetState(options)
			baseStateResolved = true
			return state
		})
		const historyReadPhases: boolean[] = []
		const getAllSpy = vi.spyOn(provider.taskHistoryStore, "getAll").mockImplementation(() => {
			historyReadPhases.push(baseStateResolved)
			return [historyItem]
		})

		const state = await provider.getStateToPostToWebview()

		expect(getStateSpy).toHaveBeenCalledOnce()
		expect(getStateSpy).toHaveBeenCalledWith({ includeTaskHistory: false })
		expect(getAllSpy).toHaveBeenCalledOnce()
		expect(historyReadPhases).toEqual([true])
		expect(state.taskHistory).toEqual([historyItem])
	})

	describe("postStateToWebviewThrottled", () => {
		beforeEach(() => {
			vi.useFakeTimers()
		})

		afterEach(async () => {
			await provider.dispose()
			vi.useRealTimers()
		})

		test("posts on the leading edge and coalesces a burst into one trailing post", async () => {
			const postStateSpy = vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockResolvedValue(undefined)

			await provider.postStateToWebviewThrottled()
			await provider.postStateToWebviewThrottled()
			await provider.postStateToWebviewThrottled()

			expect(postStateSpy).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(499)
			expect(postStateSpy).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(1)
			expect(postStateSpy).toHaveBeenCalledTimes(2)
		})

		test("does not starve state posts during continuous updates", async () => {
			const postStateSpy = vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockResolvedValue(undefined)

			await provider.postStateToWebviewThrottled()
			await vi.advanceTimersByTimeAsync(400)
			await provider.postStateToWebviewThrottled()
			await vi.advanceTimersByTimeAsync(400)
			await provider.postStateToWebviewThrottled()
			await vi.advanceTimersByTimeAsync(199)

			expect(postStateSpy).toHaveBeenCalledTimes(1)

			await vi.advanceTimersByTimeAsync(1)
			expect(postStateSpy).toHaveBeenCalledTimes(2)
		})

		// Characterization test for the semantics that made #1078's throttle a no-op in practice:
		// flushing right after a leading-edge post has no pending trailing invocation to run, so it
		// only cancels the trailing timer — and the next call then hits the leading edge again.
		// Callers on a hot path (see Task#addToClineMessages) must therefore not flush per message.
		test("flushing after every post defeats coalescing entirely", async () => {
			const postStateSpy = vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockResolvedValue(undefined)

			for (let i = 0; i < 5; i++) {
				await provider.postStateToWebviewThrottled()
				await provider.flushPostStateToWebviewThrottled()
				await vi.advanceTimersByTimeAsync(100)
			}

			// One full-state post per call: no coalescing at all.
			expect(postStateSpy).toHaveBeenCalledTimes(5)

			// The same burst without the interleaved flush coalesces into far fewer posts.
			postStateSpy.mockClear()
			for (let i = 0; i < 5; i++) {
				await provider.postStateToWebviewThrottled()
				await vi.advanceTimersByTimeAsync(100)
			}
			await vi.advanceTimersByTimeAsync(500)

			expect(postStateSpy.mock.calls.length).toBeLessThan(5)
		})

		test("flushes a pending trailing post exactly once and waits for it", async () => {
			let releasePost!: () => void
			const pendingPost = new Promise<void>((resolve) => {
				releasePost = resolve
			})
			const postStateSpy = vi
				.spyOn(provider, "postStateToWebviewWithoutTaskHistory")
				.mockResolvedValueOnce(undefined)
				.mockReturnValueOnce(pendingPost)

			await provider.postStateToWebviewThrottled()
			await provider.postStateToWebviewThrottled()
			expect(postStateSpy).toHaveBeenCalledTimes(1)

			let flushSettled = false
			const flushPromise = provider.flushPostStateToWebviewThrottled()
			void flushPromise.then(() => {
				flushSettled = true
			})
			await Promise.resolve()

			expect(postStateSpy).toHaveBeenCalledTimes(2)
			expect(flushSettled).toBe(false)

			releasePost()
			await flushPromise
			expect(flushSettled).toBe(true)

			await vi.advanceTimersByTimeAsync(1000)
			expect(postStateSpy).toHaveBeenCalledTimes(2)
		})

		test("does not duplicate an idle leading post when flushed", async () => {
			const postStateSpy = vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockResolvedValue(undefined)

			await provider.postStateToWebviewThrottled()
			await provider.flushPostStateToWebviewThrottled()
			await vi.advanceTimersByTimeAsync(1000)

			expect(postStateSpy).toHaveBeenCalledOnce()
		})

		test("handles state post failures inside the debounced callback", async () => {
			const error = new Error("state post failed")
			const logSpy = vi.spyOn(provider, "log").mockImplementation(() => {})
			vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockRejectedValue(error)

			await expect(provider.postStateToWebviewThrottled()).resolves.toBeUndefined()
			expect(logSpy).toHaveBeenCalledWith(
				"[ClineProvider#postStateToWebviewThrottled] Failed to post state: state post failed",
			)
		})

		test("stringifies non-Error state post failures inside the debounced callback", async () => {
			const logSpy = vi.spyOn(provider, "log").mockImplementation(() => {})
			vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockRejectedValue("state post failed")

			await expect(provider.postStateToWebviewThrottled()).resolves.toBeUndefined()
			expect(logSpy).toHaveBeenCalledWith(
				"[ClineProvider#postStateToWebviewThrottled] Failed to post state: state post failed",
			)
		})

		test("handles state post failures while flushing a pending trailing post", async () => {
			const error = new Error("state post failed")
			const logSpy = vi.spyOn(provider, "log").mockImplementation(() => {})
			const postStateSpy = vi
				.spyOn(provider, "postStateToWebviewWithoutTaskHistory")
				.mockResolvedValueOnce(undefined)
				.mockRejectedValueOnce(error)

			await provider.postStateToWebviewThrottled()
			await provider.postStateToWebviewThrottled()
			await expect(provider.flushPostStateToWebviewThrottled()).resolves.toBeUndefined()

			expect(postStateSpy).toHaveBeenCalledTimes(2)
			expect(logSpy).toHaveBeenCalledWith(
				"[ClineProvider#postStateToWebviewThrottled] Failed to post state: state post failed",
			)
		})

		test("cancels pending work on dispose and ignores later schedule or flush calls", async () => {
			const postStateSpy = vi.spyOn(provider, "postStateToWebviewWithoutTaskHistory").mockResolvedValue(undefined)

			await provider.postStateToWebviewThrottled()
			await provider.postStateToWebviewThrottled()
			expect(postStateSpy).toHaveBeenCalledTimes(1)

			await provider.dispose()
			await vi.advanceTimersByTimeAsync(1000)
			await provider.postStateToWebviewThrottled()
			await provider.flushPostStateToWebviewThrottled()

			expect(postStateSpy).toHaveBeenCalledTimes(1)
		})
	})

	test("postMessageToWebview skips postMessage after dispose", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		await provider.dispose()
		mockPostMessage.mockClear()

		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }
		await provider.postMessageToWebview(message)

		expect(mockPostMessage).not.toHaveBeenCalled()
	})

	test("dispose is idempotent — second call is a no-op", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		await provider.dispose()
		await provider.dispose()

		// dispose body runs only once: log "Disposing ClineProvider..." appears once
		const disposeCalls = (mockOutputChannel.appendLine as ReturnType<typeof vi.fn>).mock.calls.filter(
			([msg]) => typeof msg === "string" && msg.includes("Disposing ClineProvider..."),
		)
		expect(disposeCalls).toHaveLength(1)
	})

	test("dispose drains every task in abort-then-cleanup order", async () => {
		let resolveCurrentAbort!: () => void
		let resolveCurrentCleanup!: () => void
		let resolveRemainingAbort!: () => void
		let resolveRemainingCleanup!: () => void
		const currentTask = {
			taskId: "current-task",
			instanceId: "current-instance",
			emit: vi.fn(),
			abortTask: vi.fn().mockReturnValue(
				new Promise<void>((resolve) => {
					resolveCurrentAbort = resolve
				}),
			),
			dispose: vi.fn().mockReturnValue(
				new Promise<void>((resolve) => {
					resolveCurrentCleanup = resolve
				}),
			),
		}
		const remainingTask = {
			taskId: "remaining-task",
			instanceId: "remaining-instance",
			emit: vi.fn(),
			abortTask: vi.fn().mockReturnValue(
				new Promise<void>((resolve) => {
					resolveRemainingAbort = resolve
				}),
			),
			dispose: vi.fn().mockReturnValue(
				new Promise<void>((resolve) => {
					resolveRemainingCleanup = resolve
				}),
			),
		}
		Object.assign(provider, { taskRegistry: new TaskRegistry() })
		provider["taskRegistry"].push(remainingTask as unknown as Task)
		provider["taskRegistry"].push(currentTask as unknown as Task)
		let shutdownComplete = false

		const shutdown = provider.dispose()
		void shutdown
			.then(() => {
				shutdownComplete = true
			})
			.catch(() => {})
		try {
			await vi.waitFor(() => expect(currentTask.abortTask).toHaveBeenCalledTimes(1))
			expect(currentTask.dispose).not.toHaveBeenCalled()
			expect(remainingTask.abortTask).not.toHaveBeenCalled()

			resolveCurrentAbort()
			await vi.waitFor(() => expect(currentTask.dispose).toHaveBeenCalledOnce())
			expect(remainingTask.abortTask).not.toHaveBeenCalled()

			resolveCurrentCleanup()
			await vi.waitFor(() => expect(remainingTask.abortTask).toHaveBeenCalledOnce())
			expect(remainingTask.dispose).not.toHaveBeenCalled()

			resolveRemainingAbort()
			await vi.waitFor(() => expect(remainingTask.dispose).toHaveBeenCalledOnce())

			expect(shutdownComplete).toBe(false)
			resolveRemainingCleanup()
			await shutdown
			expect(shutdownComplete).toBe(true)
			expect(currentTask.abortTask).toHaveBeenCalledTimes(2)
			expect(currentTask.dispose).toHaveBeenCalledTimes(2)
		} finally {
			resolveCurrentAbort()
			resolveCurrentCleanup()
			resolveRemainingAbort()
			resolveRemainingCleanup()
			await shutdown
		}
	})

	test("dispose continues draining tasks after cleanup rejects", async () => {
		const cleanupError = new Error("cleanup failed")
		const logSpy = vi.spyOn(provider, "log")
		const remainingTask = {
			taskId: "remaining-task",
			instanceId: "remaining-instance",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
		}
		const currentTask = {
			taskId: "current-task",
			instanceId: "current-instance",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockRejectedValue(cleanupError),
		}
		Object.assign(provider, { taskRegistry: new TaskRegistry() })
		provider["taskRegistry"].push(remainingTask as unknown as Task)
		provider["taskRegistry"].push(currentTask as unknown as Task)

		await expect(provider.dispose()).resolves.toBeUndefined()

		expect(currentTask.dispose).toHaveBeenCalledTimes(2)
		expect(remainingTask.dispose).toHaveBeenCalledOnce()
		expect(logSpy).toHaveBeenCalledWith(
			"[ClineProvider#dispose] Task cleanup failed for current-task.current-instance: cleanup failed",
		)
	})

	test("dispose continues draining tasks after abort rejects", async () => {
		const abortError = new Error("abort failed")
		const remainingTask = {
			taskId: "remaining-task",
			instanceId: "remaining-instance",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
		}
		const currentTask = {
			taskId: "current-task",
			instanceId: "current-instance",
			emit: vi.fn(),
			abortTask: vi.fn().mockRejectedValue(abortError),
			dispose: vi.fn().mockResolvedValue(undefined),
		}
		Object.assign(provider, { taskRegistry: new TaskRegistry() })
		provider["taskRegistry"].push(remainingTask as unknown as Task)
		provider["taskRegistry"].push(currentTask as unknown as Task)

		await expect(provider.dispose()).resolves.toBeUndefined()

		expect(currentTask.abortTask).toHaveBeenCalledTimes(2)
		expect(currentTask.dispose).toHaveBeenCalledTimes(2)
		expect(remainingTask.abortTask).toHaveBeenCalledOnce()
		expect(remainingTask.dispose).toHaveBeenCalledOnce()
	})

	test.each([false, true])("fences launch profile seeding after a peer reset: %s", async (reset) => {
		await provider.providerSettingsManager.resetAllConfigs()
		const original = { apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" }
		await provider.contextProxy.withProviderSettingsMutation((commit) => commit(original, "loaded"))
		const state = await provider.getState()
		const peer = new ContextProxy(mockContext)
		await peer.initialize()
		if (reset) {
			await peer.resetAllState()
			await new ProviderSettingsManager(mockContext).resetAllConfigs()
		}
		expect(await provider.providerSettingsManager.listConfig()).toHaveLength(1)
		vi.spyOn(provider, "getState").mockResolvedValue({ ...state, apiConfiguration: original })
		const activate = vi.spyOn(provider, "activateProviderProfile")
		const log = vi.spyOn(provider, "log")
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]

		await messageHandler({ type: "webviewDidLaunch" })
		await vi.waitFor(() => {
			const rejected = log.mock.calls.some(([message]) => message.startsWith("Error list api configuration:"))
			expect(rejected || activate.mock.calls.length > 0).toBe(true)
		})
		await Promise.allSettled(activate.mock.results.map((result) => result.value))
		const saved = await mockContext.secrets.get(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
		if (reset) {
			expect(saved ?? "").not.toContain("original-key")
			expect(peer.getProviderSettings()).toEqual({})
		} else expect(saved).toContain("original-key")
	})

	test("returns an upsert failure while its error notification remains open", async () => {
		vi.spyOn(provider.contextProxy, "withProviderSettingsMutation").mockRejectedValueOnce(
			new ProviderSettingsConflictError(),
		)
		let close = () => {}
		const notification = new Promise<undefined>((resolve) => {
			close = () => resolve(undefined)
		})
		vi.mocked(vscode.window.showErrorMessage).mockReturnValueOnce(notification)
		let returned = false
		const saving = provider
			.upsertProviderProfile("blocked", { apiProvider: providerIdentifiers.openai })
			.then((result) => {
				returned = true
				return result
			})
		try {
			await vi.waitFor(() => expect(returned).toBe(true), { timeout: 500 })
			await expect(saving).resolves.toBeUndefined()
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(new ProviderSettingsConflictError().message)
		} finally {
			close()
			await saving
		}
	})

	test.each(["openrouter", "requesty"] as const)("checks freshness before %s sign-in side effects", async (kind) => {
		const conflict = new ProviderSettingsConflictError()
		vi.spyOn(provider.contextProxy, "checkProviderSettingsFreshness").mockRejectedValueOnce(conflict)
		const save = vi.spyOn(provider, "upsertProviderProfile").mockResolvedValue("signed-in")
		vi.mocked(axios.post).mockClear()
		const result =
			kind === "openrouter"
				? provider.handleOpenRouterCallback("new-code")
				: provider.handleRequestyCallback("new-key", null)
		await expect(result).rejects.toBe(conflict)
		expect(axios.post).not.toHaveBeenCalled()
		expect(save).not.toHaveBeenCalled()
	})

	test.each(["openrouter", "requesty"] as const)("accepts a fresh %s sign-in", async (kind) => {
		vi.spyOn(provider.contextProxy, "checkProviderSettingsFreshness").mockResolvedValueOnce(undefined)
		const save = vi.spyOn(provider, "upsertProviderProfile").mockResolvedValue("signed-in")
		vi.mocked(axios.post).mockResolvedValueOnce({ data: { key: "new-key" } })
		if (kind === "openrouter") await provider.handleOpenRouterCallback("new-code")
		else await provider.handleRequestyCallback("new-key", null)
		expect(save).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining(
				kind === "openrouter"
					? { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "new-key" }
					: { apiProvider: providerIdentifiers.requesty, requestyApiKey: "new-key" },
			),
		)
	})

	test("handles webviewDidLaunch message", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Get the message handler from onDidReceiveMessage
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as ReturnType<typeof vi.fn>).mock
			.calls[0][0]

		// Simulate webviewDidLaunch message
		await messageHandler({ type: "webviewDidLaunch" })

		// Should post state and theme to webview
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("receives the launch message that the webview posts as soon as its HTML loads", async () => {
		// The webview posts webviewDidLaunch when it mounts. VS Code drops a message
		// that arrives before a listener exists, so the listener must exist first.
		let launch: Promise<void> | undefined
		Object.defineProperty(mockWebviewView.webview, "html", {
			configurable: true,
			get: () => "",
			set: () => {
				const listener = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls.at(-1)?.[0]
				launch = listener?.({ type: "webviewDidLaunch" })
			},
		})

		await provider.resolveWebviewView(mockWebviewView)

		expect(launch).toBeDefined()
		await launch
		expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
	})

	test("logs detached workspace initialization failures", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		let rejectInitialization!: (error: Error) => void
		const initializationPromise = new Promise<void>((_, reject) => {
			rejectInitialization = reject
		})
		const initializeSpy = vi
			.spyOn(provider.workspaceTracker!, "initializeFilePaths")
			.mockReturnValue(initializationPromise)
		const logSpy = vi.spyOn(provider, "log")
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await expect(messageHandler({ type: "webviewDidLaunch" })).resolves.toBeUndefined()
		expect(initializeSpy).toHaveBeenCalledOnce()

		rejectInitialization(new Error("workspace boom"))
		await Promise.resolve()
		await Promise.resolve()

		expect(logSpy).toHaveBeenCalledWith("Workspace initialization error: Error: workspace boom")
	})

	test("clearTask aborts current task", async () => {
		// Setup Cline instance with auto-mock from the top of the file
		const mockCline = new Task(defaultTaskOptions) // Create a new mocked instance

		// add the mock object to the stack
		await provider.addClineToStack(mockCline)

		// get the stack size before the abort call
		const stackSizeBeforeAbort = provider.getTaskStackSize()

		// call the removeClineFromStack method so it will call the current cline abort and remove it from the stack
		await provider.removeClineFromStack()

		// get the stack size after the abort call
		const stackSizeAfterAbort = provider.getTaskStackSize()

		// check if the abort method was called
		expect(mockCline.abortTask).toHaveBeenCalled()

		// check if the stack size was decreased
		expect(stackSizeBeforeAbort - stackSizeAfterAbort).toBe(1)
	})

	describe("clearTask message handler", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("calls clearTask (delegation handled via metadata)", async () => {
			// Setup a single task without parent
			const mockCline = new Task(defaultTaskOptions)

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)
			const postStateToWebviewSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Add task to stack
			await provider.addClineToStack(mockCline)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message
			await messageHandler({ type: "clearTask" })

			// Verify clearTask was called
			expect(clearTaskSpy).toHaveBeenCalled()
			expect(postStateToWebviewSpy).toHaveBeenCalled()
		})

		test("calls clearTask even with parent task (delegation via metadata)", async () => {
			// Setup parent and child tasks
			const parentTask = new Task(defaultTaskOptions)
			const childTask = new Task(defaultTaskOptions)

			// Set up parent-child relationship
			;(childTask as any).parentTask = parentTask
			;(childTask as any).rootTask = parentTask

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)
			const postStateToWebviewSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Add both tasks to stack (parent first, then child)
			await provider.addClineToStack(parentTask)
			await provider.addClineToStack(childTask)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message
			await messageHandler({ type: "clearTask" })

			// Verify clearTask was called (delegation happens via metadata, not finishSubTask)
			expect(clearTaskSpy).toHaveBeenCalled()
			expect(postStateToWebviewSpy).toHaveBeenCalled()
		})

		test("handles case when no current task exists", async () => {
			// Don't add any tasks to the stack

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)
			const postStateToWebviewSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message
			await messageHandler({ type: "clearTask" })

			// When there's no current task, clearTask is still called (it handles the no-task case internally)
			expect(clearTaskSpy).toHaveBeenCalled()
			expect(postStateToWebviewSpy).toHaveBeenCalled()
		})

		test("correctly identifies task scenario for issue #4602", async () => {
			// This test validates the fix for issue #4602
			// where canceling during API retry correctly uses clearTask

			const mockCline = new Task(defaultTaskOptions)

			// Mock the provider methods
			const clearTaskSpy = vi.spyOn(provider, "clearTask").mockResolvedValue(undefined)

			// Add only one task to stack
			await provider.addClineToStack(mockCline)

			// Verify stack size is 1
			expect(provider.getTaskStackSize()).toBe(1)

			// Get the message handler
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Trigger clearTask message (simulating cancel during API retry)
			await messageHandler({ type: "clearTask" })

			// clearTask should be called (delegation handled via metadata)
			expect(clearTaskSpy).toHaveBeenCalled()
		})
	})

	test("addClineToStack adds multiple Cline instances to the stack", async () => {
		// Setup Cline instance with auto-mock from the top of the file
		const mockCline1 = new Task(defaultTaskOptions) // Create a new mocked instance
		const mockCline2 = new Task(defaultTaskOptions) // Create a new mocked instance
		Object.defineProperty(mockCline1, "taskId", { value: "test-task-id-1", writable: true })
		Object.defineProperty(mockCline2, "taskId", { value: "test-task-id-2", writable: true })

		// add Cline instances to the stack
		await provider.addClineToStack(mockCline1)
		await provider.addClineToStack(mockCline2)

		// verify cline instances were added to the stack
		expect(provider.getTaskStackSize()).toBe(2)

		// verify current cline instance is the last one added
		expect(provider.getCurrentTask()).toBe(mockCline2)
	})

	test("getState returns correct initial state", async () => {
		const state = await provider.getState()

		expect(state).toHaveProperty("apiConfiguration")
		expect(state.apiConfiguration).toHaveProperty("apiProvider")
		expect(state).toHaveProperty("customInstructions")
		expect(state).toHaveProperty("alwaysAllowReadOnly")
		expect(state).toHaveProperty("alwaysAllowWrite")
		expect(state).toHaveProperty("alwaysAllowExecute")
		expect(state).toHaveProperty("taskHistory")
		expect(state).toHaveProperty("soundEnabled")
		expect(state).toHaveProperty("ttsEnabled")
		expect(state).toHaveProperty("writeDelayMs")
	})

	test("getState and getStateToPostToWebview return the complete NanoGPT configuration", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await replaceProviderSettings(provider.contextProxy, {
			apiProvider: providerIdentifiers.nanogpt,
			nanoGptApiKey: "nanogpt-secret",
			nanoGptModelId: "openai/model",
			nanoGptRoutingPreference: "latency",
		})

		const state = await provider.getState()
		const postedState = await provider.getStateToPostToWebview()
		const expectedConfiguration = {
			apiProvider: providerIdentifiers.nanogpt,
			nanoGptApiKey: "nanogpt-secret",
			nanoGptModelId: "openai/model",
			nanoGptRoutingPreference: "latency",
		}

		expect(state.apiConfiguration).toMatchObject(expectedConfiguration)
		expect(postedState.apiConfiguration).toMatchObject(expectedConfiguration)
	})

	test.each([true, false, undefined])(
		"returns saved OpenAI-compatible reasoning and Responses settings to the webview when enabled is %s",
		async (enableReasoningEffort) => {
			await provider.resolveWebviewView(mockWebviewView)
			const configuration: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "custom-model",
				enableReasoningEffort,
				openAiUseResponsesApi: enableReasoningEffort,
				reasoningEffort: "low",
				openAiCustomModelInfo: { ...openAiModelInfoSaneDefaults, reasoningEffort: "max" },
			}
			await replaceProviderSettings(provider.contextProxy, configuration)

			expect(provider.contextProxy.getProviderSettings()).toMatchObject(configuration)
			expect((await provider.getState()).apiConfiguration).toMatchObject(configuration)
			expect((await provider.getStateToPostToWebview()).apiConfiguration).toMatchObject(configuration)
		},
	)

	describe("display settings written through setValues and a task's configuration", () => {
		const hand = (values: Record<string, unknown>) => values as unknown as RooCodeSettings

		it("stores valid values as they are", async () => {
			const setValues = vi.spyOn(provider.contextProxy, "setValues").mockResolvedValue(undefined)

			await provider.setValues({ timeFormat: "24h", dateFormat: "ymd", showRelativeTimes: false })

			expect(setValues).toHaveBeenCalledWith({ timeFormat: "24h", dateFormat: "ymd", showRelativeTimes: false })
		})

		it("ignores an invalid value, keeps the others, and logs which", async () => {
			const setValues = vi.spyOn(provider.contextProxy, "setValues").mockResolvedValue(undefined)
			const log = vi.spyOn(provider, "log").mockImplementation(() => {})

			await provider.setValues(hand({ timeFormat: "13h", dateFormat: "dmy", mode: "code" }))

			expect(setValues).toHaveBeenCalledWith({ dateFormat: "dmy", mode: "code" })
			expect(log).toHaveBeenCalledWith("[setValues] Ignored an invalid value for timeFormat")
		})

		it("applies the same check to the configuration of a new task", async () => {
			const setValues = vi.spyOn(provider.contextProxy, "setValues").mockResolvedValue(undefined)
			vi.spyOn(provider, "log").mockImplementation(() => {})

			await provider
				.createTask("hello", undefined, undefined, {}, hand({ showRelativeTimes: "yes", mode: "code" }))
				.catch(() => undefined) // what happens after the configuration is written is not under test

			expect(setValues).toHaveBeenCalledWith({ mode: "code" })
		})
	})

	test.each([
		["true", true, true],
		["false", false, false],
		["unset", undefined, true],
	])(
		"task title generation setting %s round-trips through getState and the webview state",
		async (_label, saved, expected) => {
			await provider.contextProxy.setValue("taskTitleGenerationEnabled", saved)
			await provider.contextProxy.setValue(
				"taskTitleApiConfigId",
				saved === undefined ? undefined : "title-profile",
			)

			const state = await provider.getState()
			const webviewState = await provider.getStateToPostToWebview({ includeTaskHistory: false })

			expect(state.taskTitleGenerationEnabled).toBe(expected)
			expect(webviewState.taskTitleGenerationEnabled).toBe(expected)
			expect(state.taskTitleApiConfigId).toBe(saved === undefined ? undefined : "title-profile")
			expect(webviewState.taskTitleApiConfigId).toBe(saved === undefined ? undefined : "title-profile")
		},
	)

	test("getState returns the saved destructive command guard setting", async () => {
		await provider.contextProxy.setValue("destructiveCommandGuardEnabled", true)

		const state = await provider.getState()

		expect(state.destructiveCommandGuardEnabled).toBe(true)
	})

	test("getState returns the saved blanket auto-deny setting", async () => {
		await provider.contextProxy.setValue("alwaysDenyUnapprovedCommands", true)

		const state = await provider.getState()

		expect(state.alwaysDenyUnapprovedCommands).toBe(true)
	})

	test("getState defaults blanket auto-deny to false", async () => {
		const state = await provider.getState()

		expect(state.alwaysDenyUnapprovedCommands).toBe(false)
	})

	describe("command list scope merging", () => {
		// clearAllMocks does not remove mockReturnValue defaults, so reset
		// the configuration here. Overrides must not leak to later tests.
		afterEach(() => {
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
				get: vi.fn().mockReturnValue([]),
				update: vi.fn(),
			} as unknown as vscode.WorkspaceConfiguration)
			Reflect.deleteProperty(vscode.workspace, "workspaceFolders")
		})

		// The configuration double makes `get` key-aware, so only the gate key
		// reports true. The deny-side workspace layer must come from `inspect`.
		test("getState enforces workspace-scope denied commands even when global state is empty", async () => {
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
				get: vi.fn().mockImplementation((key: string) => key === "workspaceCommandListsEnabled"),
				inspect: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "deniedCommands" ? { key, workspaceValue: ["docker"] } : undefined,
					),
				update: vi.fn(),
			} as unknown as vscode.WorkspaceConfiguration)

			const state = await provider.getState()

			expect(state.deniedCommands).toEqual(["docker"])
		})

		test("getStateToPostToWebview shows the same effective command lists as getState", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			await provider.contextProxy.setValue("deniedCommands", ["git"])
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
				get: vi.fn().mockImplementation((key: string) => key === "workspaceCommandListsEnabled"),
				inspect: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "deniedCommands" ? { key, workspaceValue: ["docker"] } : undefined,
					),
				update: vi.fn(),
			} as unknown as vscode.WorkspaceConfiguration)

			const state = await provider.getStateToPostToWebview()

			// No global entry shadows the workspace entry, so display shows the global
			// layer plus that entry, which is what getState() enforces.
			expect(state.deniedCommands).toEqual(["git", "docker"])
			expect(state.allowedCommands).toEqual([])
		})

		test("getState returns the raw global command lists when the workspace layer differs", async () => {
			await provider.contextProxy.setValue("allowedCommands", ["git"])
			await provider.contextProxy.setValue("deniedCommands", ["curl"])
			const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: true })
			const inspect = vi.fn()
			// The user layer the copy stands for. A double that omits `globalValue` reports
			// an absent layer, and an absent allow layer is a deletion, not this copy.
			inspect.mockImplementation((key: string) => ({
				key,
				globalValue: key === "allowedCommands" ? ["git"] : ["curl"],
				workspaceValue: key === "allowedCommands" ? ["docker"] : ["pnpm"],
			}))
			config.inspect = inspect
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			const state = await provider.getState()

			// Per-folder enforcement re-composes from the raw global layers, so they must
			// differ from the window-composed pair. A dropped or composed field would make
			// enforcement use the first-folder lists.
			expect(state.globalAllowedCommands).toEqual(["git"])
			expect(state.globalDeniedCommands).toEqual(["curl"])
			expect(state.allowedCommands).toEqual(["git", "docker"])
			expect(state.deniedCommands).toEqual(["curl", "pnpm"])
		})

		test("getStateToPostToWebview posts the raw global command lists, not the composed pair", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			await provider.contextProxy.setValue("allowedCommands", ["git"])
			await provider.contextProxy.setValue("deniedCommands", ["curl"])
			const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: true })
			config.inspect = vi.fn().mockImplementation((key: string) => ({
				key,
				globalValue: key === "allowedCommands" ? ["git"] : ["curl"],
				workspaceValue: key === "allowedCommands" ? ["docker"] : ["pnpm"],
			}))
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			const state = await provider.getStateToPostToWebview()

			// The dialog stamps its save baseline from these two fields, so they must carry
			// the global layer alone. The "not" half stops the composed pair passing as raw:
			// a save fed the composed lists reports a workspace entry as one it displayed.
			expect(state.globalAllowedCommands).toEqual(["git"])
			expect(state.globalDeniedCommands).toEqual(["curl"])
			expect(state.globalAllowedCommands).not.toEqual(state.allowedCommands)
			expect(state.globalDeniedCommands).not.toEqual(state.deniedCommands)
		})

		test("getStateToPostToWebview reads the user layer that enforcement reads, not the stored copy", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			// The copy was seeded at activation and the user has since edited both lists,
			// so a view composed from the copy would show entries enforcement no longer uses.
			await provider.contextProxy.setValue("allowedCommands", ["git"])
			await provider.contextProxy.setValue("deniedCommands", ["curl"])
			const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: true })
			config.inspect = vi.fn().mockImplementation((key: string) => ({
				key,
				globalValue: key === "allowedCommands" ? ["echo"] : ["rm -rf"],
				workspaceValue: key === "allowedCommands" ? ["docker"] : ["pnpm"],
			}))
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			const state = await provider.getStateToPostToWebview()

			// The raw baseline fields are the live layer the dialog showed. The stale copy
			// entries stay out, so the save does not count them as shown.
			expect(state.globalAllowedCommands).toEqual(["echo"])
			expect(state.globalDeniedCommands).toEqual(["rm -rf"])
			// The display carries the live layer alone, composed with the workspace entries,
			// so the stale copy entry stays out of what the user sees.
			expect(state.allowedCommands).toEqual(["echo", "docker"])
			expect(state.deniedCommands).toEqual(["rm -rf", "pnpm"])
			// The raw and composed fields still differ, so a composed pair cannot pass as raw.
			expect(state.globalAllowedCommands).not.toEqual(state.allowedCommands)
		})

		test("getStateToPostToWebview leaves a copy entry of a user-deleted allow key out of the baseline", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			// The copy was seeded at activation with a customized list, so it does not equal
			// the shipped default. The user has since deleted the key from settings.json.
			await provider.contextProxy.setValue("allowedCommands", ["git"])
			const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: false })
			const shippedDefault = ["git log", "git diff", "git show"]
			config.inspect = vi
				.fn()
				.mockImplementation((key: string) =>
					key === "allowedCommands"
						? { key, globalValue: undefined, defaultValue: shippedDefault }
						: undefined,
				)
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			const state = await provider.getStateToPostToWebview()

			// A deleted allow key approves nothing, so the dialog did not show "git". The
			// baseline says so, and a user who types "git" again adds it.
			expect(state.globalAllowedCommands).toEqual([])
			// The dialog shows what enforcement reads: the live layer, which is empty here.
			expect(state.allowedCommands).toEqual([])
		})

		test("getStateToPostToWebview posts empty raw global lists when only the workspace layer is set", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockGateConfiguration(true)

			const state = await provider.getStateToPostToWebview()

			// An empty list is an observation, not an absent one: the save path falls back to
			// the merged baseline when the field is undefined, so an unset global layer that
			// posted undefined would report the workspace entry as shown at display.
			expect(state.globalAllowedCommands).toEqual([])
			expect(state.globalDeniedCommands).toEqual([])
			expect(state.allowedCommands).toEqual(["docker"])
			expect(state.allowedCommands).not.toEqual(state.globalAllowedCommands)
		})

		test("getState reads the raw global command lists after its awaits, so a save during them is kept", async () => {
			await provider.contextProxy.setValue("allowedCommands", ["git"])
			await provider.contextProxy.setValue("deniedCommands", ["curl"])
			// An unreadable configuration, so both live reads fall back to the state copy
			// and the copy the save writes during the await is what they must return.
			const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: true })
			config.inspect = vi.fn().mockReturnValue(undefined)
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)

			// Hold the first await of getState, so the save below lands inside it.
			let releaseCustomModes!: () => void
			const customModesPending = new Promise<void>((resolve) => {
				releaseCustomModes = () => resolve()
			})
			vi.mocked(provider.customModesManager.getCustomModes).mockImplementationOnce(async () => {
				await customModesPending
				return []
			})

			const pendingState = provider.getState()
			// The release runs in `finally`: a write that throws above it would otherwise
			// leave getState parked on its held await, with nothing left to settle it.
			try {
				await provider.contextProxy.setValue("allowedCommands", ["docker"])
				await provider.contextProxy.setValue("deniedCommands", ["pnpm"])
			} finally {
				releaseCustomModes()
			}

			const state = await pendingState

			// The lists describe the state at return time, not at call time. A read from
			// the call-time snapshot would return the pre-save entries instead.
			expect(state.globalAllowedCommands).toEqual(["docker"])
			expect(state.globalDeniedCommands).toEqual(["pnpm"])
			expect(state.allowedCommands).toEqual(["docker"])
			expect(state.deniedCommands).toEqual(["pnpm"])
			expect(state.globalAllowedCommands).not.toContain("git")
			expect(state.globalDeniedCommands).not.toContain("curl")
		})

		test("getState reads the command-policy flags with the lists they qualify, so a save during an await is kept", async () => {
			await provider.contextProxy.setValue("alwaysAllowExecute", true)
			await provider.contextProxy.setValue("autoApprovalEnabled", true)
			await provider.contextProxy.setValue("allowedCommands", [])

			// Hold the first await of getState, so the save below lands inside it.
			let releaseCustomModes!: () => void
			const customModesPending = new Promise<void>((resolve) => {
				releaseCustomModes = () => resolve()
			})
			vi.mocked(provider.customModesManager.getCustomModes).mockImplementationOnce(async () => {
				await customModesPending
				return []
			})

			const pendingState = provider.getState()
			try {
				await provider.contextProxy.setValue("alwaysAllowExecute", false)
				await provider.contextProxy.setValue("allowedCommands", ["docker"])
			} finally {
				releaseCustomModes()
			}

			const state = await pendingState

			// Both halves of the command policy describe the save, not the call. A flag
			// taken from the call-time snapshot would pair `true` with the saved
			// `["docker"]` entry and approve a command the user just disabled.
			expect(state.alwaysAllowExecute).toBe(false)
			expect(state.allowedCommands).toContain("docker")

			const result = await checkAutoApproval({
				state,
				ask: "command",
				text: "docker ps",
				cwd: "/root/one",
			})

			expect(result.decision).toBe("ask")
		})

		test("getState reads a per-tool approval flag beside the master switch, so a save during an await is kept", async () => {
			await provider.contextProxy.setValue("autoApprovalEnabled", false)
			await provider.contextProxy.setValue("alwaysAllowWrite", true)

			// Hold the first await of getState, so the save below lands inside it.
			let releaseCustomModes!: () => void
			const customModesPending = new Promise<void>((resolve) => {
				releaseCustomModes = () => resolve()
			})
			vi.mocked(provider.customModesManager.getCustomModes).mockImplementationOnce(async () => {
				await customModesPending
				return []
			})

			const pendingState = provider.getState()
			try {
				await provider.contextProxy.setValue("autoApprovalEnabled", true)
				await provider.contextProxy.setValue("alwaysAllowWrite", false)
			} finally {
				releaseCustomModes()
			}

			const state = await pendingState

			// The master gate and the per-tool flag it governs describe the save, not
			// the call. A per-tool flag taken from the call-time snapshot would stay
			// `true` while the gate reads the saved `true`, approving a write the user
			// just revoked.
			expect(state.autoApprovalEnabled).toBe(true)
			expect(state.alwaysAllowWrite).toBe(false)

			const result = await checkAutoApproval({
				state,
				ask: "tool",
				text: JSON.stringify({ tool: "editedExistingFile", path: "notes.md" }),
			})

			expect(result.decision).toBe("ask")
		})

		test("getState prefers the workspace-folder value for multi-root workspaces", async () => {
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
				get: vi.fn().mockImplementation((key: string) => key === "workspaceCommandListsEnabled"),
				inspect: vi
					.fn()
					.mockImplementation((key: string) =>
						key === "deniedCommands"
							? { key, workspaceValue: ["docker"], workspaceFolderValue: ["pnpm docker"] }
							: undefined,
					),
				update: vi.fn(),
			} as unknown as vscode.WorkspaceConfiguration)

			const state = await provider.getState()

			// The folder value replaces the workspace value. It does not union. The
			// effective get() value is ignored, so global entries cannot leak in.
			expect(state.deniedCommands).toEqual(["pnpm docker"])
		})

		test("getState scopes its command-list lookups to the first workspace folder", async () => {
			// Each folder gets its own configuration, chosen by the scope resource. An
			// unscoped lookup reads the second folder, so only a lookup scoped to the
			// first folder's uri returns its list.
			const firstFolder = { uri: makeUri("/root/one"), name: "first", index: 0 }
			const secondFolder = { uri: makeUri("/root/two"), name: "second", index: 1 }
			// workspaceFolders is readonly-typed in the mock, so set it through
			// defineProperty. The afterEach removes it again.
			Reflect.defineProperty(vscode.workspace, "workspaceFolders", {
				configurable: true,
				value: [firstFolder, secondFolder],
			})

			const firstFolderConfig = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: true })
			firstFolderConfig.inspect = vi
				.fn()
				.mockImplementation((key: string) =>
					key === "deniedCommands"
						? { key, workspaceValue: ["workspace docker"], workspaceFolderValue: ["pnpm docker"] }
						: undefined,
				)
			const secondFolderConfig = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: false })
			secondFolderConfig.inspect = vi
				.fn()
				.mockImplementation((key: string) =>
					key === "deniedCommands" ? { key, workspaceFolderValue: ["curl"] } : undefined,
				)
			vi.mocked(vscode.workspace.getConfiguration).mockImplementation((_section?: string, scope?: unknown) =>
				scope === firstFolder.uri ? firstFolderConfig : secondFolderConfig,
			)

			const state = await provider.getState()

			expect(state.deniedCommands).toEqual(["pnpm docker"])
			expect(state.workspaceCommandListsEnabled).toBe(true)
		})

		// The gate decides a workspace-only allow entry. Enabled, the entry joins the
		// effective lists. Disabled, enforcement ignores it.
		function mockGateConfiguration(enabled: boolean) {
			// The gate reader reads its value through `get`. The `inspect` override supplies the allow-side workspace layer.
			const config = makeWorkspaceConfiguration({ workspaceCommandListsEnabled: enabled })
			const inspect = vi.fn()
			inspect.mockImplementation((key: string) =>
				key === "allowedCommands" ? { key, workspaceValue: ["docker"] } : undefined,
			)
			config.inspect = inspect
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
		}

		// A profile that never set the gate reports nothing, so the provider must
		// apply the shared default. The workspace layer is present, so the default
		// direction (workspace entries stay inert) is visible.
		function mockUnsetGateConfiguration() {
			const config = makeWorkspaceConfiguration()
			const inspect = vi.fn()
			inspect.mockImplementation((key: string) =>
				key === "allowedCommands" ? { key, workspaceValue: ["docker"] } : undefined,
			)
			config.inspect = inspect
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
		}

		test("a workspace-only allow entry surfaces through getState and getStateToPostToWebview when the gate is on", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockGateConfiguration(true)

			const state = await provider.getState()
			const postedState = await provider.getStateToPostToWebview()

			expect(state.allowedCommands).toEqual(["docker"])
			expect(postedState.allowedCommands).toEqual(["docker"])
		})

		test("a workspace-only allow entry is absent from getState and getStateToPostToWebview when the gate is off", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockGateConfiguration(false)

			const state = await provider.getState()
			const postedState = await provider.getStateToPostToWebview()

			expect(state.allowedCommands).toEqual([])
			expect(postedState.allowedCommands).toEqual([])
		})

		test("getState returns the saved workspace command-list gate value", async () => {
			mockGateConfiguration(true)

			const state = await provider.getState()

			expect(state.workspaceCommandListsEnabled).toBe(true)
		})

		test("getState defaults the workspace command-list gate to the shared constant", async () => {
			mockGateConfiguration(false)

			const state = await provider.getState()

			expect(state.workspaceCommandListsEnabled).toBe(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED)
		})

		test("getStateToPostToWebview returns the saved workspace command-list gate value", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockGateConfiguration(true)

			const state = await provider.getStateToPostToWebview()

			expect(state.workspaceCommandListsEnabled).toBe(true)
		})

		test("getStateToPostToWebview defaults the workspace command-list gate to the shared constant", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockGateConfiguration(false)

			const state = await provider.getStateToPostToWebview()

			expect(state.workspaceCommandListsEnabled).toBe(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED)
		})

		test("getState defaults the workspace command-list gate when the configuration is unset", async () => {
			mockUnsetGateConfiguration()

			const state = await provider.getState()

			expect(state.workspaceCommandListsEnabled).toBe(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED)
			// An unset gate keeps the workspace entry out of the effective list.
			expect(state.allowedCommands).toEqual([])
		})

		test("getStateToPostToWebview defaults the workspace command-list gate when the configuration is unset", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			mockUnsetGateConfiguration()

			const state = await provider.getStateToPostToWebview()

			expect(state.workspaceCommandListsEnabled).toBe(DEFAULT_WORKSPACE_COMMAND_LISTS_ENABLED)
			expect(state.allowedCommands).toEqual([])
		})
	})

	test("getState returns the saved allowed read files", async () => {
		await provider.contextProxy.setValue("allowedReadFiles", ["notes.md"])

		const state = await provider.getState()

		expect(state.allowedReadFiles).toEqual(["notes.md"])
	})

	test("getState defaults allowed read files to an empty list", async () => {
		const state = await provider.getState()

		expect(state.allowedReadFiles).toEqual([])
	})

	test("getStateToPostToWebview returns the saved allowed read files", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("allowedReadFiles", ["notes.md"])

		const state = await provider.getStateToPostToWebview()

		expect(state.allowedReadFiles).toEqual(["notes.md"])
	})

	describe("prompt cache TTL round trip", () => {
		// The provider-settings route: the knob rides `apiConfiguration`, so the
		// round trip is the profile write plus the state post, with no dedicated
		// message type and no settings-specific branch in the message handler.
		test("a saved 1h survives a fresh getStateToPostToWebview payload", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			await provider.upsertProviderProfile("ttl-profile", {
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-sonnet-4-5",
				apiKey: "test-key",
				promptCacheTtl: "1h",
			})

			// A fresh read, not the in-memory value the save path just wrote: this is
			// the "saved control reverts visually" case the checklist calls out.
			const posted = await provider.getStateToPostToWebview()

			expect(posted.apiConfiguration.promptCacheTtl).toBe("1h")
			expect((await provider.getState()).apiConfiguration.promptCacheTtl).toBe("1h")
		})

		test("an unset knob stays absent rather than becoming an explicit 5m", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			await provider.upsertProviderProfile("default-ttl-profile", {
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-sonnet-4-5",
				apiKey: "test-key",
			})

			const posted = await provider.getStateToPostToWebview()

			// Consumers apply the vendor default, so the stored value must be absent
			// rather than a literal "5m" that would look like a user choice.
			expect(posted.apiConfiguration.promptCacheTtl).toBeUndefined()
			expect(posted.apiConfiguration).not.toHaveProperty("promptCacheTtl", "5m")
		})

		test("a hand-edited 1h for a model without the capability is stored, not silently rewritten", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// MiniMax caches prompts but advertises no TTL class. The profile can only
			// have been written by hand or imported, and the save path must keep what
			// the user stored: capability is enforced where the request is built (the
			// emitter fails closed), so a save-time rewrite would be a second, silent
			// source of truth for the same rule.
			await provider.upsertProviderProfile("hand-edited-profile", {
				apiProvider: providerIdentifiers.minimax,
				apiKey: "test-key",
				promptCacheTtl: "1h",
			})

			const posted = await provider.getStateToPostToWebview()

			expect(posted.apiConfiguration.promptCacheTtl).toBe("1h")
		})
	})

	test("getStateToPostToWebview sends the MCP tool status of the current task, or null", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		expect((await provider.getStateToPostToWebview()).mcpToolStatus).toBeNull()

		const status = { attachedToolNames: ["mcp--s--a"], totalScoped: 60 }
		const task = new Task(defaultTaskOptions)
		await provider.addClineToStack(task)
		vi.spyOn(provider, "getCurrentTask").mockReturnValue(Object.assign(task, { mcpToolStatus: { value: status } }))

		expect((await provider.getStateToPostToWebview()).mcpToolStatus).toEqual(status)
	})

	test("getStateToPostToWebview reads the MCP tool status after its last await", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const task = Object.assign(new Task(defaultTaskOptions), { mcpToolStatus: { value: null as unknown } })
		await provider.addClineToStack(task)
		vi.spyOn(provider, "getCurrentTask").mockReturnValue(task)
		const status = { attachedToolNames: ["mcp--s--a"], totalScoped: 60 }
		const { kimiCodeOAuthManager } = await import("../../../integrations/kimi-code/oauth")
		let releaseAuth!: (authenticated: boolean) => void
		const auth = vi.spyOn(kimiCodeOAuthManager, "isAuthenticated").mockReturnValue(
			new Promise((resolve) => {
				releaseAuth = resolve
			}),
		)
		let settled = false
		const posted = provider.getStateToPostToWebview().finally(() => {
			settled = true
		})

		await vi.waitFor(() => expect(auth).toHaveBeenCalled())
		expect(settled).toBe(false)
		task.mcpToolStatus.value = status
		releaseAuth(false)

		expect((await posted).mcpToolStatus).toEqual(status)
	})

	test("getStateToPostToWebview defaults allowed read files to an empty list", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const state = await provider.getStateToPostToWebview()

		expect(state.allowedReadFiles).toEqual([])
	})

	describe("date and time display settings", () => {
		const defaults = { timeFormat: "auto", dateFormat: "auto", showRelativeTimes: true }

		/** Saves through the real `updateSettings` handler, as the settings view does. */
		const save = async (updatedSettings: Record<string, unknown>) => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = vi.mocked(mockWebviewView.webview.onDidReceiveMessage).mock.calls[0][0]
			await messageHandler({ type: "updateSettings", updatedSettings })
		}

		test.each(Object.entries(defaults))("%s is %j when it was never saved", async (key, expected) => {
			await provider.resolveWebviewView(mockWebviewView)

			expect(await provider.getState()).toMatchObject({ [key]: expected })
			expect(await provider.getStateToPostToWebview()).toMatchObject({ [key]: expected })
		})

		test.each([
			["timeFormat", "12h"],
			["timeFormat", "24h"],
			["timeFormat", "auto"],
			["dateFormat", "mdy"],
			["dateFormat", "dmy"],
			["dateFormat", "ymd"],
			["dateFormat", "auto"],
			["showRelativeTimes", true],
			["showRelativeTimes", false],
		])("a saved %s of %j is stored and returned to the webview", async (key, value) => {
			mockPostMessage.mockClear()
			await save({ [key]: value })

			expect(mockContext.globalState.update).toHaveBeenCalledWith(key, value)
			expect(await provider.getState()).toMatchObject({ [key]: value })
			expect(await provider.getStateToPostToWebview()).toMatchObject({ [key]: value })
			// The open webview is told, so the saved value does not revert on screen.
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({ type: "state", state: expect.objectContaining({ [key]: value }) }),
			)
		})

		test("the state refresh after a save reaches the active webview with the saved time format", async () => {
			mockPostMessage.mockClear()

			await save({ timeFormat: "24h" })

			const posted: unknown[][] = mockPostMessage.mock.calls
			const states = posted
				.map(([message]) => message as { type?: string; state?: { timeFormat?: string } })
				.filter((message) => message.type === "state")
			expect(states.length).toBeGreaterThan(0)
			expect(states.at(-1)?.state?.timeFormat).toBe("24h")
		})

		test("an explicit false is kept, not replaced by the default of true", async () => {
			await save({ showRelativeTimes: false })

			expect((await provider.getState()).showRelativeTimes).toBe(false)
			expect((await provider.getStateToPostToWebview()).showRelativeTimes).toBe(false)
		})

		test("all three are saved together and returned together", async () => {
			await save({ timeFormat: "24h", dateFormat: "dmy", showRelativeTimes: false })

			const expected = { timeFormat: "24h", dateFormat: "dmy", showRelativeTimes: false }
			expect(await provider.getState()).toMatchObject(expected)
			expect(await provider.getStateToPostToWebview()).toMatchObject(expected)
		})

		test("saving one setting leaves the others at their defaults", async () => {
			await save({ timeFormat: "12h" })

			expect(await provider.getStateToPostToWebview()).toMatchObject({ ...defaults, timeFormat: "12h" })
		})
	})

	test("getState returns the saved allowed write files", async () => {
		await provider.contextProxy.setValue("allowedWriteFiles", ["notes.md"])

		const state = await provider.getState()

		expect(state.allowedWriteFiles).toEqual(["notes.md"])
	})

	test("getState defaults allowed write files to an empty list", async () => {
		const state = await provider.getState()

		expect(state.allowedWriteFiles).toEqual([])
	})

	test("getStateToPostToWebview returns the saved allowed write files", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("allowedWriteFiles", ["notes.md"])

		const state = await provider.getStateToPostToWebview()

		expect(state.allowedWriteFiles).toEqual(["notes.md"])
	})

	test("getStateToPostToWebview defaults allowed write files to an empty list", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const state = await provider.getStateToPostToWebview()

		expect(state.allowedWriteFiles).toEqual([])
	})

	test.each([
		{
			threshold: undefined,
			initialK: undefined,
			turns: undefined,
			searchK: undefined,
			expectedThreshold: 50,
			expectedK: 30,
			expectedTurns: 7,
			expectedSearchK: 10,
		},
		{
			threshold: 0,
			initialK: 7,
			turns: 0,
			searchK: 1,
			expectedThreshold: 0,
			expectedK: 7,
			expectedTurns: 0,
			expectedSearchK: 1,
		},
		{
			threshold: 100,
			initialK: 20,
			turns: 3,
			searchK: 25,
			expectedThreshold: 100,
			expectedK: 20,
			expectedTurns: 3,
			expectedSearchK: 25,
		},
		{
			threshold: -1,
			initialK: NaN,
			turns: -1,
			searchK: 0,
			expectedThreshold: 50,
			expectedK: 30,
			expectedTurns: 7,
			expectedSearchK: 10,
		},
		{
			threshold: Infinity,
			initialK: 0,
			turns: NaN,
			searchK: 1.5,
			expectedThreshold: 50,
			expectedK: 30,
			expectedTurns: 7,
			expectedSearchK: 10,
		},
	])(
		"round-trips MCP routing settings ($threshold, $initialK, $turns, $searchK)",
		async ({
			threshold,
			initialK,
			turns,
			searchK,
			expectedThreshold,
			expectedK,
			expectedTurns,
			expectedSearchK,
		}) => {
			await provider.resolveWebviewView(mockWebviewView)
			await provider.contextProxy.setValue("mcp.dynamicLoad.threshold", threshold)
			await provider.contextProxy.setValue("mcp.dynamicLoad.initialK", initialK)
			await provider.contextProxy.setValue("mcp.dynamicLoad.searchTurns", turns)
			await provider.contextProxy.setValue("mcp.dynamicLoad.searchK", searchK)
			for (const state of [await provider.getState(), await provider.getStateToPostToWebview()]) {
				expect(state["mcp.dynamicLoad.threshold"]).toBe(expectedThreshold)
				expect(state["mcp.dynamicLoad.initialK"]).toBe(expectedK)
				expect(state["mcp.dynamicLoad.searchTurns"]).toBe(expectedTurns)
				expect(state["mcp.dynamicLoad.searchK"]).toBe(expectedSearchK)
			}
		},
	)

	test("getStateToPostToWebview returns the saved destructive command guard setting", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("destructiveCommandGuardEnabled", true)

		const state = await provider.getStateToPostToWebview()

		expect(state.destructiveCommandGuardEnabled).toBe(true)
	})

	test("getStateToPostToWebview disables destructive command guard by default", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const state = await provider.getStateToPostToWebview()

		expect(state.destructiveCommandGuardEnabled).toBe(false)
	})

	test("getStateToPostToWebview returns the saved dynamicThinkingEffort experiment when enabled", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("experiments", {
			...experimentDefault,
			dynamicThinkingEffort: true,
		})

		const state = await provider.getStateToPostToWebview()

		expect(state.experiments).toEqual({ ...experimentDefault, dynamicThinkingEffort: true })
	})

	test("getStateToPostToWebview returns the saved dynamicThinkingEffort experiment when explicitly disabled", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		// A second experiment is enabled on purpose: a projection that fell back to
		// experimentDefault whenever the flag was false would still satisfy a
		// fixture-equals-default assertion, and it would discard this enabled
		// experiment on the way.
		await provider.contextProxy.setValue("experiments", {
			...experimentDefault,
			preventFocusDisruption: true,
			dynamicThinkingEffort: false,
		})

		const state = await provider.getStateToPostToWebview()

		expect(state.experiments).toEqual({
			...experimentDefault,
			preventFocusDisruption: true,
			dynamicThinkingEffort: false,
		})
	})

	test("getStateToPostToWebview defaults dynamicThinkingEffort to false when experiments are unset", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const state = await provider.getStateToPostToWebview()

		expect(state.experiments).toEqual({ ...experimentDefault, dynamicThinkingEffort: false })
	})

	test("getStateToPostToWebview returns the saved blanket auto-deny setting", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("alwaysDenyUnapprovedCommands", true)

		const state = await provider.getStateToPostToWebview()

		expect(state.alwaysDenyUnapprovedCommands).toBe(true)
	})

	test("getStateToPostToWebview disables blanket auto-deny by default", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const state = await provider.getStateToPostToWebview()

		expect(state.alwaysDenyUnapprovedCommands).toBe(false)
	})

	test("language is set to VSCode language", async () => {
		// Mock VSCode language as Spanish
		;(vscode.env as any).language = "pt-BR"

		const state = await provider.getState()
		expect(state.language).toBe("pt-BR")
	})

	test("writeDelayMs defaults to DEFAULT_WRITE_DELAY_MS", async () => {
		// Mock globalState.get to return undefined for writeDelayMs (typed reassignment,
		// same pattern as the customModePrompts test below — Memento.get has no mock type)
		mockContext.globalState.get = vi.fn((key: string) => {
			return key === "writeDelayMs" ? undefined : null
		})

		const state = await provider.getState()
		expect(state.writeDelayMs).toBe(DEFAULT_WRITE_DELAY_MS)
	})

	test("getStateToPostToWebview returns the persisted writeDelayMs value", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Simulate the updateSettings handler storing the value.
		await provider.contextProxy.setValue("writeDelayMs", 500)

		const state = await provider.getStateToPostToWebview()

		expect(state.writeDelayMs).toBe(500)
	})

	test("getStateToPostToWebview defaults writeDelayMs to DEFAULT_WRITE_DELAY_MS when unset", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Ensure the setting is not persisted.
		await provider.contextProxy.setValue("writeDelayMs", undefined)

		const state = await provider.getStateToPostToWebview()

		expect(state.writeDelayMs).toBe(DEFAULT_WRITE_DELAY_MS)
	})

	test.each([true, false, undefined])(
		"returns the saved output collapse preference (%s) to the webview",
		async (value) => {
			await provider.resolveWebviewView(mockWebviewView)
			await provider.contextProxy.setValue("collapseCommandOutputByDefault", value)
			expect((await provider.getState()).collapseCommandOutputByDefault).toBe(value ?? false)
			expect((await provider.getStateToPostToWebview()).collapseCommandOutputByDefault).toBe(value ?? false)
		},
	)

	test.each(["small", "medium", "large", undefined] as const)(
		"returns the saved terminal output preview size (%s) to the webview",
		async (value) => {
			await provider.resolveWebviewView(mockWebviewView)
			await provider.contextProxy.setValue("terminalOutputPreviewSize", value)
			expect((await provider.getState()).terminalOutputPreviewSize).toBe(
				value ?? DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
			)
			expect((await provider.getStateToPostToWebview()).terminalOutputPreviewSize).toBe(
				value ?? DEFAULT_TERMINAL_OUTPUT_PREVIEW_SIZE,
			)
		},
	)

	test("getState applies fallback defaults for write, diff, and terminal settings", async () => {
		// Mock globalState.get to return undefined for the fallback settings
		// (typed reassignment — Memento.get has no mock type, same pattern as the
		// writeDelayMs default test above)
		mockContext.globalState.get = vi.fn((key: string) => {
			if (
				[
					"writeDelayMs",
					"diffFuzzyThreshold",
					"terminalShellIntegrationTimeout",
					"terminalShellIntegrationDisabled",
					"terminalCommandDelay",
				].includes(key)
			) {
				return undefined
			}

			return null
		})

		const state = await provider.getState()

		expect(state.writeDelayMs).toBe(DEFAULT_WRITE_DELAY_MS)
		expect(state.diffFuzzyThreshold).toBe(DEFAULT_DIFF_FUZZY_THRESHOLD)
		expect(state.terminalShellIntegrationTimeout).toBe(Terminal.defaultShellIntegrationTimeout)
		expect(state.terminalShellIntegrationDisabled).toBe(true)
		expect(state.terminalCommandDelay).toBe(0)
	})

	test("getState passes through defined write/diff/terminal values instead of defaults", async () => {
		await provider.contextProxy.setValue("writeDelayMs", 500)
		await provider.contextProxy.setValue("diffFuzzyThreshold", 0.5)
		await provider.contextProxy.setValue("terminalShellIntegrationTimeout", 99999)
		await provider.contextProxy.setValue("terminalShellIntegrationDisabled", false)
		await provider.contextProxy.setValue("terminalCommandDelay", 1234)

		const state = await provider.getState()

		expect(state.writeDelayMs).toBe(500)
		expect(state.diffFuzzyThreshold).toBe(0.5)
		expect(state.terminalShellIntegrationTimeout).toBe(99999)
		expect(state.terminalShellIntegrationDisabled).toBe(false)
		expect(state.terminalCommandDelay).toBe(1234)
	})

	test("handles writeDelayMs message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({ type: "updateSettings", updatedSettings: { writeDelayMs: 2000 } })

		expect(updateGlobalStateSpy).toHaveBeenCalledWith("writeDelayMs", 2000)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("writeDelayMs", 2000)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("updates sound utility when sound setting changes", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Get the message handler from onDidReceiveMessage
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Simulate setting sound to enabled
		await messageHandler({ type: "updateSettings", updatedSettings: { soundEnabled: true } })
		expect(updateGlobalStateSpy).toHaveBeenCalledWith("soundEnabled", true)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("soundEnabled", true)
		expect(mockPostMessage).toHaveBeenCalled()

		// Simulate setting sound to disabled
		await messageHandler({ type: "updateSettings", updatedSettings: { soundEnabled: false } })
		expect(mockContext.globalState.update).toHaveBeenCalledWith("soundEnabled", false)
		expect(mockPostMessage).toHaveBeenCalled()

		// Simulate setting tts to enabled
		await messageHandler({ type: "updateSettings", updatedSettings: { ttsEnabled: true } })
		expect(setTtsEnabled).toHaveBeenCalledWith(true)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("ttsEnabled", true)
		expect(mockPostMessage).toHaveBeenCalled()

		// Simulate setting tts to disabled
		await messageHandler({ type: "updateSettings", updatedSettings: { ttsEnabled: false } })
		expect(setTtsEnabled).toHaveBeenCalledWith(false)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("ttsEnabled", false)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("autoCondenseContext defaults to true", async () => {
		// Mock globalState.get to return undefined for autoCondenseContext
		;(mockContext.globalState.get as any).mockImplementation((key: string) => {
			return key === "autoCondenseContext" ? undefined : null
		})
		const state = await provider.getState()
		expect(state.autoCondenseContext).toBe(true)
	})

	test("handles autoCondenseContext message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
		await messageHandler({ type: "updateSettings", updatedSettings: { autoCondenseContext: false } })
		expect(updateGlobalStateSpy).toHaveBeenCalledWith("autoCondenseContext", false)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("autoCondenseContext", false)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("autoCondenseContextPercent defaults to 100", async () => {
		// Mock globalState.get to return undefined for autoCondenseContextPercent
		;(mockContext.globalState.get as any).mockImplementation((key: string) => {
			return key === "autoCondenseContextPercent" ? undefined : null
		})

		const state = await provider.getState()
		expect(state.autoCondenseContextPercent).toBe(100)
	})

	test("handles autoCondenseContextPercent message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({ type: "updateSettings", updatedSettings: { autoCondenseContextPercent: 75 } })

		expect(updateGlobalStateSpy).toHaveBeenCalledWith("autoCondenseContextPercent", 75)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("autoCondenseContextPercent", 75)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	describe("auto-close settings are included in posted state", () => {
		it("getStateToPostToWebview returns saved autoCloseZooOpenedFiles value", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Simulate the updateSettings handler storing the value.
			await provider.contextProxy.setValue("autoCloseZooOpenedFiles", false)
			await provider.contextProxy.setValue("autoCloseZooOpenedFilesAfterUserEdited", true)
			await provider.contextProxy.setValue("autoCloseZooOpenedNewFiles", true)

			const state = await provider.getStateToPostToWebview()

			// The saved values must be present in the state posted to the webview.
			expect(state.autoCloseZooOpenedFiles).toBe(false)
			expect(state.autoCloseZooOpenedFilesAfterUserEdited).toBe(true)
			expect(state.autoCloseZooOpenedNewFiles).toBe(true)
		})

		it("getStateToPostToWebview defaults autoCloseZooOpenedFiles to false when unset", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Ensure the settings are not set.
			await provider.contextProxy.setValue("autoCloseZooOpenedFiles", undefined)
			await provider.contextProxy.setValue("autoCloseZooOpenedFilesAfterUserEdited", undefined)
			await provider.contextProxy.setValue("autoCloseZooOpenedNewFiles", undefined)

			const state = await provider.getStateToPostToWebview()

			// Unset values should default to their documented defaults (opt-in).
			expect(state.autoCloseZooOpenedFiles).toBe(false)
			expect(state.autoCloseZooOpenedFilesAfterUserEdited).toBe(false)
			expect(state.autoCloseZooOpenedNewFiles).toBe(false)
		})

		it("getState returns saved autoCloseZooOpenedFiles value for DiffViewProvider", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			await provider.contextProxy.setValue("autoCloseZooOpenedFiles", false)
			await provider.contextProxy.setValue("autoCloseZooOpenedFilesAfterUserEdited", true)
			await provider.contextProxy.setValue("autoCloseZooOpenedNewFiles", true)

			const state = await provider.getState()

			// DiffViewProvider reads from getState(); all three fields must be present
			// so a regression that drops any of them is caught.
			expect(state.autoCloseZooOpenedFiles).toBe(false)
			expect(state.autoCloseZooOpenedFilesAfterUserEdited).toBe(true)
			expect(state.autoCloseZooOpenedNewFiles).toBe(true)
		})
	})

	it("getStateToPostToWebview passes through defined diffFuzzyThreshold value", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		await provider.contextProxy.setValue("diffFuzzyThreshold", 0.5)

		const state = await provider.getStateToPostToWebview()

		expect(state.diffFuzzyThreshold).toBe(0.5)
	})

	it("loads saved API config when switching modes", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		const profile: ProviderSettingsEntry = {
			name: "test-config",
			id: "test-id",
			apiProvider: providerIdentifiers.anthropic,
		}

		provider["initialModeConfigIds"] = Promise.resolve({ architect: "test-id" })
		;(provider as any).providerSettingsManager = {
			getModeConfigId: vi.fn().mockResolvedValue("test-id"),
			listConfig: vi.fn().mockResolvedValue([profile]),
			activateProfile: vi.fn().mockResolvedValue(profile),
			setModeConfig: vi.fn(),
			getProfile: vi.fn().mockResolvedValue(profile),
		} as any

		// Switch to architect mode
		await messageHandler({ type: "mode", text: "architect" })

		// Should load the saved config for architect mode
		expect(provider.providerSettingsManager.getModeConfigId).not.toHaveBeenCalled()
		expect(provider.providerSettingsManager.activateProfile).toHaveBeenCalledWith({ name: "test-config" })
		expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("test-config")
	})

	it("prefers this window's mode profile over one another window saved in shared storage", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		const manager = provider.providerSettingsManager
		vi.spyOn(manager, "getModeConfigId").mockResolvedValue("other-window-id")
		vi.spyOn(manager, "setModeConfig").mockResolvedValue(undefined)

		vi.spyOn(manager, "listConfig").mockResolvedValue([{ name: "local", id: "this-window-id" }])

		await provider["setModeConfig"]("code", "this-window-id")

		expect(manager.setModeConfig).toHaveBeenCalledWith("code", "this-window-id")
		await expect(provider["getModeConfigId"]("code")).resolves.toBe("this-window-id")
		// An unmapped mode keeps this provider's current profile.
		await expect(provider["getModeConfigId"]("architect")).resolves.toBeUndefined()
	})

	describe("mode profile initialization and imports", () => {
		const profiles = {
			currentApiConfigName: "first",
			apiConfigs: { first: { id: "id1" }, second: { id: "id2" }, imported: { id: "id3" } },
			modeApiConfigs: { code: "id1", architect: "id1" },
		}
		let createdProviders: ClineProvider[]

		const newProvider = () => {
			const created = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			createdProviders.push(created)
			return created
		}

		beforeEach(async () => {
			createdProviders = []
			await provider.providerSettingsManager.import(profiles)
		})

		afterEach(async () => {
			for (const created of createdProviders) {
				await created.dispose()
			}
			vi.restoreAllMocks()
		})

		it("captures the opening snapshot during construction and waits for it on lookup", async () => {
			let resolveSnapshot!: (value: Record<string, string>) => void
			const snapshot = new Promise<Record<string, string>>((resolve) => {
				resolveSnapshot = resolve
			})
			const getSnapshot = vi
				.spyOn(ProviderSettingsManager.prototype, "getModeConfigIds")
				.mockReturnValue(snapshot)
			const created = newProvider()
			expect(getSnapshot).toHaveBeenCalledOnce()

			let settled = false
			const lookup = created["getModeConfigId"]("code").then((id) => {
				settled = true
				return id
			})
			// Flush the real manager's initialization while the opening snapshot is pending.
			await created.providerSettingsManager.listConfig()
			expect(settled).toBe(false)

			resolveSnapshot({ code: "id2" })
			await expect(lookup).resolves.toBe("id2")
			expect(getSnapshot).toHaveBeenCalledOnce()
		})

		it("isolates two providers using the same shared profile store", async () => {
			const first = newProvider()
			const second = newProvider()
			await Promise.all([first["initialModeConfigIds"], second["initialModeConfigIds"]])

			await first.setModeConfig("code", "id2")

			await expect(second.providerSettingsManager.getModeConfigId("code")).resolves.toBe("id2")
			await expect(first["getModeConfigId"]("code")).resolves.toBe("id2")
			await expect(second["getModeConfigId"]("code")).resolves.toBe("id1")
		})

		it("keeps an unmapped mode local when another provider saves a mapping later", async () => {
			await provider.providerSettingsManager.saveConfig("first", {
				id: "id1",
				apiProvider: providerIdentifiers.openrouter,
			})
			const first = newProvider()
			const second = newProvider()
			await Promise.all([first["initialModeConfigIds"], second["initialModeConfigIds"]])

			await second.setModeConfig("new-mode", "id2")

			await expect(first.providerSettingsManager.getModeConfigId("new-mode")).resolves.toBe("id2")
			await expect(first["getModeConfigId"]("new-mode")).resolves.toBeUndefined()
			await expect(second["getModeConfigId"]("new-mode")).resolves.toBe("id2")
			await first.contextProxy.initialize()
			await replaceProviderSettings(first.contextProxy, { apiProvider: providerIdentifiers.openrouter }, "first")
			await first.handleModeSwitch("new-mode")
			await first.handleModeSwitch("code")
			await first.handleModeSwitch("new-mode")
			await expect(first["getModeConfigId"]("new-mode")).resolves.toBe("id1")
			await expect(second.providerSettingsManager.getModeConfigId("new-mode")).resolves.toBe("id2")
			await expect(newProvider()["getModeConfigId"]("new-mode")).resolves.toBe("id2")
		})

		it.each(["success", "profile write fails", "later settings write fails"])(
			"refreshes imported local and snapshot choices only after profiles persist: %s",
			async (outcome) => {
				const first = newProvider()
				const second = newProvider()
				await Promise.all([first["initialModeConfigIds"], second["initialModeConfigIds"]])
				await first.setModeConfig("code", "id2")
				vi.mocked(fsPromises.readFile).mockResolvedValueOnce(
					JSON.stringify({
						providerProfiles: { ...profiles, modeApiConfigs: { code: "id3", architect: "id3" } },
						globalSettings: {},
					}),
				)
				if (outcome === "profile write fails") {
					vi.spyOn(mockContext.secrets, "store").mockRejectedValueOnce(new Error("profile write failed"))
				} else if (outcome === "later settings write fails") {
					vi.spyOn(first.contextProxy, "setValues").mockRejectedValueOnce(new Error("settings write failed"))
				}

				const result = await importSettingsFromPath("/test/settings.json", {
					providerSettingsManager: first.providerSettingsManager,
					contextProxy: first.contextProxy,
					customModesManager: first.customModesManager,
				})

				expect(result.success).toBe(outcome === "success")
				await expect(first["getModeConfigId"]("code")).resolves.toBe(
					outcome === "profile write fails" ? "id2" : "id3",
				)
				await expect(first["getModeConfigId"]("architect")).resolves.toBe(
					outcome === "profile write fails" ? "id1" : "id3",
				)
				await expect(second["getModeConfigId"]("code")).resolves.toBe("id1")
				if (outcome !== "profile write fails") {
					await second.setModeConfig("code", "id2")
					await second.setModeConfig("architect", "id2")
					await expect(first["getModeConfigId"]("code")).resolves.toBe("id3")
					await expect(first["getModeConfigId"]("architect")).resolves.toBe("id3")
				}
			},
		)
	})

	describe("mode profile snapshot", () => {
		beforeEach(() => {
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue(
				["opened-with-id", "chosen-id", "reset-id"].map((id) => ({ name: id, id })),
			)
		})

		it("keeps the prior choice when the shared write fails", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ code: "opened-with-id" })
			const error = new Error("write failed")
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(error)

			await expect(provider.setModeConfig("code", "failed-id")).rejects.toBe(error)
			await expect(provider["getModeConfigId"]("code")).resolves.toBe("opened-with-id")
		})

		it("returns undefined when no mapping exists", async () => {
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)

			await expect(provider["getModeConfigId"]("new-custom-mode")).resolves.toBeUndefined()
		})

		it.each(["local", "snapshot"])("ignores a stale %s ID after another window resets profiles", async (source) => {
			if (source === "local") {
				provider["localModeConfigIds"].set("code", "removed-id")
			} else {
				provider["initialModeConfigIds"] = Promise.resolve({ code: "removed-id" })
			}
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("reset-id")

			await expect(provider["getModeConfigId"]("code")).resolves.toBe("reset-id")
		})

		it("keeps the choice this window opened with when another window changes the shared value", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "opened-with-id" })
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("other-window-id")

			await expect(provider["getModeConfigId"]("architect")).resolves.toBe("opened-with-id")
			// A mode created after this window opened keeps this provider's current profile.
			await expect(provider["getModeConfigId"]("new-custom-mode")).resolves.toBeUndefined()
		})

		it("prefers an explicit local choice over the snapshot", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ architect: "opened-with-id" })
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)

			await provider["setModeConfig"]("architect", "chosen-id")

			await expect(provider["getModeConfigId"]("architect")).resolves.toBe("chosen-id")
		})

		it("keeps the current profile when the snapshot cannot be read", async () => {
			vi.spyOn(provider.providerSettingsManager, "getModeConfigIds").mockRejectedValue(new Error("unreadable"))
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("shared-id")

			provider["captureInitialModeConfigIds"]()

			await expect(provider["getModeConfigId"]("architect")).resolves.toBeUndefined()
		})

		it("turns off telemetry before task shutdown and refreshes profiles during reset", async () => {
			const { t } = await import("../../../i18n")
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "resetAllConfigs").mockResolvedValue(undefined)
			const reset = vi.spyOn(provider.contextProxy, "resetAllState").mockResolvedValue(undefined)
			// The shared custom-modes mock does not implement reset.
			Object.assign(provider.customModesManager, { resetCustomModes: vi.fn().mockResolvedValue(undefined) })
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigIds").mockResolvedValue({ code: "reset-id" })
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			await provider["setModeConfig"]("code", "removed-profile-id")

			const telemetry = TelemetryService.instance
			const updateTelemetryState = vi.spyOn(telemetry, "updateTelemetryState")
			telemetry.updateTelemetryState(true)
			updateTelemetryState.mockClear()
			provider["taskRegistry"].push(new Task(defaultTaskOptions))
			const shutdown = vi.spyOn(provider, "removeClineFromStack").mockImplementation(async () => {
				expect(updateTelemetryState).toHaveBeenLastCalledWith(false)
				provider["taskRegistry"].pop()
				return undefined
			})

			await provider.resetState()

			expect(reset).toHaveBeenCalledOnce()
			expect(shutdown).toHaveBeenCalledOnce()
			shutdown.mockRestore()
			updateTelemetryState.mockRestore()

			await expect(provider["getModeConfigId"]("code")).resolves.toBe("reset-id")
		})
	})

	it("keeps the current config locally when switching to a mode without a config", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		;(provider as any).providerSettingsManager = {
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
			listConfig: vi
				.fn()
				.mockResolvedValue([
					{ name: "current-config", id: "current-id", apiProvider: providerIdentifiers.anthropic },
				]),
			setModeConfig: vi.fn(),
		} as any

		await provider.contextProxy.initialize()
		await provider.setValue("currentApiConfigName", "current-config")

		// Switch to architect mode
		await messageHandler({ type: "mode", text: "architect" })

		await expect(provider["getModeConfigId"]("architect")).resolves.toBe("current-id")
		expect(provider.providerSettingsManager.setModeConfig).not.toHaveBeenCalled()
	})

	it("saves config as default for current mode when loading config", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		const profile: ProviderSettingsEntry = {
			apiProvider: providerIdentifiers.anthropic,
			id: "new-id",
			name: "new-config",
		}

		;(provider as any).providerSettingsManager = {
			activateProfile: vi.fn().mockResolvedValue(profile),
			getProfile: vi.fn().mockResolvedValue(profile),
			listConfig: vi.fn().mockResolvedValue([profile]),
			setModeConfig: vi.fn(),
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
		} as any

		// First set the mode
		await messageHandler({ type: "mode", text: "architect" })

		// Then load the config
		await messageHandler({ type: "loadApiConfiguration", text: "new-config" })

		// Should save new config as default for architect mode
		expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("architect", "new-id")
	})

	it("load API configuration by ID works and updates mode config", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		const profile: ProviderSettingsEntry = {
			name: "config-by-id",
			id: "config-id-123",
			apiProvider: providerIdentifiers.anthropic,
		}

		;(provider as any).providerSettingsManager = {
			activateProfile: vi.fn().mockResolvedValue(profile),
			getProfile: vi.fn().mockResolvedValue(profile),
			listConfig: vi.fn().mockResolvedValue([profile]),
			setModeConfig: vi.fn(),
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
		} as any

		// First set the mode
		await messageHandler({ type: "mode", text: "architect" })

		// Then load the config by ID
		await messageHandler({ type: "loadApiConfigurationById", text: "config-id-123" })

		// Should save new config as default for architect mode
		expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("architect", "config-id-123")

		// Ensure the `activateProfile` method was called with the correct ID
		expect(provider.providerSettingsManager.activateProfile).toHaveBeenCalledWith({ id: "config-id-123" })
	})

	test("handles showRooIgnoredFiles setting", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Default value should be false
		expect((await provider.getState()).showRooIgnoredFiles).toBe(false)

		// Test showRooIgnoredFiles with true
		await messageHandler({ type: "updateSettings", updatedSettings: { showRooIgnoredFiles: true } })
		expect(mockContext.globalState.update).toHaveBeenCalledWith("showRooIgnoredFiles", true)
		expect(mockPostMessage).toHaveBeenCalled()
		expect((await provider.getState()).showRooIgnoredFiles).toBe(true)

		// Test showRooIgnoredFiles with false
		await messageHandler({ type: "updateSettings", updatedSettings: { showRooIgnoredFiles: false } })
		expect(mockContext.globalState.update).toHaveBeenCalledWith("showRooIgnoredFiles", false)
		expect(mockPostMessage).toHaveBeenCalled()
		expect((await provider.getState()).showRooIgnoredFiles).toBe(false)
	})

	test("handles updatePrompt message correctly", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock existing prompts
		const existingPrompts = {
			code: {
				roleDefinition: "existing code role",
				customInstructions: "existing code prompt",
			},
			architect: {
				roleDefinition: "existing architect role",
				customInstructions: "existing architect prompt",
			},
		}

		await provider.setValue("customModePrompts", existingPrompts)

		// Test updating a prompt
		await messageHandler({
			type: "updatePrompt",
			promptMode: "code",
			customPrompt: "new code prompt",
		})

		// Verify state was updated correctly
		expect(mockContext.globalState.update).toHaveBeenCalledWith("customModePrompts", {
			...existingPrompts,
			code: "new code prompt",
		})

		// Verify state was posted to webview
		expect(mockPostMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "state",
				state: expect.objectContaining({
					customModePrompts: {
						...existingPrompts,
						code: "new code prompt",
					},
				}),
			}),
		)
	})

	test("customModePrompts defaults to empty object", async () => {
		// Mock globalState.get to return undefined for customModePrompts
		;(mockContext.globalState.get as any).mockImplementation((key: string) => {
			if (key === "customModePrompts") {
				return undefined
			}
			return null
		})

		const state = await provider.getState()
		expect(state.customModePrompts).toEqual({})
	})

	test("handles maxWorkspaceFiles message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		await messageHandler({ type: "updateSettings", updatedSettings: { maxWorkspaceFiles: 300 } })

		expect(updateGlobalStateSpy).toHaveBeenCalledWith("maxWorkspaceFiles", 300)
		expect(mockContext.globalState.update).toHaveBeenCalledWith("maxWorkspaceFiles", 300)
		expect(mockPostMessage).toHaveBeenCalled()
	})

	test("handles mode-specific custom instructions updates", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock existing prompts
		const existingPrompts = {
			code: {
				roleDefinition: "Code role",
				customInstructions: "Old instructions",
			},
		}
		mockContext.globalState.get = vi.fn((key: string) => {
			if (key === "customModePrompts") {
				return existingPrompts
			}
			return undefined
		})

		// Update custom instructions for code mode
		await messageHandler({
			type: "updatePrompt",
			promptMode: "code",
			customPrompt: {
				roleDefinition: "Code role",
				customInstructions: "New instructions",
			},
		})

		// Verify state was updated correctly
		expect(mockContext.globalState.update).toHaveBeenCalledWith("customModePrompts", {
			code: {
				roleDefinition: "Code role",
				customInstructions: "New instructions",
			},
		})
	})

	it("saves mode config when updating API configuration", async () => {
		// Setup mock context with mode and config name
		mockContext = {
			...mockContext,
			globalState: {
				...mockContext.globalState,
				get: vi.fn((key: string) => {
					if (key === "mode") {
						return "code"
					} else if (key === "currentApiConfigName") {
						return "test-config"
					}
					return undefined
				}),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
		} as unknown as vscode.ExtensionContext

		// Create new provider with updated mock context
		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)
		await provider.contextProxy.initialize()
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		;(provider as any).providerSettingsManager = {
			listConfig: vi
				.fn()
				.mockResolvedValue([
					{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
				]),
			saveConfig: vi.fn().mockResolvedValue("test-id"),
			setModeConfig: vi.fn(),
		} as any

		// Update API configuration
		await messageHandler({
			type: "upsertApiConfiguration",
			text: "test-config",
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
		})

		// Should save config as default for current mode
		expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("code", "test-id")
	})

	test("file content includes line numbers", async () => {
		const { extractTextFromFile } = await import("../../../integrations/misc/extract-text")
		const result = await extractTextFromFile("test.js")
		expect(result).toBe("1 | const x = 1;\n2 | const y = 2;\n3 | const z = 3;")
	})

	describe("deleteMessage", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles deletion with confirmation dialog", async () => {
			// Setup mock messages
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback" }, // User message 1
				{ ts: 2000, type: "say", say: "tool" }, // Tool message
				{ ts: 3000, type: "say", say: "text" }, // Message before delete
				{ ts: 4000, type: "say", say: "tool" }, // Message to delete
				{ ts: 5000, type: "say", say: "user_feedback" }, // Next user message
				{ ts: 6000, type: "say", say: "user_feedback" }, // Final message
			] as ClineMessage[]

			const mockApiHistory = [
				{ ts: 1000 },
				{ ts: 2000 },
				{ ts: 3000 },
				{ ts: 4000 },
				{ ts: 5000 },
				{ ts: 6000 },
			] as (Anthropic.MessageParam & { ts?: number })[]

			// Setup Task instance with auto-mock from the top of the file
			const mockCline = new Task(defaultTaskOptions) // Create a new mocked instance
			mockCline.clineMessages = mockMessages // Set test-specific messages
			mockCline.apiConversationHistory = mockApiHistory // Set API history
			await provider.addClineToStack(mockCline) // Add the mocked instance to the stack

			// Mock getTaskWithId
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			// Mock createTaskWithHistoryItem
			;(provider as any).createTaskWithHistoryItem = vi.fn()

			// Trigger message deletion
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({ type: "deleteMessage", value: 4000 })

			// Verify that the dialog message was sent to webview
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showDeleteMessageDialog",
				messageTs: 4000,
				hasCheckpoint: false,
			})

			// Simulate user confirming deletion through the dialog
			await messageHandler({ type: "deleteMessageConfirm", messageTs: 4000 })

			// Verify only messages before the deleted message were kept
			expect(mockCline.overwriteClineMessages).toHaveBeenCalledWith([
				mockMessages[0],
				mockMessages[1],
				mockMessages[2],
			])

			// Verify only API messages before the deleted message were kept
			expect(mockCline.overwriteApiConversationHistory).toHaveBeenCalledWith([
				mockApiHistory[0],
				mockApiHistory[1],
				mockApiHistory[2],
			])

			// createTaskWithHistoryItem is only called when restoring checkpoints or aborting tasks
			expect((provider as any).createTaskWithHistoryItem).not.toHaveBeenCalled()
		})

		test("handles case when no current task exists", async () => {
			// Clear the cline stack
			Object.assign(provider, { taskRegistry: new TaskRegistry() })

			// Trigger message deletion
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({ type: "deleteMessage", value: 2000 })

			// Verify no dialog was shown since there's no current cline
			expect(mockPostMessage).not.toHaveBeenCalledWith(
				expect.objectContaining({
					type: "showDeleteMessageDialog",
				}),
			)
		})
	})

	describe("editMessage", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles edit with confirmation dialog", async () => {
			// Setup mock messages
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback" }, // User message 1
				{ ts: 2000, type: "say", say: "tool" }, // Tool message
				{ ts: 3000, type: "say", say: "text" }, // Message before edit
				{ ts: 4000, type: "say", say: "tool" }, // Message to edit
				{ ts: 5000, type: "say", say: "user_feedback" }, // Next user message
				{ ts: 6000, type: "say", say: "user_feedback" }, // Final message
			] as ClineMessage[]

			const mockApiHistory = [
				{ ts: 1000 },
				{ ts: 2000 },
				{ ts: 3000 },
				{ ts: 4000 },
				{ ts: 5000 },
				{ ts: 6000 },
			] as (Anthropic.MessageParam & { ts?: number })[]

			// Setup Task instance with auto-mock from the top of the file
			const mockCline = new Task(defaultTaskOptions) // Create a new mocked instance
			mockCline.clineMessages = mockMessages // Set test-specific messages
			mockCline.apiConversationHistory = mockApiHistory // Set API history

			// Explicitly mock the overwrite methods since they're not being called in the tests
			mockCline.overwriteClineMessages = vi.fn()
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.handleWebviewAskResponse = vi.fn()

			await provider.addClineToStack(mockCline) // Add the mocked instance to the stack

			// Mock getTaskWithId
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			// Trigger message edit
			// Get the message handler function that was registered with the webview
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Call the message handler with a submitEditedMessage message
			await messageHandler({
				type: "submitEditedMessage",
				value: 4000,
				editedMessageContent: "Edited message content",
			})

			// Verify that the dialog message was sent to webview
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 4000,
				text: "Edited message content",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming edit through the dialog
			await messageHandler({
				type: "editMessageConfirm",
				messageTs: 4000,
				text: "Edited message content",
			})

			// Verify correct messages were kept - delete from the preceding user message to truly replace it
			expect(mockCline.overwriteClineMessages).toHaveBeenCalledWith([])

			// Verify correct API messages were kept
			expect(mockCline.overwriteApiConversationHistory).toHaveBeenCalledWith([])

			// The new flow calls webviewMessageHandler recursively with askResponse
			// We need to verify the recursive call happened by checking if the handler was called again
			expect((mockWebviewView.webview.onDidReceiveMessage as any).mock.calls.length).toBeGreaterThanOrEqual(1)
		})
	})

	describe("getSystemPrompt", () => {
		beforeEach(async () => {
			mockPostMessage.mockClear()
			await provider.resolveWebviewView(mockWebviewView)
			// Reset and setup mock
			mockAddCustomInstructions.mockClear()
			mockAddCustomInstructions.mockImplementation(
				(modeInstructions: string, globalInstructions: string, _cwd: string) => {
					return Promise.resolve(modeInstructions || globalInstructions || "")
				},
			)
		})

		const getMessageHandler = () => {
			const mockCalls = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls
			expect(mockCalls.length).toBeGreaterThan(0)
			return mockCalls[0][0]
		}

		test("handles mcpEnabled setting correctly", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const handler = getMessageHandler()
			expect(typeof handler).toBe("function")

			// Test with mcpEnabled: true
			vi.spyOn(provider, "getState").mockResolvedValueOnce({
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
				},
				mcpEnabled: true,
				mode: "code" as const,
				experiments: experimentDefault,
			} as any)

			await handler({ type: "getSystemPrompt", mode: "code" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "code",
				}),
			)

			// Reset for second test
			mockPostMessage.mockClear()

			// Test with mcpEnabled: false
			vi.spyOn(provider, "getState").mockResolvedValueOnce({
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
				},
				mcpEnabled: false,
				mode: "code" as const,
				experiments: experimentDefault,
			} as any)

			await handler({ type: "getSystemPrompt", mode: "code" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "code",
				}),
			)
		})

		test("handles errors gracefully", async () => {
			// Mock SYSTEM_PROMPT to throw an error
			const { SYSTEM_PROMPT } = await import("../../prompts/system")
			vi.mocked(SYSTEM_PROMPT).mockRejectedValueOnce(new Error("Test error"))

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({ type: "getSystemPrompt", mode: "code" })

			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.get_system_prompt")
		})

		test("uses code mode custom instructions", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock getState to return custom instructions for code mode
			vi.spyOn(provider, "getState").mockResolvedValue({
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
				},
				customModePrompts: {
					code: { customInstructions: "Code mode specific instructions" },
				},
				mode: "code" as const,
				experiments: experimentDefault,
			} as any)

			// Trigger getSystemPrompt
			const handler = getMessageHandler()
			await handler({ type: "getSystemPrompt", mode: "code" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "code",
				}),
			)
		})

		test("uses correct mode-specific instructions when mode is specified", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock getState to return architect mode instructions
			vi.spyOn(provider, "getState").mockResolvedValue({
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
				},
				customModePrompts: {
					architect: { customInstructions: "Architect mode instructions" },
				},
				mode: "architect",
				mcpEnabled: false,
				experiments: experimentDefault,
			} as any)

			// Trigger getSystemPrompt for architect mode
			const handler = getMessageHandler()
			await handler({ type: "getSystemPrompt", mode: "architect" })

			// Verify system prompt was generated and sent
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "systemPrompt",
					text: expect.any(String),
					mode: "architect",
				}),
			)
		})
	})

	describe("handleModeSwitch", () => {
		test.each([false, true])("only automatic activation skips an unreadable revision: %s", async (automatic) => {
			const profile = { apiProvider: providerIdentifiers.openai, openAiApiKey: "current-key" }
			await provider.contextProxy.withProviderSettingsMutation((commit) => commit(profile, "current"))
			await provider.providerSettingsManager.saveConfig("mapped", profile)
			const error = new ProviderRevisionReadError("unreadable")
			vi.spyOn(provider.contextProxy, "withProviderSettingsMutation").mockRejectedValue(error)
			const activation = provider.activateProviderProfile({ name: "mapped" }, { automatic })
			if (automatic) {
				await expect(activation).resolves.toBeUndefined()
				expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(error.message)
			} else await expect(activation).rejects.toBe(error)
		})

		test.each([false, true])("completes a mode switch with a stale peer snapshot: %s", async (stale) => {
			const original = { apiProvider: providerIdentifiers.openai, openAiApiKey: "original-key" }
			await provider.contextProxy.withProviderSettingsMutation((commit) => commit(original, "current"))
			const id = await provider.providerSettingsManager.saveConfig("mapped", {
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "mapped-key",
			})
			provider["initialModeConfigIds"] = Promise.resolve({ code: id })
			const peer = new ContextProxy(mockContext)
			await peer.initialize()
			if (stale) await peer.setValue("apiModelId", "peer-model")
			const activate = vi.spyOn(provider.providerSettingsManager, "activateProfile")
			const post = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.mocked(vscode.window.showWarningMessage).mockClear()

			await expect(provider.handleModeSwitch("code")).resolves.toBeUndefined()

			expect(provider.contextProxy.getGlobalState("mode")).toBe("code")
			expect(provider.contextProxy.getProviderSettings().openAiApiKey).toBe(stale ? "original-key" : "mapped-key")
			expect(activate).toHaveBeenCalledTimes(stale ? 0 : 1)
			expect(post).toHaveBeenCalled()
			if (stale) {
				expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
					new ProviderSettingsConflictError().message,
				)
				expect(peer.getProviderSettings().apiModelId).toBe("peer-model")
			} else expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
		})
		beforeEach(async () => {
			// Set up webview for each test
			await provider.resolveWebviewView(mockWebviewView)
		})

		it("loads saved API config when switching modes", async () => {
			const profile: ProviderSettingsEntry = {
				name: "saved-config",
				id: "saved-config-id",
				apiProvider: providerIdentifiers.anthropic,
			}

			provider["initialModeConfigIds"] = Promise.resolve({ architect: "saved-config-id" })
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue("saved-config-id"),
				listConfig: vi.fn().mockResolvedValue([profile]),
				activateProfile: vi.fn().mockResolvedValue(profile),
				setModeConfig: vi.fn(),
				getProfile: vi.fn().mockResolvedValue(profile),
			} as any

			// Switch to architect mode
			await provider.handleModeSwitch("architect")

			// Verify mode was updated
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")

			// Verify saved config was loaded
			expect(provider.providerSettingsManager.getModeConfigId).not.toHaveBeenCalled()
			expect(provider.providerSettingsManager.activateProfile).toHaveBeenCalledWith({ name: "saved-config" })
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("saved-config")

			// Verify state was posted to webview
			expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		})

		test("keeps the current config locally when switching to a mode without a config", async () => {
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "current-config", id: "current-id", apiProvider: providerIdentifiers.anthropic },
					]),
				setModeConfig: vi.fn(),
			} as any

			// Mock the ContextProxy's getValue method to return the current config name
			const contextProxy = (provider as any).contextProxy
			const getValueSpy = vi.spyOn(contextProxy, "getValue")
			getValueSpy.mockImplementation((key: any) => {
				if (key === "currentApiConfigName") return "current-config"
				return undefined
			})

			// Switch to architect mode
			await provider.handleModeSwitch("architect")

			// Verify mode was updated
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")

			await expect(provider["getModeConfigId"]("architect")).resolves.toBe("current-id")
			expect(provider.providerSettingsManager.setModeConfig).not.toHaveBeenCalled()

			// Verify state was posted to webview
			expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		})
	})

	describe("createTaskWithHistoryItem mode validation", () => {
		test("validates and falls back to default mode when restored mode no longer exists", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock custom modes that don't include the saved mode
			const mockCustomModesManager = {
				getCustomModes: vi.fn().mockResolvedValue([
					{
						slug: "existing-mode",
						name: "Existing Mode",
						roleDefinition: "Test role",
						groups: ["read"] as const,
					},
				]),
				dispose: vi.fn(),
			}
			;(provider as any).customModesManager = mockCustomModesManager

			// Mock getModeBySlug to return undefined for non-existent mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug)
				.mockReturnValueOnce(undefined) // First call returns undefined (mode doesn't exist)
				.mockReturnValue({
					slug: "code",
					name: "Code Mode",
					roleDefinition: "You are a code assistant",
					groups: ["read", "edit"],
				}) // Subsequent calls return default mode

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			}

			// Spy on log method to verify warning was logged
			const logSpy = vi.spyOn(provider, "log")

			// Create history item with non-existent mode
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				mode: "non-existent-mode", // This mode doesn't exist
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode validation occurred
			expect(mockCustomModesManager.getCustomModes).toHaveBeenCalled()
			expect(getModeBySlug).toHaveBeenCalledWith("non-existent-mode", expect.any(Array))

			// Verify fallback to default mode
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "code")
			expect(logSpy).toHaveBeenCalledWith(
				"Mode 'non-existent-mode' from history no longer exists. Falling back to default mode 'code'.",
			)

			// Verify history item was updated with default mode
			expect(historyItem.mode).toBe("code")
		})

		test("preserves mode when it exists in custom modes", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ "custom-mode": "config-id" })
			await provider.resolveWebviewView(mockWebviewView)

			// Mock custom modes that include the saved mode
			const mockCustomModesManager = {
				getCustomModes: vi.fn().mockResolvedValue([
					{
						slug: "custom-mode",
						name: "Custom Mode",
						roleDefinition: "Custom role",
						groups: ["read", "edit"] as const,
					},
				]),
				dispose: vi.fn(),
			}
			;(provider as any).customModesManager = mockCustomModesManager

			// Mock getModeBySlug to return the custom mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue({
				slug: "custom-mode",
				name: "Custom Mode",
				roleDefinition: "Custom role",
				groups: ["read", "edit"],
			})

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue("config-id"),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "test-config", id: "config-id", apiProvider: providerIdentifiers.anthropic },
					]),
				activateProfile: vi.fn().mockResolvedValue({
					name: "test-config",
					id: "config-id",
					apiProvider: providerIdentifiers.anthropic,
				}),
			}

			// Spy on log method to verify no warning was logged
			const logSpy = vi.spyOn(provider, "log")

			// Create history item with existing custom mode
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				mode: "custom-mode",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode validation occurred
			expect(mockCustomModesManager.getCustomModes).toHaveBeenCalled()
			expect(getModeBySlug).toHaveBeenCalledWith("custom-mode", expect.any(Array))

			// Verify mode was preserved
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "custom-mode")
			expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("no longer exists"))

			// Verify history item mode was not changed
			expect(historyItem.mode).toBe("custom-mode")
		})

		test("preserves mode when it exists in built-in modes", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock no custom modes
			const mockCustomModesManager = {
				getCustomModes: vi.fn().mockResolvedValue([]),
				dispose: vi.fn(),
			}
			;(provider as any).customModesManager = mockCustomModesManager

			// Mock getModeBySlug to return built-in architect mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue({
				slug: "architect",
				name: "Architect Mode",
				roleDefinition: "You are an architect",
				groups: ["read", "edit"],
			})

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			}

			// Create history item with built-in mode
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				mode: "architect",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify mode was preserved
			expect(mockContext.globalState.update).toHaveBeenCalledWith("mode", "architect")

			// Verify history item mode was not changed
			expect(historyItem.mode).toBe("architect")
		})

		test("handles history items without mode property", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue(undefined),
				listConfig: vi.fn().mockResolvedValue([]),
			}

			// Create history item without mode
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				// No mode property
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item
			await provider.createTaskWithHistoryItem(historyItem)

			// Verify no mode validation occurred (mode update not called)
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", expect.any(String))
		})

		test("continues with task restoration even if mode config loading fails", async () => {
			provider["initialModeConfigIds"] = Promise.resolve({ code: "config-id" })
			await provider.resolveWebviewView(mockWebviewView)

			// Mock custom modes
			const mockCustomModesManager = {
				getCustomModes: vi.fn().mockResolvedValue([]),
				dispose: vi.fn(),
			}
			;(provider as any).customModesManager = mockCustomModesManager

			// Mock getModeBySlug to return built-in mode
			const { getModeBySlug } = await import("../../../shared/modes")
			vi.mocked(getModeBySlug).mockReturnValue({
				slug: "code",
				name: "Code Mode",
				roleDefinition: "You are a code assistant",
				groups: ["read", "edit"],
			})

			// Mock provider settings manager to throw error
			;(provider as any).providerSettingsManager = {
				getModeConfigId: vi.fn().mockResolvedValue("config-id"),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "test-config", id: "config-id", apiProvider: providerIdentifiers.anthropic },
					]),
				activateProfile: vi.fn().mockRejectedValue(new Error("Failed to load config")),
			}

			// Spy on log method
			const logSpy = vi.spyOn(provider, "log")

			// Create history item
			const historyItem = {
				id: "test-id",
				ts: Date.now(),
				task: "Test task",
				mode: "code",
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}

			// Initialize with history item - should not throw
			await expect(provider.createTaskWithHistoryItem(historyItem)).resolves.not.toThrow()

			// Verify error was logged but task restoration continued
			expect(logSpy).toHaveBeenCalledWith(
				expect.stringContaining("Failed to restore API configuration for mode 'code'"),
			)
		})
	})

	describe("updateCustomMode", () => {
		test("updates both file and state when updating custom mode", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Mock CustomModesManager methods
			;(provider as any).customModesManager = {
				updateCustomMode: vi.fn().mockResolvedValue(undefined),
				getCustomModes: vi.fn().mockResolvedValue([
					{
						slug: "test-mode",
						name: "Test Mode",
						roleDefinition: "Updated role definition",
						groups: ["read"] as const,
					},
				]),
				dispose: vi.fn(),
			} as any

			// Test updating a custom mode
			await messageHandler({
				type: "updateCustomMode",
				modeConfig: {
					slug: "test-mode",
					name: "Test Mode",
					roleDefinition: "Updated role definition",
					groups: ["read"] as const,
				},
			})

			// Verify CustomModesManager.updateCustomMode was called
			expect(provider.customModesManager.updateCustomMode).toHaveBeenCalledWith(
				"test-mode",
				expect.objectContaining({
					slug: "test-mode",
					roleDefinition: "Updated role definition",
				}),
			)

			// Verify state was updated
			expect(mockContext.globalState.update).toHaveBeenCalledWith("customModes", [
				{ groups: ["read"], name: "Test Mode", roleDefinition: "Updated role definition", slug: "test-mode" },
			])

			// Verify state was posted to webview
			// Verify state was posted to webview with correct format
			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "state",
					state: expect.objectContaining({
						customModes: [
							expect.objectContaining({
								slug: "test-mode",
								roleDefinition: "Updated role definition",
							}),
						],
					}),
				}),
			)
		})
	})

	describe("upsertApiConfiguration", () => {
		test("handles error in upsertApiConfiguration gracefully", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn().mockRejectedValue(new Error("Failed to update mode config")),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
					]),
			} as any

			// Mock getState to provide necessary data
			vi.spyOn(provider, "getState").mockResolvedValue({
				mode: "code",
				currentApiConfigName: "test-config",
			} as any)

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "test-key" },
			})

			// Verify error was logged and user was notified
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Error create new api configuration"),
			)
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_api_config")
		})

		test("handles successful upsertApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn(),
				saveConfig: vi.fn().mockResolvedValue(undefined),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
					]),
			} as any

			const testApiConfig = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
			}

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: testApiConfig,
			})

			// Verify config was saved
			expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith("test-config", testApiConfig)

			// Verify state updates
			expect(mockContext.globalState.update).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
			])
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("test-config")

			// Verify state was posted to webview
			expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		})

		test("handles buildApiHandler error in updateApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Mock buildApiHandler to throw an error
			const { buildApiHandler } = await import("../../../api")

			;(buildApiHandler as any).mockImplementationOnce(() => {
				throw new Error("API handler error")
			})
			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn(),
				saveConfig: vi.fn().mockResolvedValue(undefined),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
					]),
			} as any

			// Setup Task instance with auto-mock from the top of the file
			const mockCline = new Task(defaultTaskOptions) // Create a new mocked instance
			await provider.addClineToStack(mockCline)

			const testApiConfig = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
			}

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: testApiConfig,
			})

			// Verify error handling
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
				expect.stringContaining("Error create new api configuration"),
			)
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_api_config")

			// Verify state was still updated
			expect(mockContext.globalState.update).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
			])
			expect(provider.contextProxy.getGlobalState("currentApiConfigName")).toBe("test-config")
		})

		test("handles successful saveApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			;(provider as any).providerSettingsManager = {
				setModeConfig: vi.fn(),
				saveConfig: vi.fn().mockResolvedValue(undefined),
				listConfig: vi
					.fn()
					.mockResolvedValue([
						{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
					]),
			} as any

			const testApiConfig = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "test-key",
			}

			// Trigger upsertApiConfiguration
			await messageHandler({
				type: "saveApiConfiguration",
				text: "test-config",
				apiConfiguration: testApiConfig,
			})

			// Verify config was saved
			expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith("test-config", testApiConfig)

			// Verify state updates
			expect(mockContext.globalState.update).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
			])
			expect(updateGlobalStateSpy).toHaveBeenCalledWith("listApiConfigMeta", [
				{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
			])
		})
	})
})

describe("webviewMessageHandler no-floating-promises coverage", () => {
	const createProvider = (overrides: Record<string, unknown> = {}) =>
		Object.assign(
			{
				context: {
					secrets: {
						get: vi.fn().mockResolvedValue(undefined),
					},
				},
				contextProxy: {
					getValue: vi.fn(),
					setValue: vi.fn().mockResolvedValue(undefined),
				},
				postMessageToWebview: vi.fn().mockResolvedValue(true),
				postStateToWebview: vi.fn().mockResolvedValue(undefined),
				getCurrentTask: vi.fn(),
				getCurrentWorkspaceCodeIndexScope: vi.fn(),
				getMcpHub: vi.fn().mockReturnValue({
					getMcpSettingsFilePath: vi.fn().mockResolvedValue("/test/mcp.json"),
				}),
				providerSettingsManager: {
					listConfig: vi.fn().mockResolvedValue([]),
				},
				customModesManager: {
					getCustomModesFilePath: vi.fn().mockResolvedValue("/test/custom-modes.yaml"),
					exportModeWithRules: vi.fn(),
					importModeWithRules: vi.fn(),
					getCustomModes: vi.fn().mockResolvedValue([]),
					checkRulesDirectoryHasContent: vi.fn().mockResolvedValue(true),
				},
				exportTaskWithId: vi.fn().mockResolvedValue(undefined),
				showTaskWithId: vi.fn().mockResolvedValue(undefined),
				condenseTaskContext: vi.fn().mockResolvedValue(undefined),
				deleteTaskWithId: vi.fn().mockResolvedValue(undefined),
				log: vi.fn(),
				cwd: "/test/workspace",
			},
			overrides,
		) as unknown as ClineProvider

	const createIndexManager = (overrides: Record<string, unknown> = {}) =>
		Object.assign(
			{
				setWorkspaceEnabled: vi.fn().mockResolvedValue(undefined),
				setAutoEnableDefault: vi.fn().mockResolvedValue(undefined),
				isFeatureEnabled: true,
				isFeatureConfigured: true,
				isWorkspaceEnabled: true,
				initialize: vi.fn().mockResolvedValue(undefined),
				state: "Standby",
				isInitialized: true,
				startIndexing: vi.fn().mockResolvedValue(undefined),
				stopIndexing: vi.fn(),
				clearIndexData: vi.fn().mockResolvedValue(undefined),
				getCurrentStatus: vi.fn().mockReturnValue({ systemStatus: "Standby" }),
			},
			overrides,
		)

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("logs a detached indexing rejection without rejecting the handler", async () => {
		let rejectIndexing!: (error: Error) => void
		const indexingPromise = new Promise<void>((_, reject) => {
			rejectIndexing = reject
		})
		const manager = createIndexManager({
			startIndexing: vi.fn().mockReturnValue(indexingPromise),
		})
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: vi.fn().mockReturnValue({ codeIndexManager: manager }),
		})

		await expect(webviewMessageHandler(provider, { type: "startIndexing" })).resolves.toBeUndefined()
		expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
		expect(manager.startIndexing).toHaveBeenCalledOnce()

		rejectIndexing(new Error("boom"))
		await Promise.resolve()
		await Promise.resolve()

		expect(provider.log).toHaveBeenCalledWith("Indexing error: Error: boom")
	})

	it("covers the changed task-operation happy paths", async () => {
		const task = {
			taskId: "task-1",
			handleTerminalOperation: vi.fn().mockResolvedValue(undefined),
		}
		const provider = createProvider({ getCurrentTask: vi.fn().mockReturnValue(task) })

		await webviewMessageHandler(provider, { type: "terminalOperation", terminalOperation: "continue" })
		await webviewMessageHandler(provider, { type: "exportCurrentTask" })
		await webviewMessageHandler(provider, { type: "showTaskWithId", text: "task-2" })
		await webviewMessageHandler(provider, { type: "condenseTaskContextRequest", text: "task-2" })
		await webviewMessageHandler(provider, { type: "deleteTaskWithId", text: "task-2" })
		await webviewMessageHandler(provider, { type: "exportTaskWithId", text: "task-2" })

		expect(task.handleTerminalOperation).toHaveBeenCalledWith("continue")
		expect(provider.exportTaskWithId).toHaveBeenCalledTimes(2)
		expect(provider.showTaskWithId).toHaveBeenCalledWith("task-2")
		expect(provider.condenseTaskContext).toHaveBeenCalledWith("task-2")
		expect(provider.deleteTaskWithId).toHaveBeenCalledWith("task-2")
	})

	it("covers changed file, image, mention, settings, and TTS dispatch paths", async () => {
		const { openFile } = await import("../../../integrations/misc/open-file")
		const { openImage, saveImage } = await import("../../../integrations/misc/image-handler")
		const { openMention } = await import("../../mentions")
		const { playTts } = await import("../../../utils/tts")
		const provider = createProvider()

		await webviewMessageHandler(provider, { type: "openImage", text: "/test/image.png" })
		await webviewMessageHandler(provider, { type: "saveImage", dataUri: "invalid" })
		await webviewMessageHandler(provider, { type: "openFile", text: "/test/file.ts" })
		await webviewMessageHandler(provider, { type: "openMention", text: "file.ts" })
		await webviewMessageHandler(provider, { type: "openCustomModesSettings" })
		await webviewMessageHandler(provider, { type: "openMcpSettings" })
		await webviewMessageHandler(provider, { type: "playTts", text: "hello" })

		expect(openImage).toHaveBeenCalledWith("/test/image.png", { values: undefined })
		expect(saveImage).toHaveBeenCalledOnce()
		expect(openFile).toHaveBeenCalledTimes(3)
		expect(openMention).toHaveBeenCalledWith("/test/workspace", "file.ts")
		expect(playTts).toHaveBeenCalledOnce()
	})

	it("covers changed configuration and rules response paths", async () => {
		const provider = createProvider()

		await webviewMessageHandler(provider, { type: "getListApiConfiguration" })
		await webviewMessageHandler(provider, { type: "checkRulesDirectory", slug: "mode-1" })

		expect(provider.postMessageToWebview).toHaveBeenCalledWith({ type: "listApiConfig", listApiConfig: [] })
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "checkRulesDirectoryResult",
			slug: "mode-1",
			hasContent: true,
		})
	})

	it("covers all changed export-mode response paths", async () => {
		const provider = createProvider()
		const exportModeWithRules = provider.customModesManager.exportModeWithRules as ReturnType<typeof vi.fn>
		const showSaveDialog = vi.mocked(vscode.window.showSaveDialog)

		exportModeWithRules.mockResolvedValueOnce({ success: true, yaml: "mode: one" })
		showSaveDialog.mockResolvedValueOnce({ fsPath: "/test/mode.yaml" } as vscode.Uri)
		await webviewMessageHandler(provider, { type: "exportMode", slug: "mode-1" })

		exportModeWithRules.mockResolvedValueOnce({ success: true, yaml: "mode: one" })
		showSaveDialog.mockResolvedValueOnce(undefined)
		await webviewMessageHandler(provider, { type: "exportMode", slug: "mode-1" })

		exportModeWithRules.mockResolvedValueOnce({ success: false, error: "invalid mode" })
		await webviewMessageHandler(provider, { type: "exportMode", slug: "mode-1" })

		exportModeWithRules.mockRejectedValueOnce(new Error("export failed"))
		await webviewMessageHandler(provider, { type: "exportMode", slug: "mode-1" })

		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "exportModeResult", success: true }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "exportModeResult", error: "Export cancelled" }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "exportModeResult", error: "invalid mode" }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "exportModeResult", error: "export failed" }),
		)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("invalid mode")
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("export failed")
	})

	it("covers all changed import-mode response paths", async () => {
		const provider = createProvider()
		const importModeWithRules = provider.customModesManager.importModeWithRules as ReturnType<typeof vi.fn>
		const showOpenDialog = vi.mocked(vscode.window.showOpenDialog)
		const selectedFile = [{ fsPath: "/test/mode.yaml" } as vscode.Uri]

		showOpenDialog.mockResolvedValueOnce(selectedFile)
		importModeWithRules.mockResolvedValueOnce({ success: true, slug: "mode-1" })
		await webviewMessageHandler(provider, { type: "importMode", source: "project" })

		showOpenDialog.mockResolvedValueOnce(selectedFile)
		importModeWithRules.mockResolvedValueOnce({ success: false, error: "invalid mode" })
		await webviewMessageHandler(provider, { type: "importMode", source: "project" })

		showOpenDialog.mockResolvedValueOnce(undefined)
		await webviewMessageHandler(provider, { type: "importMode", source: "project" })

		showOpenDialog.mockRejectedValueOnce(new Error("dialog failed"))
		await webviewMessageHandler(provider, { type: "importMode", source: "project" })

		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "importModeResult", success: true }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "importModeResult", error: "invalid mode" }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "importModeResult", error: "cancelled" }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "importModeResult", error: "dialog failed" }),
		)
	})

	it("covers changed cloud sign-out and rate-limit error responses", async () => {
		const { CloudService } = await import("@roo-code/cloud")
		const { openAiCodexOAuthManager } = await import("../../../integrations/openai-codex/oauth")
		const provider = createProvider()

		vi.mocked(CloudService.hasInstance).mockReturnValueOnce(false)
		await webviewMessageHandler(provider, { type: "rooCloudSignOut" })
		await webviewMessageHandler(provider, { type: "rooCloudSignOut" })

		vi.mocked(openAiCodexOAuthManager.getAccessToken).mockRejectedValueOnce(new Error("token failed"))
		await webviewMessageHandler(provider, { type: "requestOpenAiCodexRateLimits" })

		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "openAiCodexRateLimits",
			error: "token failed",
		})
	})

	it("covers changed indexing status, secret, and missing-manager responses", async () => {
		const manager = createIndexManager()
		const getScope = vi.fn().mockReturnValueOnce(undefined).mockReturnValue({ codeIndexManager: manager })
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: getScope,
		})

		await webviewMessageHandler(provider, { type: "requestIndexingStatus" })
		expect(manager.getCurrentStatus).not.toHaveBeenCalled()
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "indexingStatusUpdate",
			values: expect.objectContaining({ systemStatus: "Error", message: expect.any(String) }),
		})
		await webviewMessageHandler(provider, { type: "requestIndexingStatus" })
		expect(getScope).toHaveBeenCalledTimes(2)
		expect(manager.getCurrentStatus).toHaveBeenCalledOnce()
		expect(provider.postMessageToWebview).toHaveBeenLastCalledWith({
			type: "indexingStatusUpdate",
			values: manager.getCurrentStatus.mock.results[0].value,
		})
		await webviewMessageHandler(provider, { type: "requestCodeIndexSecretStatus" })
		getScope.mockReturnValueOnce(undefined)
		await webviewMessageHandler(provider, { type: "startIndexing" })
		expect(getScope).toHaveBeenCalledTimes(3)
		expect(manager.setWorkspaceEnabled).not.toHaveBeenCalled()

		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "codeIndexSecretStatus" }),
		)
		expect(provider.log).toHaveBeenCalledWith("Cannot start indexing: No workspace folder open")
	})

	it("catches both start-indexing calls during error recovery", async () => {
		const manager = createIndexManager({
			isInitialized: false,
			startIndexing: vi
				.fn()
				.mockRejectedValueOnce(new Error("first failure"))
				.mockRejectedValueOnce(new Error("second failure")),
		})
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: vi.fn().mockReturnValue({ codeIndexManager: manager }),
		})

		await webviewMessageHandler(provider, { type: "startIndexing" })
		await Promise.resolve()

		expect(manager.startIndexing).toHaveBeenCalledTimes(2)
		expect(provider.log).toHaveBeenCalledWith("Indexing error: Error: first failure")
		expect(provider.log).toHaveBeenCalledWith("Indexing error: Error: second failure")
	})

	it("covers changed stop, toggle, and detached toggle rejection paths", async () => {
		const manager = createIndexManager({
			startIndexing: vi.fn().mockRejectedValue(new Error("toggle failure")),
		})
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: vi.fn().mockReturnValue({
				codeIndexManager: manager,
				workspaceIndexingEnablementManager: new WorkspaceIndexingEnablementManager(manager),
			}),
		})

		await webviewMessageHandler(provider, { type: "stopIndexing" })
		expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
		expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "indexingStatusUpdate",
			values: manager.getCurrentStatus(),
		})
		await webviewMessageHandler(provider, { type: "toggleWorkspaceIndexing", bool: true })
		await Promise.resolve()

		expect(manager.stopIndexing).toHaveBeenCalledOnce()
		expect(provider.log).toHaveBeenCalledWith("Indexing error: Error: toggle failure")
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "indexingStatusUpdate" }),
		)
	})

	it("does not toggle indexing or publish status without a workspace scope", async () => {
		const provider = createProvider()
		await webviewMessageHandler(provider, { type: "toggleWorkspaceIndexing", bool: true })
		expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
		expect(provider.log).toHaveBeenCalledExactlyOnceWith(
			"Cannot toggle workspace indexing: No workspace folder open",
		)
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it.each([
		{ bool: true, expected: true },
		{ bool: false, expected: false },
		{ bool: undefined, expected: false },
	])("delegates workspace enablement with bool=$bool as $expected", async ({ bool, expected }) => {
		const setEnabled = vi.fn().mockResolvedValue(undefined)
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: vi.fn().mockReturnValue({
				workspaceIndexingEnablementManager: { setEnabled },
			}),
		})
		const message: WebviewMessage = { type: "toggleWorkspaceIndexing" }
		if (bool !== undefined) {
			message.bool = bool
		}
		await webviewMessageHandler(provider, message)
		expect(setEnabled).toHaveBeenCalledExactlyOnceWith(expected, provider)
		// Status publication belongs to the enablement manager, not the handler.
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
		expect(provider.log).not.toHaveBeenCalled()
	})

	it("does not stop indexing or publish status without a workspace scope", async () => {
		const provider = createProvider()
		await webviewMessageHandler(provider, { type: "stopIndexing" })
		expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
		expect(provider.log).toHaveBeenCalledWith("Cannot stop indexing: No workspace folder open")
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it.each([true, false])("resolves the scope after saving index settings (workspace=%s)", async (hasWorkspace) => {
		const handleSettingsChange = vi.fn().mockResolvedValue(undefined)
		const manager = createIndexManager({ handleSettingsChange, isFeatureEnabled: false })
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: vi
				.fn()
				.mockReturnValue(hasWorkspace ? { codeIndexManager: manager } : undefined),
		})

		await webviewMessageHandler(provider, {
			type: "saveCodeIndexSettingsAtomic",
			codeIndexSettings: {
				codebaseIndexEnabled: false,
				codebaseIndexQdrantUrl: "http://localhost:6333",
				codebaseIndexEmbedderProvider: providerIdentifiers.openai,
				codebaseIndexEmbedderModelId: "text-embedding-3-small",
			},
		})

		expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "codeIndexSettingsSaved", success: true }),
		)
		if (hasWorkspace) {
			expect(handleSettingsChange).toHaveBeenCalledOnce()
		} else {
			expect(handleSettingsChange).not.toHaveBeenCalled()
			expect(provider.log).toHaveBeenCalledWith("Cannot save code index settings: No workspace folder open")
		}
	})

	it("does not update auto-enable defaults without a workspace scope", async () => {
		const provider = createProvider()
		await webviewMessageHandler(provider, { type: "setAutoEnableDefault", bool: true })
		expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
		expect(provider.log).toHaveBeenCalledWith("Cannot set auto-enable default: No workspace folder open")
		expect(provider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("catches auto-enabled indexing failures and posts the resulting status", async () => {
		const { CodeIndexManagerRegistry } = await import("../../../services/code-index/code-index-manager-registry")
		let workspaceEnabled = false
		const manager = createIndexManager({
			setAutoEnableDefault: vi.fn().mockImplementation(async () => {
				workspaceEnabled = true
			}),
			startIndexing: vi.fn().mockRejectedValue(new Error("auto-enable failure")),
		})
		Object.defineProperty(manager, "isWorkspaceEnabled", { get: () => workspaceEnabled })
		const getAllInstances = vi
			.spyOn(CodeIndexManagerRegistry, "getAllInstances")
			.mockReturnValue([manager] as unknown as ReturnType<typeof CodeIndexManagerRegistry.getAllInstances>)
		const provider = createProvider({
			getCurrentWorkspaceCodeIndexScope: vi.fn().mockReturnValue({ codeIndexManager: manager }),
		})

		try {
			await webviewMessageHandler(provider, { type: "setAutoEnableDefault", bool: true })
			await Promise.resolve()

			expect(provider.getCurrentWorkspaceCodeIndexScope).toHaveBeenCalledOnce()
			expect(manager.startIndexing).toHaveBeenCalledOnce()
			expect(provider.log).toHaveBeenCalledWith("Indexing error: Error: auto-enable failure")
			expect(provider.postMessageToWebview).toHaveBeenCalledWith(
				expect.objectContaining({ type: "indexingStatusUpdate" }),
			)
		} finally {
			getAllInstances.mockRestore()
		}
	})

	it("covers changed clear-index response paths", async () => {
		const manager = createIndexManager()
		const getScope = vi.fn().mockReturnValueOnce(undefined).mockReturnValue({ codeIndexManager: manager })
		const provider = createProvider({ getCurrentWorkspaceCodeIndexScope: getScope })

		await webviewMessageHandler(provider, { type: "clearIndexData" })
		expect(manager.clearIndexData).not.toHaveBeenCalled()
		expect(provider.log).toHaveBeenCalledWith("Cannot clear index data: No workspace folder open")
		expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
			type: "indexCleared",
			values: { success: false, error: expect.any(String) },
		})
		await webviewMessageHandler(provider, { type: "clearIndexData" })
		manager.clearIndexData.mockRejectedValueOnce(new Error("clear failed"))
		await webviewMessageHandler(provider, { type: "clearIndexData" })

		expect(getScope).toHaveBeenCalledTimes(3)
		expect(manager.clearIndexData).toHaveBeenCalledTimes(2)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "indexCleared",
			values: { success: true },
		})
		expect(provider.postMessageToWebview).toHaveBeenCalledWith({
			type: "indexCleared",
			values: { success: false, error: "clear failed" },
		})
	})

	it("covers changed marketplace error and removal responses", async () => {
		const provider = createProvider()
		const item = {
			id: "item-1",
			name: "Item 1",
			description: "Test marketplace item",
			type: "mode",
			content: "slug: item-1",
		} satisfies NonNullable<WebviewMessage["mpItem"]>
		const options = { target: "project" } satisfies NonNullable<WebviewMessage["mpInstallOptions"]>
		const marketplaceManager = {
			installMarketplaceItem: vi.fn().mockRejectedValue(new Error("install failed")),
			removeInstalledMarketplaceItem: vi
				.fn()
				.mockResolvedValueOnce(undefined)
				.mockImplementationOnce(async () => {
					vscode.window.showErrorMessage("remove failed")
					throw new Error("remove failed")
				}),
		}
		const managerArgument = marketplaceManager as unknown as NonNullable<
			Parameters<typeof webviewMessageHandler>[2]
		>

		await webviewMessageHandler(
			provider,
			{ type: "installMarketplaceItem", mpItem: item, mpInstallOptions: options },
			managerArgument,
		)
		await webviewMessageHandler(
			provider,
			{ type: "removeInstalledMarketplaceItem", mpItem: item, mpInstallOptions: options },
			managerArgument,
		)
		vi.mocked(vscode.window.showErrorMessage).mockClear()
		await webviewMessageHandler(
			provider,
			{ type: "removeInstalledMarketplaceItem", mpItem: item, mpInstallOptions: options },
			managerArgument,
		)
		expect(vscode.window.showErrorMessage).toHaveBeenCalledTimes(1)
		await webviewMessageHandler(provider, {
			type: "removeInstalledMarketplaceItem",
			mpItem: item,
			mpInstallOptions: options,
		})

		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "marketplaceInstallResult", success: false }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "marketplaceRemoveResult", success: true }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "marketplaceRemoveResult", error: "remove failed" }),
		)
		expect(provider.postMessageToWebview).toHaveBeenCalledWith(
			expect.objectContaining({ type: "marketplaceRemoveResult", error: "Marketplace manager is not available" }),
		)
	})
})

describe("Project MCP Settings", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: any
	let mockPostMessage: any

	beforeEach(async () => {
		vi.clearAllMocks()
		const pathUtils = await import("../../../utils/path")
		vi.mocked(pathUtils.getWorkspacePath).mockReturnValue("")

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: { fsPath: "/test/path" } as vscode.Uri,
			globalState: {
				get: vi.fn(),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn(),
				store: vi.fn(),
				delete: vi.fn(),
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
			onDidDispose: vi.fn(),
			onDidChangeVisibility: vi.fn(),
		}
		;(vscode.window as any).activeTextEditor = undefined
		;(vscode.workspace.getWorkspaceFolder as any).mockReset()
		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)
	})

	test("handles openProjectMcpSettings message", async () => {
		// Mock workspace folders first
		;(vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: "/test/workspace" } }]
		const pathUtils = await import("../../../utils/path")
		vi.mocked(pathUtils.getWorkspacePath).mockReturnValue("/test/workspace")

		// Mock fs functions
		const fs = await import("fs/promises")
		const mockedFs = vi.mocked(fs)
		mockedFs.mkdir.mockClear()
		mockedFs.mkdir.mockResolvedValue(undefined)
		mockedFs.writeFile.mockClear()
		mockedFs.writeFile.mockResolvedValue(undefined)

		// Mock fileExistsAtPath to return false (file doesn't exist)
		const fsUtils = await import("../../../utils/fs")
		vi.spyOn(fsUtils, "fileExistsAtPath").mockResolvedValue(false)

		// Mock openFile
		const openFileModule = await import("../../../integrations/misc/open-file")
		const openFileSpy = vi.spyOn(openFileModule, "openFile").mockClear().mockResolvedValue(undefined)

		// Set up the webview
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Ensure the message handler is properly set up
		expect(messageHandler).toBeDefined()
		expect(typeof messageHandler).toBe("function")

		// Trigger openProjectMcpSettings through the message handler
		await messageHandler({
			type: "openProjectMcpSettings",
		})

		const expectedRooDir = path.join("/test/workspace", ".roo")
		const expectedMcpPath = path.join(expectedRooDir, "mcp.json")

		// safeWriteJson owns directory creation after it checks the resolved target.
		expect(mockedFs.mkdir).not.toHaveBeenCalled()
		expect(pathUtils.getWorkspacePath).toHaveBeenCalled()

		// Verify file was created with default content
		expect(safeWriteJson).toHaveBeenCalledWith(
			expectedMcpPath,
			{ mcpServers: {} },
			{ prettyPrint: true, allowedRoot: "/test/workspace", merge: expect.any(Function) },
		)

		// Check that openFile was called
		expect(openFileSpy).toHaveBeenCalledWith(expectedMcpPath)
	})

	test("handles openProjectMcpSettings when workspace is not open", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock no workspace folders
		;(vscode.workspace as any).workspaceFolders = []

		// Trigger openProjectMcpSettings
		await messageHandler({ type: "openProjectMcpSettings" })

		// Verify error message was shown
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.no_workspace")
	})

	test.each(["Failed to create directory", "MCP settings path is outside the workspace"])(
		"handles openProjectMcpSettings error: %s",
		async (error) => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Mock workspace folders
			;(vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: "/test/workspace" } }]
			const pathUtils = await import("../../../utils/path")
			vi.mocked(pathUtils.getWorkspacePath).mockReturnValue("/test/workspace")

			vi.mocked(safeWriteJson).mockRejectedValueOnce(new Error(error))

			// Trigger openProjectMcpSettings
			await messageHandler({
				type: "openProjectMcpSettings",
			})

			// Verify the translated error key is surfaced in test mode
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_json")
		},
	)
})

describe("getTelemetryProperties", () => {
	let defaultTaskOptions: TaskOptions
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockCline: any

	beforeEach(() => {
		// Reset mocks
		vi.clearAllMocks()

		// Initialize TelemetryService if not already initialized
		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		// Setup basic mocks
		mockContext = {
			globalState: {
				get: vi.fn().mockImplementation((key: string) => {
					if (key === "mode") return "code"
					if (key === "apiProvider") return "anthropic"
					return undefined
				}),
				update: vi.fn(),
				keys: vi.fn().mockReturnValue([]),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn() },
			extensionUri: { fsPath: "/test/path" } as vscode.Uri,
			globalStorageUri: { fsPath: "/test/path" },
			extension: { packageJSON: { version: "1.0.0" } },
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)

		defaultTaskOptions = {
			provider,
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
			},
		}

		// Setup Task instance with mocked getModel method
		mockCline = new Task(defaultTaskOptions)
		mockCline.api = {
			getModel: vi.fn().mockReturnValue({
				id: "claude-sonnet-4-20250514",
				info: { contextWindow: 200000 },
			}),
		}
	})

	test("includes basic properties in telemetry", async () => {
		const properties = await provider.getTelemetryProperties()

		expect(properties).toHaveProperty("vscodeVersion")
		expect(properties).toHaveProperty("platform")
		expect(properties).toHaveProperty("appVersion", "1.0.0")
	})

	test("includes model ID from current Cline instance if available", async () => {
		// Add mock Cline to stack
		await provider.addClineToStack(mockCline)

		const properties = await provider.getTelemetryProperties()

		expect(properties).toHaveProperty("modelId", "claude-sonnet-4-20250514")
	})

	describe("cloud authentication telemetry", () => {
		beforeEach(() => {
			// Reset all mocks before each test
			vi.clearAllMocks()
		})

		test("includes cloud authentication property when user is authenticated", async () => {
			// Import the CloudService mock and update it
			const { CloudService } = await import("@roo-code/cloud")
			const mockCloudService = {
				isAuthenticated: vi.fn().mockReturnValue(true),
			}

			// Update the existing mock
			Object.defineProperty(CloudService, "instance", {
				get: vi.fn().mockReturnValue(mockCloudService),
				configurable: true,
			})

			const properties = await provider.getTelemetryProperties()

			expect(properties).toHaveProperty("cloudIsAuthenticated", true)
		})

		test("includes cloud authentication property when user is not authenticated", async () => {
			// Import the CloudService mock and update it
			const { CloudService } = await import("@roo-code/cloud")
			const mockCloudService = {
				isAuthenticated: vi.fn().mockReturnValue(false),
			}

			// Update the existing mock
			Object.defineProperty(CloudService, "instance", {
				get: vi.fn().mockReturnValue(mockCloudService),
				configurable: true,
			})

			const properties = await provider.getTelemetryProperties()

			expect(properties).toHaveProperty("cloudIsAuthenticated", false)
		})

		test("handles CloudService errors gracefully", async () => {
			// Import the CloudService mock and update it to throw an error
			const { CloudService } = await import("@roo-code/cloud")
			Object.defineProperty(CloudService, "instance", {
				get: vi.fn().mockImplementation(() => {
					throw new Error("CloudService not available")
				}),
				configurable: true,
			})

			const properties = await provider.getTelemetryProperties()

			// Should still include basic telemetry properties
			expect(properties).toHaveProperty("vscodeVersion")
			expect(properties).toHaveProperty("platform")
			expect(properties).toHaveProperty("appVersion", "1.0.0")

			// Cloud property should be undefined when CloudService is not available
			expect(properties).toHaveProperty("cloudIsAuthenticated", undefined)
		})

		test("handles CloudService method errors gracefully", async () => {
			// Import the CloudService mock and update it
			const { CloudService } = await import("@roo-code/cloud")
			const mockCloudService = {
				isAuthenticated: vi.fn().mockImplementation(() => {
					throw new Error("Authentication check error")
				}),
			}

			// Update the existing mock
			Object.defineProperty(CloudService, "instance", {
				get: vi.fn().mockReturnValue(mockCloudService),
				configurable: true,
			})

			const properties = await provider.getTelemetryProperties()

			// Should still include basic telemetry properties
			expect(properties).toHaveProperty("vscodeVersion")
			expect(properties).toHaveProperty("platform")
			expect(properties).toHaveProperty("appVersion", "1.0.0")

			// Property that errored should be undefined
			expect(properties).toHaveProperty("cloudIsAuthenticated", undefined)
		})
	})
})

describe("ClineProvider - Router Models", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: any
	let mockPostMessage: any
	// One distinct handler double per provider, so assertions can prove that each getModels
	// call receives the handler built for its own provider rather than just any handler.
	let handlersByProvider: Map<string | undefined, object>

	const handlerForProvider = (providerName: string) => {
		const handler = handlersByProvider.get(providerName)
		if (!handler) {
			throw new Error(`buildApiHandler was never called for provider "${providerName}"`)
		}
		return handler
	}

	beforeEach(async () => {
		vi.clearAllMocks()

		// An earlier test leaves a one-shot throwing implementation on buildApiHandler that
		// vi.clearAllMocks() does not remove. Reset it so the router-model fetches receive a
		// real handler double instead of throwing on the first provider. The double assertion
		// is required because the mock only needs the getModel member the tests exercise.
		const { buildApiHandler } = await import("../../../api")
		handlersByProvider = new Map()
		vi.mocked(buildApiHandler).mockReset()
		vi.mocked(buildApiHandler).mockImplementation((configuration) => {
			const providerName = configuration.apiProvider
			let handler = handlersByProvider.get(providerName)
			if (!handler) {
				handler = {
					providerName,
					getModel: vi.fn().mockReturnValue({ id: "claude-3-sonnet" }),
				}
				handlersByProvider.set(providerName, handler)
			}
			return handler as unknown as ReturnType<typeof buildApiHandler>
		})

		const globalState: Record<string, string | undefined> = {}
		const secrets: Record<string, string | undefined> = {}

		mockContext = {
			extensionPath: "/test/path",
			extensionUri: { fsPath: "/test/path" } as vscode.Uri,
			globalState: {
				get: vi.fn().mockImplementation((key: string) => {
					return globalState[key]
				}),
				update: vi.fn().mockImplementation((key: string, value: string | undefined) => {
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
		}

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)
	})

	test("handles requestRouterModels with successful responses", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock getState to return API configuration
		vi.spyOn(provider, "getState").mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				litellmApiKey: "litellm-key",
				litellmBaseUrl: "http://localhost:4000",
			},
		} as any)

		const mockModels = {
			"model-1": {
				maxTokens: 4096,
				contextWindow: 8192,
				description: "Test model 1",
				supportsPromptCache: false,
			},
			"model-2": {
				maxTokens: 8192,
				contextWindow: 16384,
				description: "Test model 2",
				supportsPromptCache: false,
			},
		}

		const { getModels } = await import("../../../api/providers/fetchers/modelCache")
		vi.mocked(getModels).mockResolvedValue(mockModels)

		await messageHandler({ type: "requestRouterModels" })

		// Verify getModels was called for each provider with correct options and that provider's handler.
		expect(getModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.openrouter },
			handlerForProvider(providerIdentifiers.openrouter),
		)
		expect(getModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.requesty, apiKey: "requesty-key" },
			handlerForProvider(providerIdentifiers.requesty),
		)
		expect(getModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.unbound },
			handlerForProvider(providerIdentifiers.unbound),
		)
		expect(getModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.vercelAiGateway },
			handlerForProvider(providerIdentifiers.vercelAiGateway),
		)
		expect(getModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.litellm,
				apiKey: "litellm-key",
				baseUrl: "http://localhost:4000",
			},
			handlerForProvider(providerIdentifiers.litellm),
		)
		// Opencode Go's /models endpoint is public, so it is fetched like the other no-auth routers.
		expect(getModels).toHaveBeenCalledWith(
			expect.objectContaining({ provider: providerIdentifiers.opencodeGo }),
			handlerForProvider(providerIdentifiers.opencodeGo),
		)
		// Kenari's /models endpoint is public, so it is fetched like the other no-auth routers.
		expect(getModels).toHaveBeenCalledWith(
			expect.objectContaining({ provider: providerIdentifiers.kenari }),
			handlerForProvider(providerIdentifiers.kenari),
		)
		// NanoGPT's detailed catalog is public and may be scoped by an optional key.
		expect(getModels).toHaveBeenCalledWith(
			{ provider: providerIdentifiers.nanogpt, apiKey: undefined },
			handlerForProvider(providerIdentifiers.nanogpt),
		)
		// Every getModels call must receive the handler built for the provider it fetches.
		for (const [options, handler] of vi.mocked(getModels).mock.calls) {
			expect(handler).toBe(handlerForProvider(options.provider))
		}

		// Verify response was sent
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				openrouter: mockModels,
				requesty: mockModels,
				unbound: mockModels,
				"vercel-ai-gateway": mockModels,
				[providerIdentifiers.zooPass]: mockModels,
				"zoo-gateway": mockModels,
				litellm: mockModels,
				ollama: {},
				lmstudio: {},
				poe: {},
				deepseek: {},
				moonshot: {},
				"opencode-go": mockModels,
				kenari: mockModels,
				nanogpt: mockModels,
				"kimi-code": {},
				friendli: mockModels,
			},
			values: undefined,
		})
	})

	test("handles requestRouterModels with individual provider failures", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		vi.spyOn(provider, "getState").mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				litellmApiKey: "litellm-key",
				litellmBaseUrl: "http://localhost:4000",
			},
		} as any)

		const mockModels = {
			"model-1": { maxTokens: 4096, contextWindow: 8192, description: "Test model", supportsPromptCache: false },
		}
		const { getModels } = await import("../../../api/providers/fetchers/modelCache")

		// Mock some providers to succeed and others to fail
		vi.mocked(getModels)
			.mockResolvedValueOnce(mockModels) // openrouter success
			.mockRejectedValueOnce(new Error("Requesty API error")) // requesty fail
			.mockResolvedValueOnce(mockModels) // unbound success
			.mockResolvedValueOnce(mockModels) // vercel-ai-gateway success
			.mockResolvedValueOnce(mockModels) // zoo-pass success
			.mockResolvedValueOnce(mockModels) // zoo-gateway success
			.mockRejectedValueOnce(new Error("LiteLLM connection failed")) // litellm fail
			.mockResolvedValueOnce(mockModels) // opencode-go (public endpoint)
			.mockResolvedValueOnce(mockModels) // kenari (public endpoint)
			.mockResolvedValueOnce(mockModels) // nanogpt (public endpoint)
			.mockResolvedValueOnce(mockModels) // friendli (public endpoint)

		await messageHandler({ type: "requestRouterModels" })

		// Verify main response includes successful providers and empty objects for failed ones
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				openrouter: mockModels,
				requesty: {},
				unbound: mockModels,
				"vercel-ai-gateway": mockModels,
				[providerIdentifiers.zooPass]: mockModels,
				"zoo-gateway": mockModels,
				ollama: {},
				lmstudio: {},
				litellm: {},
				poe: {},
				deepseek: {},
				moonshot: {},
				"opencode-go": mockModels,
				kenari: mockModels,
				nanogpt: mockModels,
				"kimi-code": {},
				friendli: mockModels,
			},
			values: undefined,
		})

		// Verify error messages were sent for failed providers
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "Requesty API error",
			values: { provider: providerIdentifiers.requesty },
		})

		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "singleRouterModelFetchResponse",
			success: false,
			error: "LiteLLM connection failed",
			values: { provider: providerIdentifiers.litellm },
		})
	})

	test("handles requestRouterModels with LiteLLM values from message", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock state without LiteLLM config
		vi.spyOn(provider, "getState").mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				// No litellm config
			},
		} as any)

		const mockModels = {
			"model-1": { maxTokens: 4096, contextWindow: 8192, description: "Test model", supportsPromptCache: false },
		}
		const { getModels } = await import("../../../api/providers/fetchers/modelCache")
		vi.mocked(getModels).mockResolvedValue(mockModels)

		await messageHandler({
			type: "requestRouterModels",
			values: {
				litellmApiKey: "message-litellm-key",
				litellmBaseUrl: "http://message-url:4000",
			},
		})

		// Verify LiteLLM was called with values from message
		expect(getModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.litellm,
				apiKey: "message-litellm-key",
				baseUrl: "http://message-url:4000",
			},
			handlerForProvider(providerIdentifiers.litellm),
		)
	})

	test("skips LiteLLM when neither config nor message values are provided", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		vi.spyOn(provider, "getState").mockResolvedValue({
			apiConfiguration: {
				openRouterApiKey: "openrouter-key",
				requestyApiKey: "requesty-key",
				// No litellm config
			},
		} as any)

		const mockModels = {
			"model-1": { maxTokens: 4096, contextWindow: 8192, description: "Test model", supportsPromptCache: false },
		}
		const { getModels } = await import("../../../api/providers/fetchers/modelCache")
		vi.mocked(getModels).mockResolvedValue(mockModels)

		await messageHandler({ type: "requestRouterModels" })

		// Verify LiteLLM was NOT called
		expect(getModels).not.toHaveBeenCalledWith(
			expect.objectContaining({
				provider: providerIdentifiers.litellm,
			}),
			expect.anything(),
		)

		// Verify response includes empty object for LiteLLM
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "routerModels",
			routerModels: {
				openrouter: mockModels,
				requesty: mockModels,
				unbound: mockModels,
				"vercel-ai-gateway": mockModels,
				[providerIdentifiers.zooPass]: mockModels,
				"zoo-gateway": mockModels,
				litellm: {},
				ollama: {},
				lmstudio: {},
				poe: {},
				deepseek: {},
				moonshot: {},
				"opencode-go": mockModels,
				kenari: mockModels,
				nanogpt: mockModels,
				"kimi-code": {},
				friendli: mockModels,
			},
			values: undefined,
		})
	})

	test("handles requestLmStudioModels with proper response", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		vi.spyOn(provider, "getState").mockResolvedValue({
			apiConfiguration: {
				lmStudioModelId: "model-1",
				lmStudioBaseUrl: "http://localhost:1234",
			},
		} as any)

		const mockModels = {
			"model-1": { maxTokens: 4096, contextWindow: 8192, description: "Test model", supportsPromptCache: false },
		}
		const { getModels } = await import("../../../api/providers/fetchers/modelCache")
		vi.mocked(getModels).mockResolvedValue(mockModels)

		await messageHandler({
			type: "requestLmStudioModels",
		})

		expect(getModels).toHaveBeenCalledWith(
			{
				provider: providerIdentifiers.lmstudio,
				baseUrl: "http://localhost:1234",
			},
			handlerForProvider(providerIdentifiers.lmstudio),
		)
	})
})

describe("ClineProvider - Comprehensive Edit/Delete Edge Cases", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: any
	let mockPostMessage: any
	let defaultTaskOptions: TaskOptions

	beforeEach(() => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		const globalState: Record<string, string | undefined> = {
			mode: "code",
			currentApiConfigName: "current-config",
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
		}

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)

		defaultTaskOptions = {
			provider,
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
			},
		}

		// Mock getMcpHub method
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	describe("Edit Messages with Images and Attachments", () => {
		beforeEach(async () => {
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles editing messages containing images", async () => {
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message" },
				{
					ts: 2000,
					type: "say",
					say: "user_feedback",
					text: "Message with image",
					images: [
						"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
					],
					value: 3000,
				},
				{ ts: 3000, type: "say", say: "text", text: "AI response" },
			] as ClineMessage[]

			const mockCline = new Task(defaultTaskOptions)
			mockCline.clineMessages = mockMessages
			mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }] as any[]
			mockCline.overwriteClineMessages = vi.fn()
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.submitUserMessage = vi.fn()

			await provider.addClineToStack(mockCline)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({
				type: "submitEditedMessage",
				value: 3000,
				editedMessageContent: "Edited message with preserved images",
			})

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 3000,
				text: "Edited message with preserved images",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate confirmation
			await messageHandler({
				type: "editMessageConfirm",
				messageTs: 3000,
				text: "Edited message with preserved images",
			})

			// Verify messages were edited correctly - the ORIGINAL user message and all subsequent messages are removed
			expect(mockCline.overwriteClineMessages).toHaveBeenCalledWith([mockMessages[0]])
			expect(mockCline.overwriteApiConversationHistory).toHaveBeenCalledWith([{ ts: 1000 }])
			// Verify submitUserMessage was called with the edited content
			expect(mockCline.submitUserMessage).toHaveBeenCalledWith(
				"Edited message with preserved images",
				[],
				undefined,
				undefined,
				[{ text: "Edited message with preserved images", source: "generated" }],
			)
		})

		test("handles editing messages with file attachments", async () => {
			const mockMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message" },
				{
					ts: 2000,
					type: "say",
					say: "user_feedback",
					text: "Message with file",
					attachments: [{ path: "/path/to/file.txt", type: "file" }],
					value: 3000,
				},
				{ ts: 3000, type: "say", say: "text", text: "AI response" },
			] as ClineMessage[]

			const mockCline = new Task(defaultTaskOptions)
			mockCline.clineMessages = mockMessages
			mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }] as any[]
			mockCline.overwriteClineMessages = vi.fn()
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.submitUserMessage = vi.fn()

			await provider.addClineToStack(mockCline)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]
			await messageHandler({
				type: "submitEditedMessage",
				value: 3000,
				editedMessageContent: "Edited message with file attachment",
			})

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 3000,
				text: "Edited message with file attachment",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming the edit
			await messageHandler({
				type: "editMessageConfirm",
				messageTs: 3000,
				text: "Edited message with file attachment",
			})

			expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
			expect(mockCline.submitUserMessage).toHaveBeenCalledWith(
				"Edited message with file attachment",
				[],
				undefined,
				undefined,
				[{ text: "Edited message with file attachment", source: "generated" }],
			)
		})
	})

	describe("Network Failure Scenarios", () => {
		beforeEach(async () => {
			;(vscode.window.showInformationMessage as any) = vi.fn()
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles network timeout during edit submission", async () => {
			const mockCline = new Task(defaultTaskOptions)
			mockCline.clineMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response" },
			] as ClineMessage[]
			mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
			mockCline.overwriteClineMessages = vi.fn()
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.handleWebviewAskResponse = vi.fn().mockRejectedValue(new Error("Network timeout"))

			await provider.addClineToStack(mockCline)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Should not throw error, but handle gracefully
			await expect(
				messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				}),
			).resolves.toBeUndefined()

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 2000,
				text: "Edited message",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming the edit
			await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message" })

			expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
		})

		test("handles connection drops during edit operation", async () => {
			const mockCline = new Task(defaultTaskOptions)
			mockCline.clineMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response" },
			] as ClineMessage[]
			mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
			mockCline.overwriteClineMessages = vi.fn().mockRejectedValue(new Error("Connection lost"))
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.handleWebviewAskResponse = vi.fn()

			await provider.addClineToStack(mockCline)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Should handle connection error gracefully
			await expect(
				messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				}),
			).resolves.toBeUndefined()

			// Verify dialog was shown
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 2000,
				text: "Edited message",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming the edit
			await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message" })

			// The error should be caught and shown
			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_editing_message")
		})
	})

	describe("Concurrent Edit Operations", () => {
		beforeEach(async () => {
			;(vscode.window.showInformationMessage as any) = vi.fn()
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles race conditions with simultaneous edits", async () => {
			const mockCline = new Task(defaultTaskOptions)
			mockCline.clineMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Message 1", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response 1" },
				{ ts: 3000, type: "say", say: "user_feedback", text: "Message 2", value: 4000 },
				{ ts: 4000, type: "say", say: "text", text: "AI response 2" },
			] as ClineMessage[]
			mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }, { ts: 4000 }] as any[]
			mockCline.overwriteClineMessages = vi.fn()
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.handleWebviewAskResponse = vi.fn()

			await provider.addClineToStack(mockCline)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			// Simulate concurrent edit operations
			const edit1Promise = messageHandler({
				type: "submitEditedMessage",
				value: 2000,
				editedMessageContent: "Edited message 1",
			})

			const edit2Promise = messageHandler({
				type: "submitEditedMessage",
				value: 4000,
				editedMessageContent: "Edited message 2",
			})

			await Promise.all([edit1Promise, edit2Promise])

			// Verify dialogs were shown for both edits
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 2000,
				text: "Edited message 1",
				hasCheckpoint: false,
				images: undefined,
			})
			expect(mockPostMessage).toHaveBeenCalledWith({
				type: "showEditMessageDialog",
				messageTs: 4000,
				text: "Edited message 2",
				hasCheckpoint: false,
				images: undefined,
			})

			// Simulate user confirming both edits
			await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message 1" })
			await messageHandler({ type: "editMessageConfirm", messageTs: 4000, text: "Edited message 2" })

			// Both operations should complete without throwing
			expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
		})
	})

	describe("Edit Permissions and Authorization", () => {
		beforeEach(async () => {
			;(vscode.window.showInformationMessage as any) = vi.fn()
			await provider.resolveWebviewView(mockWebviewView)
		})

		test("handles edit permission failures", async () => {
			// Mock no current cline (simulating permission failure)
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(undefined)

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			await messageHandler({
				type: "submitEditedMessage",
				value: 2000,
				editedMessageContent: "Edited message",
			})

			// Should not show confirmation dialog when no current cline
			expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
		})

		test("handles authorization failures during edit", async () => {
			const mockCline = new Task(defaultTaskOptions)
			mockCline.clineMessages = [
				{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
				{ ts: 2000, type: "say", say: "text", text: "AI response" },
			] as ClineMessage[]
			mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
			mockCline.overwriteClineMessages = vi.fn().mockRejectedValue(new Error("Unauthorized"))
			mockCline.overwriteApiConversationHistory = vi.fn()
			mockCline.handleWebviewAskResponse = vi.fn()

			await provider.addClineToStack(mockCline)
			;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
				historyItem: { id: "test-task-id" },
			})

			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			await messageHandler({
				type: "submitEditedMessage",
				value: 2000,
				editedMessageContent: "Edited message",
			})

			// Simulate confirmation
			await messageHandler({
				type: "editMessageConfirm",
				messageTs: 2000,
				text: "Edited message",
			})

			expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_editing_message")
		})

		describe("Malformed Requests and Invalid Formats", () => {
			beforeEach(async () => {
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles malformed edit requests", async () => {
				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Test with missing value
				await messageHandler({
					type: "submitEditedMessage",
					editedMessageContent: "Edited message",
				})

				// Test with invalid value type
				await messageHandler({
					type: "submitEditedMessage",
					value: "invalid",
					editedMessageContent: "Edited message",
				})

				// Test with missing editedMessageContent
				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
				})

				// Should not show confirmation dialog for malformed requests
				expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
			})

			test("handles invalid message formats", async () => {
				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Test with null message - should throw error
				await expect(messageHandler(null)).rejects.toThrow()

				// Test with undefined message - should throw error
				await expect(messageHandler(undefined)).rejects.toThrow()

				// Test with message missing type
				await expect(
					messageHandler({
						value: 2000,
						editedMessageContent: "Edited message",
					}),
				).resolves.toBeUndefined()

				// Should handle gracefully without errors
				expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()
			})

			test("handles invalid timestamp values", async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()

				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Original message" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]

				await provider.addClineToStack(mockCline)

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Test with negative timestamp
				await messageHandler({
					type: "deleteMessage",
					value: -1000,
				})

				// Test with zero timestamp
				await messageHandler({
					type: "deleteMessage",
					value: 0,
				})

				// Invalid timestamps may still trigger confirmation dialog
				// This is expected behavior as the system tries to process the message
			})
		})

		describe("Operations on Deleted or Non-existent Messages", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles edit operations on deleted messages", async () => {
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Existing message" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()
				mockCline.handleWebviewAskResponse = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Try to edit a message that doesn't exist (timestamp 5000)
				await messageHandler({
					type: "submitEditedMessage",
					value: 5000,
					editedMessageContent: "Edited non-existent message",
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					messageTs: 5000,
					text: "Edited non-existent message",
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({
					type: "editMessageConfirm",
					messageTs: 5000,
					text: "Edited non-existent message",
				})

				// Should not perform any operations since message doesn't exist
				expect(mockCline.overwriteClineMessages).not.toHaveBeenCalled()
				expect(mockCline.handleWebviewAskResponse).not.toHaveBeenCalled()
			})

			test("handles delete operations on non-existent messages", async () => {
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Existing message" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				// Try to delete a message that doesn't exist (timestamp 5000)
				await messageHandler({
					type: "deleteMessage",
					value: 5000,
				})

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					messageTs: 5000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 5000 })

				// Should not perform any operations since message doesn't exist
				expect(mockCline.overwriteClineMessages).not.toHaveBeenCalled()
			})
		})

		describe("Resource Cleanup During Failed Operations", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("validates proper cleanup during failed edit operations", async () => {
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Original message", value: 2000 },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]

				// Mock cleanup tracking
				const cleanupSpy = vi.fn()
				mockCline.overwriteClineMessages = vi.fn().mockImplementation(() => {
					cleanupSpy()
					throw new Error("Operation failed")
				})
				mockCline.overwriteApiConversationHistory = vi.fn()
				mockCline.handleWebviewAskResponse = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					messageTs: 2000,
					text: "Edited message",
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: "Edited message" })

				// Verify cleanup was attempted before failure
				expect(cleanupSpy).toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_editing_message")
			})

			test("validates proper cleanup during failed delete operations", async () => {
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message to delete" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]

				// Mock cleanup tracking
				const cleanupSpy = vi.fn()
				mockCline.overwriteClineMessages = vi.fn().mockImplementation(() => {
					cleanupSpy()
					throw new Error("Delete operation failed")
				})
				mockCline.overwriteApiConversationHistory = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 2000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					messageTs: 2000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 2000 })

				// Verify cleanup was attempted before failure
				expect(cleanupSpy).toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.message.error_deleting_message")
			})
		})

		describe("Large Message Payloads", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles editing messages with large text content", async () => {
				// Create a large message (10KB of text)
				const largeText = "A".repeat(10000)
				const mockMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: largeText, value: 2000 },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]

				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = mockMessages
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()
				mockCline.submitUserMessage = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				const largeEditedContent = "B".repeat(15000)
				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: largeEditedContent,
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					messageTs: 2000,
					text: largeEditedContent,
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({ type: "editMessageConfirm", messageTs: 2000, text: largeEditedContent })

				expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
				expect(mockCline.submitUserMessage).toHaveBeenCalledWith(largeEditedContent, [], undefined, undefined, [
					{ text: largeEditedContent, source: "generated" },
				])
			})

			test("handles deleting messages with large payloads", async () => {
				// Create messages with large payloads
				const largeText = "X".repeat(50000)
				const mockMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Small message" },
					{ ts: 2000, type: "say", say: "user_feedback", text: largeText },
					{ ts: 3000, type: "say", say: "text", text: "AI response" },
					{ ts: 4000, type: "say", say: "user_feedback", text: "Another large message: " + largeText },
				] as ClineMessage[]

				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = mockMessages
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }, { ts: 3000 }, { ts: 4000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 3000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					messageTs: 3000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 3000 })

				// Should handle large payloads without issues - keeps messages before the deleted one
				expect(mockCline.overwriteClineMessages).toHaveBeenCalledWith([mockMessages[0], mockMessages[1]])
				expect(mockCline.overwriteApiConversationHistory).toHaveBeenCalledWith([{ ts: 1000 }, { ts: 2000 }])
			})
		})

		describe("Error Messaging and User Feedback", () => {
			beforeEach(async () => {
				await provider.resolveWebviewView(mockWebviewView)
			})

			// Note: Error messaging test removed as the implementation may not have proper error handling in place

			test("provides user feedback for successful operations", async () => {
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message to delete" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})
				;(provider as any).createTaskWithHistoryItem = vi.fn()

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 2000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					messageTs: 2000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 2000 })

				// Verify successful operation completed
				expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
				// createTaskWithHistoryItem is only called when restoring checkpoints or aborting tasks
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})

			test("handles user cancellation gracefully", async () => {
				// Test cancellation by not sending confirmation

				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message to edit" },
					{ ts: 2000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 2000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()
				mockCline.handleWebviewAskResponse = vi.fn()

				await provider.addClineToStack(mockCline)

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({
					type: "submitEditedMessage",
					value: 2000,
					editedMessageContent: "Edited message",
				})

				// Verify no operations were performed when user canceled
				expect(mockCline.overwriteClineMessages).not.toHaveBeenCalled()
				expect(mockCline.overwriteApiConversationHistory).not.toHaveBeenCalled()
				expect(mockCline.handleWebviewAskResponse).not.toHaveBeenCalled()
				expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
			})
		})

		describe("Edge Cases with Message Timestamps", () => {
			beforeEach(async () => {
				;(vscode.window.showInformationMessage as any) = vi.fn()
				await provider.resolveWebviewView(mockWebviewView)
			})

			test("handles messages with identical timestamps", async () => {
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message 1" },
					{ ts: 1000, type: "say", say: "text", text: "Message 2 (same timestamp)" },
					{ ts: 1000, type: "say", say: "user_feedback", text: "Message 3 (same timestamp)" },
					{ ts: 2000, type: "say", say: "text", text: "Message 4" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [{ ts: 1000 }, { ts: 1000 }, { ts: 1000 }, { ts: 2000 }] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({ type: "deleteMessage", value: 1000 })

				// Should show delete dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showDeleteMessageDialog",
					messageTs: 1000,
					hasCheckpoint: false,
				})

				// Simulate user confirming the delete
				await messageHandler({ type: "deleteMessageConfirm", messageTs: 1000 })

				// Should handle identical timestamps gracefully
				expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
			})

			test("handles messages with future timestamps", async () => {
				const futureTimestamp = Date.now() + 100000 // Future timestamp
				const mockCline = new Task(defaultTaskOptions)
				mockCline.clineMessages = [
					{ ts: 1000, type: "say", say: "user_feedback", text: "Past message" },
					{
						ts: futureTimestamp,
						type: "say",
						say: "user_feedback",
						text: "Future message",
						value: futureTimestamp + 1000,
					},
					{ ts: futureTimestamp + 1000, type: "say", say: "text", text: "AI response" },
				] as ClineMessage[]
				mockCline.apiConversationHistory = [
					{ ts: 1000 },
					{ ts: futureTimestamp },
					{ ts: futureTimestamp + 1000 },
				] as any[]
				mockCline.overwriteClineMessages = vi.fn()
				mockCline.overwriteApiConversationHistory = vi.fn()
				mockCline.submitUserMessage = vi.fn()

				await provider.addClineToStack(mockCline)
				;(provider as any).getTaskWithId = vi.fn().mockResolvedValue({
					historyItem: { id: "test-task-id" },
				})

				const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

				await messageHandler({
					type: "submitEditedMessage",
					value: futureTimestamp + 1000,
					editedMessageContent: "Edited future message",
				})

				// Should show edit dialog
				expect(mockPostMessage).toHaveBeenCalledWith({
					type: "showEditMessageDialog",
					messageTs: futureTimestamp + 1000,
					text: "Edited future message",
					hasCheckpoint: false,
					images: undefined,
				})

				// Simulate user confirming the edit
				await messageHandler({
					type: "editMessageConfirm",
					messageTs: futureTimestamp + 1000,
					text: "Edited future message",
				})

				// Should handle future timestamps correctly
				expect(mockCline.overwriteClineMessages).toHaveBeenCalled()
				expect(mockCline.submitUserMessage).toHaveBeenCalled()
			})
		})
	})

	describe("getTaskWithId", () => {
		it("retries a transiently missing API history before returning an empty conversation", async () => {
			const historyItem = {
				id: "retry-api-history",
				task: "test task",
				ts: 1,
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}
			provider.taskHistoryStore["cache"].set(historyItem.id, historyItem)
			provider["taskHistoryStoreInitialized"] = true
			const fsp = await import("fs/promises")
			let reads = 0
			vi.mocked(fsp.readFile).mockImplementation(async (file) => {
				if (!String(file).endsWith("api_conversation_history.json")) return ""
				if (++reads === 1) throw Object.assign(new Error("Replacement in progress"), { code: "ENOENT" })
				return JSON.stringify([{ role: "assistant", content: "committed" }])
			})

			const result = await provider.getTaskWithId(historyItem.id)

			expect(result.apiConversationHistory).toEqual([{ role: "assistant", content: "committed" }])
		})

		it.each(["ENOENT", "EACCES"])("returns empty history after %s without removing the task", async (code) => {
			const item = {
				id: "failed-api-read",
				task: "test",
				ts: 1,
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}
			provider.taskHistoryStore["cache"].set(item.id, item)
			provider["taskHistoryStoreInitialized"] = true
			const fsp = await import("fs/promises")
			const read = vi.mocked(fsp.readFile)
			let reads = 0
			read.mockImplementation(async (file) => {
				if (!String(file).endsWith("api_conversation_history.json")) return ""
				reads++
				throw Object.assign(new Error("read failed"), { code })
			})
			const result = await provider.getTaskWithId(item.id)
			expect(result.apiConversationHistory).toEqual([])
			expect(provider.taskHistoryStore.get(item.id)).toEqual(item)
			expect(reads).toBe(code === "ENOENT" ? 2 : 1)
		})

		it("aggregates parent and child costs without reading API history", async () => {
			const parent = {
				id: "cost-parent",
				task: "test",
				ts: 1,
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 2,
				childIds: ["cost-child"],
			}
			provider.taskHistoryStore["cache"].set(parent.id, parent)
			provider.taskHistoryStore["cache"].set("cost-child", {
				...parent,
				id: "cost-child",
				totalCost: 3,
				childIds: [],
			})
			provider["taskHistoryStoreInitialized"] = true
			const read = vi.spyOn(provider, "getTaskWithId")
			const result = await provider.getTaskWithAggregatedCosts(parent.id)
			expect(result.aggregatedCosts.totalCost).toBe(5)
			expect(read).not.toHaveBeenCalled()
		})

		it("does not restore a deleted file-backed task from legacy history", async () => {
			const historyItem = {
				id: "deleted-task",
				task: "legacy task",
				ts: Date.now(),
				number: 1,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
			}
			vi.mocked(mockContext.globalState.get).mockImplementation((key: string) => {
				if (key === "taskHistory") {
					return [historyItem]
				}
				return undefined
			})

			provider.taskHistoryStore["cache"].set(historyItem.id, historyItem)
			await provider.taskHistoryStore.delete(historyItem.id)
			provider["taskHistoryStoreInitialized"] = true

			await expect(provider.getTaskWithId(historyItem.id)).rejects.toThrow("Task not found")
		})

		it("rejects a missing task before file-backed history initialization", async () => {
			provider["taskHistoryStoreInitialized"] = false
			vi.mocked(mockContext.globalState.get).mockReturnValue(undefined)
			await expect(provider.getTaskWithId("cold-start-missing-task")).rejects.toThrow("Task not found")
		})

		it("returns empty apiConversationHistory when file is missing", async () => {
			const historyItem = { id: "missing-api-file-task", task: "test task", ts: Date.now() }
			vi.mocked(mockContext.globalState.get).mockImplementation((key: string) => {
				if (key === "taskHistory") {
					return [historyItem]
				}
				return undefined
			})

			const deleteTaskSpy = vi.spyOn(provider, "deleteTaskFromState")

			const result = await (provider as any).getTaskWithId("missing-api-file-task")

			expect(result.historyItem).toEqual(historyItem)
			expect(result.apiConversationHistory).toEqual([])
			expect(deleteTaskSpy).not.toHaveBeenCalled()
		})

		it("returns empty apiConversationHistory when file contains invalid JSON", async () => {
			const historyItem = { id: "corrupt-api-task", task: "test task", ts: Date.now() }
			vi.mocked(mockContext.globalState.get).mockImplementation((key: string) => {
				if (key === "taskHistory") {
					return [historyItem]
				}
				return undefined
			})

			// Make fileExistsAtPath return true so the read path is exercised
			const fsUtils = await import("../../../utils/fs")
			vi.spyOn(fsUtils, "fileExistsAtPath").mockResolvedValue(true)

			// Make readFile return corrupted JSON
			const fsp = await import("fs/promises")
			vi.mocked(fsp.readFile).mockResolvedValueOnce("{not valid json!!!" as never)

			const deleteTaskSpy = vi.spyOn(provider, "deleteTaskFromState")

			const result = await (provider as any).getTaskWithId("corrupt-api-task")

			expect(result.historyItem).toEqual(historyItem)
			expect(result.apiConversationHistory).toEqual([])
			expect(deleteTaskSpy).not.toHaveBeenCalled()

			// Restore the spy
			vi.mocked(fsUtils.fileExistsAtPath).mockRestore()
		})
	})

	describe("Zoo Code auth profile sync", () => {
		beforeEach(async () => {
			const { getCachedZooCodeToken } = await import("../../../services/zoo-code-auth")
			vi.mocked(getCachedZooCodeToken).mockReturnValue("current-token")
		})

		it.each([providerIdentifiers.zooGateway, providerIdentifiers.zooPass])(
			"clears the active %s token without reactivating the profile",
			async (apiProvider) => {
				const entry = { name: "Renamed profile", id: "zoo-profile", apiProvider }
				const settings = { id: entry.id, apiProvider, zooPassModelId: "zai/glm-5.3-flash" }
				const manager = provider.providerSettingsManager
				vi.spyOn(manager, "listConfig").mockResolvedValue([entry])
				const clearSavedToken = vi.spyOn(manager, "clearZooProfileToken").mockResolvedValue(undefined)
				vi.spyOn(provider.contextProxy, "getProviderSettings").mockReturnValue({
					...settings,
					zooSessionToken: "old",
				})
				const setValue = vi.spyOn(provider.contextProxy, "setValue").mockResolvedValue(undefined)

				await provider.clearZooProfileTokens()

				expect(clearSavedToken).toHaveBeenCalledExactlyOnceWith(entry.id)
				expect(setValue).toHaveBeenCalledExactlyOnceWith("zooSessionToken", undefined)
			},
		)

		it.each([providerIdentifiers.zooPass, providerIdentifiers.anthropic])(
			"continues cleanup after one profile fails and preserves the %s task configuration",
			async (apiProvider) => {
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
					{ name: "Gateway", id: "gateway", apiProvider: providerIdentifiers.zooGateway },
					{ name: "Pass", id: "pass", apiProvider: providerIdentifiers.zooPass },
					{ name: "Other", id: "other", apiProvider: providerIdentifiers.anthropic },
				])
				const clear = vi
					.spyOn(provider.providerSettingsManager, "clearZooProfileToken")
					.mockRejectedValueOnce(new Error("Storage unavailable"))
					.mockResolvedValueOnce(undefined)
				vi.spyOn(provider.contextProxy, "getProviderSettings").mockReturnValue({
					apiProvider: providerIdentifiers.zooGateway,
				})
				const task = await provider.createTask("sign-out test", undefined, undefined, { startTask: false })
				task.apiConfiguration = { apiProvider, zooPassModelId: "pass-model" }
				const rebuild = vi.fn<Task["updateApiConfiguration"]>()
				task.updateApiConfiguration = rebuild
				const setValue = vi.spyOn(provider.contextProxy, "setValue").mockResolvedValue(undefined)

				await provider.clearZooProfileTokens()

				expect(clear.mock.calls).toEqual([["gateway"], ["pass"]])
				expect(setValue).not.toHaveBeenCalled()
				if (apiProvider === providerIdentifiers.zooPass) {
					expect(rebuild).toHaveBeenCalledExactlyOnceWith({ apiProvider, zooPassModelId: "pass-model" })
				} else {
					expect(rebuild).not.toHaveBeenCalled()
				}
			},
		)

		it.each([false, true])(
			"changes task command policy only after real profile selection (reject: %s)",
			async (reject) => {
				const profile = { apiProvider: providerIdentifiers.anthropic, apiKey: "selected-key" }
				await replaceProviderSettings(
					provider.contextProxy,
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "original-key" },
					"original",
				)
				await provider.providerSettingsManager.saveConfig("selected", profile)
				let release = () => {}
				let entered = () => {}
				const blocked = new Promise<void>((resolve) => {
					release = resolve
				})
				const started = new Promise<void>((resolve) => {
					entered = resolve
				})
				const getProfile = provider.providerSettingsManager.getProfile.bind(provider.providerSettingsManager)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementationOnce(async (args) => {
					entered()
					await blocked
					if (reject) throw new Error("selection unavailable")
					return getProfile(args)
				})
				const config = makeWorkspaceConfiguration({})
				const policy = vi.fn(async () => {
					expect(provider.contextProxy.getProviderSettings()).toMatchObject(profile)
				})
				config.update = policy
				vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				const activation = vi.spyOn(provider, "activateProviderProfile")
				const creating = provider
					.createTask(
						"policy order",
						undefined,
						undefined,
						{ startTask: false },
						{
							currentApiConfigName: "selected",
							allowedCommands: ["echo"],
							deniedCommands: ["git push"],
							commandExecutionTimeout: 30,
						},
					)
					.then(
						() => undefined,
						(error: unknown) => error,
					)
				try {
					await started
					await flushMacrotasks()
					expect(policy).not.toHaveBeenCalled()
					release()
					const outcome = await creating
					if (reject) expect(String(outcome)).toContain("selection unavailable")
					else expect(outcome).toBeUndefined()
					expect(policy).toHaveBeenCalledTimes(reject ? 0 : 3)
					if (!reject) expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("selected")
				} finally {
					const settled = Promise.allSettled([
						creating,
						...activation.mock.results.map((result) =>
							result.type === "return" ? result.value : undefined,
						),
					])
					release()
					await settled
				}
			},
		)

		it.each([
			["policy", "different"],
			["policy", "same-name"],
			["policy", "same-values"],
			["policy", "unchanged"],
			["policy", "empty"],
			["state", "different"],
			["state", "same-values"],
			["eviction", "different"],
		] as const)("keeps the requested task launch profile across %s wait (%s)", async (boundary, change) => {
			const profile: ProviderSettings =
				change === "empty" ? {} : { apiProvider: providerIdentifiers.anthropic, apiKey: "selected-key" }
			await replaceProviderSettings(
				provider.contextProxy,
				{ apiProvider: providerIdentifiers.anthropic, apiKey: "original-key" },
				"original",
			)
			await provider.providerSettingsManager.saveConfig("selected", profile)
			await provider.providerSettingsManager.saveConfig("other", {
				...profile,
				apiKey: change === "same-values" ? profile.apiKey : "other-key",
			})
			let release = () => {}
			let entered = () => {}
			const blocked = new Promise<void>((resolve) => {
				release = resolve
			})
			const started = new Promise<void>((resolve) => {
				entered = resolve
			})
			const config = makeWorkspaceConfiguration({})
			let stateBlocked = false
			let setupSelected = false
			if (boundary === "state") {
				const activate = provider.activateProviderProfile.bind(provider)
				vi.spyOn(provider, "activateProviderProfile").mockImplementation(async (...args) => {
					const result = await activate(...args)
					setupSelected = true
					return result
				})
				vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementation(async () => {
					if (!stateBlocked && setupSelected) {
						stateBlocked = true
						entered()
						await blocked
					}
					return []
				})
			}
			config.update = vi.fn(async () => {
				if (boundary === "policy") {
					entered()
					await blocked
				}
			})
			vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const evict = provider.evictCurrentTask.bind(provider)
			const eviction = vi.spyOn(provider, "evictCurrentTask")
			if (boundary === "eviction") {
				eviction.mockImplementationOnce(async () => {
					entered()
					await blocked
					await evict()
				})
			}
			vi.mocked(Task).mockClear()
			const creating = provider
				.createTask(
					"requested task",
					undefined,
					undefined,
					{ startTask: false },
					{
						currentApiConfigName: "selected",
						allowedCommands: ["echo"],
					},
				)
				.then(
					(task) => task,
					(error: unknown) => error,
				)
			try {
				await started
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("selected")
				if (change === "same-name") {
					await provider.providerSettingsManager.saveConfig("selected", { ...profile, apiKey: "new-key" })
				}
				await provider.setProviderProfile(
					change === "unchanged" || change === "empty" || change === "same-name" ? "selected" : "other",
				)
				release()
				const outcome = await creating
				if (boundary !== "state") {
					expect(outcome).not.toBeInstanceOf(Error)
					expect(
						vi.mocked(Task).mock.results.at(-1)?.value.setTaskApiConfigName,
					).toHaveBeenCalledExactlyOnceWith("selected")
					expect(Task).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({
							apiConfiguration: expect.objectContaining({
								...profile,
								apiProvider: profile.apiProvider ?? providerIdentifiers.anthropic,
							}),
						}),
					)
				} else {
					expect(outcome).toBeInstanceOf(Error)
					expect(String(outcome)).toContain("profile changed during task setup")
					expect(Task).not.toHaveBeenCalled()
					expect(eviction).not.toHaveBeenCalled()
					expect(provider.getCurrentTask()).toBeUndefined()
				}
			} finally {
				release()
				await creating
			}
		})

		describe("task start preserves the incumbent", () => {
			async function setupIncumbent() {
				const original = { apiProvider: providerIdentifiers.anthropic, apiKey: "original-key" }
				await replaceProviderSettings(provider.contextProxy, original, "original")
				await provider.providerSettingsManager.saveConfig("selected", { ...original, apiKey: "selected-key" })
				const task = await provider.createTask("incumbent", undefined, undefined, { startTask: false })
				task.apiConfiguration = original
				const update = vi.fn<Task["updateApiConfiguration"]>((settings) => {
					task.apiConfiguration = settings
				})
				const sticky = vi.fn<Task["setTaskApiConfigName"]>()
				task.updateApiConfiguration = update
				task.setTaskApiConfigName = sticky
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				return { task, original, update, sticky }
			}

			it("binds an unnamed start to the checked profile identity", async () => {
				await setupIncumbent()
				const replacement = await provider.createTask("replacement", undefined, undefined, { startTask: false })
				expect(replacement.setTaskApiConfigName).toHaveBeenCalledExactlyOnceWith("original")
			})

			it("captures an unnamed profile before custom-mode I/O", async () => {
				await setupIncumbent()
				let release = () => {}
				const blocked = new Promise<void>((resolve) => {
					release = resolve
				})
				let entered = () => {}
				const started = new Promise<void>((resolve) => {
					entered = resolve
				})
				vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
					entered()
					await blocked
					return []
				})
				const creating = provider.createTask("unnamed", undefined, undefined, { startTask: false })
				try {
					await started
					await provider.activateProviderProfile(
						{ name: "selected" },
						{ expectedCurrentTaskId: null, persistModeConfig: false },
					)
					release()
					const replacement = await creating
					expect(vi.mocked(Task).mock.calls.at(-1)?.[0].apiConfiguration.apiKey).toBe("original-key")
					expect(replacement.setTaskApiConfigName).toHaveBeenCalledExactlyOnceWith("original")
				} finally {
					release()
					await Promise.allSettled([creating])
				}
			})

			it("cancels its real task before a peer admission drains", async () => {
				const { CloudService } = await import("@roo-code/cloud")
				const cloudAvailable = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
				const { Task: RealTask } = await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
				function createRealTask(options: TaskOptions) {
					return new RealTask(options)
				}
				vi.mocked(Task).mockImplementationOnce(createRealTask)
				const { task } = await setupIncumbent()
				const { buildApiHandler } = await import("../../../api")
				const builder = vi.mocked(buildApiHandler)
				const previousBuilder = builder.getMockImplementation()
				const handlerTemplate = task.api
				builder.mockImplementation(() => ({ ...handlerTemplate }))
				const disposeApi = vi.fn()
				const request = new AbortController()
				const abort = vi.spyOn(task, "abortTask")
				const cleanup = vi.spyOn(provider.customModesManager, "dispose")
				const peer = new ClineProvider(
					mockContext,
					mockOutputChannel,
					"editor",
					provider.contextProxy,
					new WebviewFocusTracker(),
				)
				vi.spyOn(peer, "postStateToWebview").mockResolvedValue(undefined)
				let release = () => {}
				let entered = () => {}
				const blocked = new Promise<void>((resolve) => {
					release = resolve
				})
				const started = new Promise<void>((resolve) => {
					entered = resolve
				})
				vi.spyOn(peer.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
					entered()
					await blocked
					return []
				})
				const creating = peer.createTask("peer", undefined, undefined, {
					taskId: "peer-disposal",
					startTask: false,
				})
				let closing: Promise<void> | undefined
				let settled = false
				try {
					await started
					const liveApi = task.api
					RealTask.prototype.updateApiConfiguration.call(task, task.apiConfiguration)
					expect(task.api).not.toBe(liveApi)
					const stoppedApi = task.api
					Object.assign(stoppedApi, { dispose: disposeApi })
					task["currentRequestAbortController"] = request
					expect(request.signal.aborted).toBe(false)
					closing = provider.dispose().finally(() => {
						settled = true
					})
					await flushMacrotasks()
					expect(task.abort).toBe(true)
					expect(request.signal.aborted).toBe(true)
					expect(abort).toHaveBeenCalledWith(true)
					expect(disposeApi).toHaveBeenCalledOnce()
					const lateSettings: ProviderSettings = {
						apiProvider: providerIdentifiers.openai,
						openAiApiKey: "late-key",
					}
					RealTask.prototype.updateApiConfiguration.call(task, lateSettings)
					expect(task.apiConfiguration).toEqual(lateSettings)
					expect(task.api).toBe(stoppedApi)
					expect(disposeApi).toHaveBeenCalledOnce()
					expect(provider.getCurrentTask()).toBe(task)
					expect(cleanup).not.toHaveBeenCalled()
					expect(settled).toBe(false)
					release()
					const peerTask = await creating
					await closing
					expect(provider.getCurrentTask()).toBeUndefined()
					expect(cleanup).toHaveBeenCalledOnce()
					expect(abort.mock.results.at(-1)?.value).toBe(abort.mock.results[0]?.value)
					expect(peer.getCurrentTask()).toBe(peerTask)
				} finally {
					release()
					await Promise.allSettled([creating, ...(closing ? [closing] : [])])
					await provider.dispose()
					await peer.dispose()
					cloudAvailable.mockRestore()
					if (previousBuilder) builder.mockImplementation(previousBuilder)
					else builder.mockReset()
				}
			})

			it("does not run a real task admitted before its view closes", async () => {
				const { CloudService } = await import("@roo-code/cloud")
				const cloudAvailable = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
				await setupIncumbent()
				await replaceProviderSettings(
					provider.contextProxy,
					{
						apiProvider: providerIdentifiers.lmstudio,
						lmStudioModelId: "late-model",
					},
					"original",
				)
				vi.mocked(hasLoadedFullDetails).mockReturnValue(false)
				let releasePreparation = () => {}
				const preparation = new Promise<void>((resolve) => {
					releasePreparation = resolve
				})
				const previousPreparation = vi.mocked(forceFullModelDetailsLoad).getMockImplementation()
				vi.mocked(forceFullModelDetailsLoad).mockImplementation(() => preparation)
				const { Task: RealTask } = await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
				function createRealTask(options: TaskOptions) {
					return new RealTask(options)
				}
				vi.mocked(Task).mockImplementationOnce(createRealTask)
				const run = vi.spyOn(RealTask.prototype, "run").mockResolvedValue(undefined)
				const published = vi.fn()
				provider.on(RooCodeEventName.TaskCreated, published)
				let release = () => {}
				let entered = () => {}
				const blocked = new Promise<void>((resolve) => {
					release = resolve
				})
				const started = new Promise<void>((resolve) => {
					entered = resolve
				})
				vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
					entered()
					await blocked
					return []
				})
				const creating = provider.createTask("closing", undefined, undefined, { taskId: "disposed-admission" })
				let closing: Promise<void> | undefined
				try {
					await started
					closing = provider.dispose()
					release()
					await flushMacrotasks()
					expect(forceFullModelDetailsLoad).not.toHaveBeenCalled()
					const installed = await creating
					await closing
					expect(installed.abort).toBe(true)
					expect(run.mock.contexts).not.toContain(installed)
					expect(published).not.toHaveBeenCalled()
					expect(provider.getCurrentTask()).toBeUndefined()
				} finally {
					release()
					releasePreparation()
					await Promise.allSettled([creating, ...(closing ? [closing] : [])])
					run.mockRestore()
					vi.mocked(forceFullModelDetailsLoad).mockReset()
					if (previousPreparation)
						vi.mocked(forceFullModelDetailsLoad).mockImplementation(previousPreparation)
					cloudAvailable.mockRestore()
				}
			})

			it.each(["reset", "peer-reset", "start", "delegate", "return", "dispose"] as const)(
				"orders a pending start before a later %s",
				async (next) => {
					await setupIncumbent()
					const { CloudService } = await import("@roo-code/cloud")
					const cloudAvailable = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
					const peer =
						next === "peer-reset"
							? new ClineProvider(
									mockContext,
									mockOutputChannel,
									"editor",
									provider.contextProxy,
									new WebviewFocusTracker(),
								)
							: undefined
					if (peer) {
						vi.spyOn(peer, "postStateToWebview").mockResolvedValue(undefined)
						vi.spyOn(peer.customModesManager, "resetCustomModes").mockResolvedValue(undefined)
					}
					// Vitest retains the MessageItem overload; reset uses the string-choice overload.
					vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
						t("common:answers.yes") as never,
					)
					const config = makeWorkspaceConfiguration({})
					vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
					let release = () => {}
					const blocked = new Promise<void>((resolve) => {
						release = resolve
					})
					let entered = () => {}
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					vi.mocked(config.update).mockImplementation(async (...args) => {
						if (args[0] === "allowedCommands") {
							entered()
							await blocked
						}
					})
					const resetting = vi.spyOn(provider.contextProxy, "resetAllState")
					const parentLocks = vi.spyOn(ClineProvider["delegationTransitionLocks"], "set")
					const constructors = vi.mocked(Task).mock.calls.length
					const creating = provider.createTask(
						"first",
						undefined,
						undefined,
						{ taskId: "first-start", startTask: false },
						{ allowedCommands: ["first"] },
					)
					await started
					let settled = false
					const action: Promise<unknown> =
						next === "dispose"
							? provider.dispose()
							: next === "reset"
								? provider.resetState()
								: next === "peer-reset" && peer
									? peer.resetState()
									: next === "start"
										? provider.createTask("second", undefined, undefined, {
												taskId: "second-start",
												startTask: false,
											})
										: next === "delegate"
											? provider.delegateParentAndOpenChild({
													parentTaskId: "missing-parent",
													message: "child",
													initialTodos: [],
													mode: "code",
												})
											: provider.reopenParentFromDelegation({
													parentTaskId: "missing-parent",
													childTaskId: "missing-child",
													completionResultSummary: "done",
												})
					const following = action
						.then(
							(value) => ({ value }),
							(error: unknown) => ({ error }),
						)
						.finally(() => {
							settled = true
						})
					try {
						await flushMacrotasks()
						if (next === "reset" || next === "peer-reset") expect(resetting).not.toHaveBeenCalled()
						expect(parentLocks).not.toHaveBeenCalled()
						expect(settled).toBe(false)
						expect(Task).toHaveBeenCalledTimes(constructors)
						release()
						await creating
						const result = await following
						if (next === "delegate" || next === "return") {
							expect("error" in result).toBe(true)
							if ("error" in result)
								expect(result.error).toMatchObject({
									message: expect.stringContaining("no longer current"),
								})
							expect(provider.getCurrentTask()?.taskId).toBe("first-start")
						} else {
							expect("value" in result).toBe(true)
							if (next === "dispose") {
								expect(provider.getCurrentTask()).toBeUndefined()
								await expect(provider.createTask("after disposal")).rejects.toThrow("disposed")
							} else if (next === "reset" || next === "peer-reset") {
								expect(provider.contextProxy.getProviderSettings().apiKey).toBeUndefined()
								expect(provider.getCurrentTask()).toBeUndefined()
								if (peer) expect(peer.getCurrentTask()).toBeUndefined()
							} else
								expect(provider["taskRegistry"].getAll().map((task) => task.taskId)).toEqual([
									"second-start",
								])
						}
					} finally {
						release()
						await Promise.allSettled([creating, following])
						parentLocks.mockRestore()
						await peer?.dispose()
						cloudAvailable.mockRestore()
					}
				},
			)

			it.each(["unchanged", "provider", "indexing"] as const)(
				"checks live named credentials after custom-mode I/O (change: %s)",
				async (change) => {
					const { task } = await setupIncumbent()
					let release = () => {}
					let entered = () => {}
					const blocked = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					const select = provider.activateProviderProfile.bind(provider)
					vi.spyOn(provider, "activateProviderProfile").mockImplementation(async (...args) => {
						await select(...args)
						vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
							entered()
							await blocked
							return []
						})
					})
					const evict = vi.spyOn(provider, "evictCurrentTask")
					const creating = provider.createTask(
						"named",
						undefined,
						undefined,
						{ startTask: false },
						{ currentApiConfigName: "selected" },
					)
					try {
						await started
						if (change === "provider")
							await replaceProviderSettings(
								provider.contextProxy,
								{ ...provider.contextProxy.getProviderSettings(), apiKey: "newer-key" },
								"selected",
							)
						if (change === "indexing")
							await provider.contextProxy.setValue("codeIndexQdrantApiKey", "index-key")
						release()
						if (change === "provider") {
							await expect(creating).rejects.toThrow("profile changed during task setup")
							expect(evict).not.toHaveBeenCalled()
							expect(provider.getCurrentTask()).toBe(task)
						} else {
							const replacement = await creating
							expect(provider.getCurrentTask()).toBe(replacement)
							expect(vi.mocked(Task).mock.calls.at(-1)?.[0].apiConfiguration.apiKey).toBe("selected-key")
							expect(provider.contextProxy.getProviderSettings().codeIndexQdrantApiKey).toBe(
								change === "indexing" ? "index-key" : undefined,
							)
						}
					} finally {
						release()
						await Promise.allSettled([creating])
					}
				},
			)

			it.each([
				{ operation: "delegate", timing: "queued-default" },
				{ operation: "delegate", timing: "queued-explicit" },
				{ operation: "delegate", timing: "late-explicit" },
				{ operation: "return", timing: "queued-default" },
				{ operation: "return", timing: "queued-explicit" },
				{ operation: "return", timing: "late-explicit" },
			] as const)(
				"rejects an old $operation approval before history access ($timing)",
				async ({ operation, timing }) => {
					const { task } = await setupIncumbent()
					await provider.taskHistoryStore.initialized
					let release = () => {}
					let entered = () => {}
					const blocked = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					if (timing !== "late-explicit")
						vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
							entered()
							await blocked
							return []
						})
					const replacing = provider.createTask("same history replacement", undefined, undefined, {
						taskId: task.taskId,
						startTask: false,
					})
					if (timing === "late-explicit") await replacing
					else await started
					const read =
						operation === "delegate"
							? vi
									.spyOn(provider.taskHistoryStore, "invalidate")
									.mockRejectedValue(new Error("Stale origin reached history"))
							: vi
									.spyOn(provider, "getTaskWithId")
									.mockRejectedValue(new Error("Stale origin reached history"))
					const origin = timing === "queued-default" ? {} : { originTask: task }
					const acting = (
						operation === "delegate"
							? provider.delegateParentAndOpenChild({
									parentTaskId: task.taskId,
									message: "old approval",
									initialTodos: [],
									mode: "code",
									...origin,
								})
							: provider.reopenParentFromDelegation({
									parentTaskId: "parent",
									childTaskId: task.taskId,
									completionResultSummary: "old result",
									...origin,
								})
					).catch((error: unknown) => error)
					try {
						release()
						const replacement = await replacing
						expect(replacement).not.toBe(task)
						expect(replacement.taskId).toBe(task.taskId)
						expect(await acting).toMatchObject({ message: expect.stringContaining("no longer current") })
						expect(read).not.toHaveBeenCalled()
						expect(provider.getCurrentTask()).toBe(replacement)
					} finally {
						release()
						await Promise.allSettled([replacing, acting])
						read.mockRestore()
					}
				},
			)

			it.each(["unchanged", "replacement", "same-id"] as const)(
				"checks cancellation ownership inside admission (%s)",
				async (outcome) => {
					const { task } = await setupIncumbent()
					Object.assign(task, {
						instanceId: "cancel-original",
						setAbortReason: vi.fn(),
						cancelCurrentRequest: vi.fn(),
						requestAbandon: vi.fn(),
						abortTask: vi.fn().mockResolvedValue(undefined),
					})
					await vi.waitFor(() => expect(provider["taskHistoryStoreInitialized"]).toBe(true))
					provider.taskHistoryStore["cache"].set(task.taskId, {
						id: task.taskId,
						number: 1,
						ts: 1,
						task: "original",
						tokensIn: 0,
						tokensOut: 0,
						totalCost: 0,
					})
					let release = () => {}
					let entered = () => {}
					const blocked = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					if (outcome !== "unchanged")
						vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
							entered()
							await blocked
							return []
						})
					const creating =
						outcome === "unchanged"
							? undefined
							: provider.createTask("replacement", undefined, undefined, {
									taskId: outcome === "same-id" ? task.taskId : "cancel-replacement",
									startTask: false,
								})
					if (creating) await started
					const admission = vi.spyOn(ClineProvider["taskAdmissions"], "set")
					const cancelling = provider.cancelTask()
					try {
						await vi.waitFor(() => expect(admission).toHaveBeenCalled())
						expect(task.abortTask).toHaveBeenCalled()
						release()
						const replacement = await creating
						await cancelling
						if (replacement) expect(provider.getCurrentTask()).toBe(replacement)
						else {
							expect(provider.getCurrentTask()?.taskId).toBe(task.taskId)
							expect(provider.getCurrentTask()).not.toBe(task)
						}
					} finally {
						release()
						await Promise.allSettled([creating, cancelling])
						admission.mockRestore()
					}
				},
			)

			it.each(
				["self", "peer"].flatMap((owner) =>
					[false, true].map((lateConfirmation) => ({ owner, lateConfirmation })),
				),
			)(
				"keeps a confirmed reset after $owner admission (late confirmation: $lateConfirmation)",
				async ({ owner, lateConfirmation }) => {
					await setupIncumbent()
					const { CloudService } = await import("@roo-code/cloud")
					const cloud = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
					const peer =
						owner === "peer"
							? new ClineProvider(
									mockContext,
									mockOutputChannel,
									"editor",
									provider.contextProxy,
									new WebviewFocusTracker(),
								)
							: provider
					if (peer !== provider) vi.spyOn(peer, "postStateToWebview").mockResolvedValue(undefined)
					let release = () => {}
					let entered = () => {}
					const blocked = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					vi.spyOn(peer.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
						entered()
						await blocked
						return []
					})
					const creating = peer.createTask("earlier", undefined, undefined, { startTask: false })
					const reset = vi.spyOn(provider.contextProxy, "resetAllState")
					let confirm = () => {}
					const answer = new Promise<string>((resolve) => {
						confirm = () => resolve(t("common:answers.yes"))
					})
					let resetting: Promise<unknown> | undefined
					let closing: Promise<void> | undefined
					let rejected: Promise<unknown> | undefined
					try {
						await started
						vi.mocked(vscode.window.showInformationMessage).mockReturnValueOnce(answer as never)
						resetting = provider.resetState().catch((error: unknown) => error)
						if (!lateConfirmation) confirm()
						await flushMacrotasks()
						expect(reset).not.toHaveBeenCalled()
						closing = provider.dispose()
						rejected = provider
							.createTask("too late", undefined, undefined, { startTask: false })
							.catch((error: unknown) => error)
						release()
						await creating
						if (lateConfirmation) {
							await closing
							confirm()
						}
						expect(await resetting).toBeUndefined()
						expect(reset).toHaveBeenCalledOnce()
						expect(provider.contextProxy.getProviderSettings().apiKey).toBeUndefined()
						expect(await rejected).toEqual(
							expect.objectContaining({ message: "Task provider is disposed" }),
						)
						await closing
						expect(peer.getCurrentTask()).toBeUndefined()
					} finally {
						release()
						confirm()
						await Promise.allSettled([
							creating,
							...(resetting ? [resetting] : []),
							...(closing ? [closing] : []),
							...(rejected ? [rejected] : []),
						])
						await provider.dispose()
						if (peer !== provider) await peer.dispose()
						cloud.mockRestore()
					}
				},
			)

			it("accepts the current child before reading its parent", async () => {
				const { task } = await setupIncumbent()
				const read = vi
					.spyOn(provider, "getTaskWithId")
					.mockRejectedValueOnce(new Error("parent read boundary"))
				await expect(
					provider.reopenParentFromDelegation({
						parentTaskId: "accepted-parent",
						childTaskId: task.taskId,
						originTask: task,
						completionResultSummary: "done",
					}),
				).rejects.toThrow("parent read boundary")
				expect(read).toHaveBeenCalledExactlyOnceWith("accepted-parent")
			})

			it.each(["tool", "replay"] as const)(
				"keeps the saved completion when navigation wins against %s return",
				async (caller) => {
					const { task: child } = await setupIncumbent()
					const { CloudService } = await import("@roo-code/cloud")
					const cloud = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
					const { Task: RealTask } =
						await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
					const { attemptCompletionTool } = await import("../../tools/AttemptCompletionTool")
					const { AskIgnoredError } = await import("../../task/AskIgnoredError")
					const action = {
						kind: "finish_subtask" as const,
						actionId: "saved-completion",
						approvalText: "Finish child",
						parentTaskId: "completion-parent",
						result: "Saved result",
					}
					Object.assign(child, {
						parentTaskId: action.parentTaskId,
						pendingAction: action,
						providerRef: { deref: () => provider },
						ask: vi.fn().mockResolvedValue({ response: "yesButtonClicked" }),
						waitForCurrentAssistantMessagePersistence: vi.fn().mockResolvedValue(true),
						clearPendingActionAfterDurableResult:
							RealTask.prototype["clearPendingActionAfterDurableResult"].bind(child),
					})
					await provider.taskHistoryStore.initialized
					const history = { number: 1, ts: 1, task: "completion", tokensIn: 0, tokensOut: 0, totalCost: 0 }
					provider.taskHistoryStore["cache"].set(action.parentTaskId, {
						...history,
						id: action.parentTaskId,
						status: "delegated",
						awaitingChildId: child.taskId,
						delegatedToId: child.taskId,
					})
					provider.taskHistoryStore["cache"].set(child.taskId, {
						...history,
						id: child.taskId,
						status: "active",
						parentTaskId: action.parentTaskId,
						pendingAction: action,
					})
					let release = () => {}
					let entered = () => {}
					const gate = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					vi.spyOn(provider.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
						entered()
						await gate
						return []
					})
					const clear = vi.spyOn(provider, "clearPendingTaskAction")
					const reopen = vi.spyOn(provider, "reopenParentFromDelegation")
					const navigating = provider.createTask("navigation", undefined, undefined, {
						taskId: "completion-navigation",
						startTask: false,
					})
					let returning: Promise<unknown> | undefined
					try {
						await started
						returning = (
							caller === "tool"
								? attemptCompletionTool["delegateToParent"](
										child,
										action.result,
										provider,
										action.actionId,
										async () => true,
										vi.fn(),
									)
								: RealTask.prototype["resumePendingTaskAction"].call(child, action)
						).catch((error: unknown) => error)
						await flushMacrotasks()
						expect(reopen).toHaveBeenCalledOnce()
						expect(provider.getCurrentTask()).toBe(child)
						release()
						const root = await navigating
						const result = await returning
						expect(clear).not.toHaveBeenCalled()
						expect(result).toBeInstanceOf(AskIgnoredError)
						expect(provider.taskHistoryStore.get(child.taskId)?.pendingAction).toEqual(action)
						expect(provider.taskHistoryStore.get(action.parentTaskId)?.awaitingChildId).toBe(child.taskId)
						expect(provider.getCurrentTask()).toBe(root)
					} finally {
						release()
						await Promise.allSettled([navigating, ...(returning ? [returning] : [])])
						cloud.mockRestore()
					}
				},
			)

			it.each(["resolve", "reject"] as const)(
				"drains a captured task removed by queued reset (%s)",
				async (outcome) => {
					const { task } = await setupIncumbent()
					const { CloudService } = await import("@roo-code/cloud")
					const cloud = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
					const peer = new ClineProvider(
						mockContext,
						mockOutputChannel,
						"editor",
						provider.contextProxy,
						new WebviewFocusTracker(),
					)
					vi.spyOn(peer, "postStateToWebview").mockResolvedValue(undefined)
					let release = () => {}
					let entered = () => {}
					let finishCleanup = () => {}
					let failCleanup = (_error: Error) => {}
					const gate = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					const cleanup = new Promise<void>((resolve, reject) => {
						finishCleanup = resolve
						failCleanup = reject
					})
					task.dispose = vi.fn<Task["dispose"]>(() => cleanup)
					task.abortTask = vi.fn<Task["abortTask"]>(async () => {
						void task.dispose().catch(() => {})
					})
					vi.spyOn(peer.customModesManager, "getCustomModes").mockImplementationOnce(async () => {
						entered()
						await gate
						return []
					})
					const creating = peer.createTask("earlier", undefined, undefined, {
						taskId: "drain-peer",
						startTask: false,
					})
					const teardown = vi.spyOn(provider.customModesManager, "dispose")
					let resetting: Promise<void> | undefined
					let closing: Promise<void> | undefined
					let settled = false
					try {
						await started
						vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
							t("common:answers.yes") as never,
						)
						resetting = peer.resetState()
						await flushMacrotasks()
						closing = provider.dispose().finally(() => {
							settled = true
						})
						release()
						await creating
						await resetting
						await flushMacrotasks()
						expect(provider.getCurrentTask()).toBeUndefined()
						expect(settled).toBe(false)
						expect(teardown).not.toHaveBeenCalled()
						if (outcome === "reject") failCleanup(new Error("cleanup failed"))
						else finishCleanup()
						await closing
						expect(teardown).toHaveBeenCalledOnce()
					} finally {
						release()
						finishCleanup()
						await Promise.allSettled([
							creating,
							...(resetting ? [resetting] : []),
							...(closing ? [closing] : []),
						])
						await provider.dispose()
						await peer.dispose()
						cloud.mockRestore()
					}
				},
			)

			it("requests abort in every view before waiting for the first eviction", async () => {
				const { CloudService } = await import("@roo-code/cloud")
				const cloud = vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
				const { Task: RealTask } = await vi.importActual<typeof import("../../task/Task")>("../../task/Task")
				function makeRealTask(options: TaskOptions) {
					return new RealTask(options)
				}
				vi.mocked(Task).mockImplementationOnce(makeRealTask).mockImplementationOnce(makeRealTask)
				const { task: first } = await setupIncumbent()
				const peer = new ClineProvider(
					mockContext,
					mockOutputChannel,
					"editor",
					provider.contextProxy,
					new WebviewFocusTracker(),
				)
				vi.spyOn(peer, "postStateToWebview").mockResolvedValue(undefined)
				const later = await peer.createTask("later", undefined, undefined, {
					taskId: "later-reset-task",
					startTask: false,
				})
				let release = () => {}
				let entered = () => {}
				const gate = new Promise<void>((resolve) => {
					release = resolve
				})
				const started = new Promise<void>((resolve) => {
					entered = resolve
				})
				const abort = vi.spyOn(first, "abortTask").mockImplementation(async () => {
					entered()
					await gate
				})
				vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)
				const resetting = peer.resetState()
				try {
					await started
					expect(later.abort).toBe(true)
					expect(later.abandoned).toBe(true)
					expect(peer.getCurrentTask()).toBe(later)
					release()
					await resetting
					expect(peer.getCurrentTask()).toBeUndefined()
				} finally {
					release()
					await Promise.allSettled([resetting])
					abort.mockRestore()
					await first.dispose()
					await later.dispose()
					await peer.dispose()
					cloud.mockRestore()
				}
			})

			it.each([false, true])("resets matching views (interruption failure: %s)", async (failure) => {
				await setupIncumbent()
				const { CloudService } = await import("@roo-code/cloud")
				vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
				const peer = new ClineProvider(
					mockContext,
					mockOutputChannel,
					"editor",
					provider.contextProxy,
					new WebviewFocusTracker(),
				)
				const foreignContext = { ...mockContext, globalStorageUri: makeUri("/test/other-context") }
				const foreignProxy = new ContextProxy(foreignContext)
				await foreignProxy.initialize()
				const foreign = new ClineProvider(
					foreignContext,
					mockOutputChannel,
					"editor",
					foreignProxy,
					new WebviewFocusTracker(),
				)
				vi.spyOn(peer, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(foreign, "postStateToWebview").mockResolvedValue(undefined)
				const previousWrite = vi.mocked(safeWriteJson).getMockImplementation()
				try {
					const peerTask = await peer.createTask("peer", undefined, undefined, {
						taskId: "peer-loaded",
						startTask: false,
					})
					const foreignTask = await foreign.createTask("foreign", undefined, undefined, {
						taskId: "foreign-loaded",
						startTask: false,
					})
					await peer.taskHistoryStore.initialized
					const history = {
						number: 1,
						ts: 1,
						task: "delegation",
						tokensIn: 0,
						tokensOut: 0,
						totalCost: 0,
					}
					peer.taskHistoryStore["cache"].set("peer-parent", {
						...history,
						id: "peer-parent",
						status: "delegated",
						awaitingChildId: peerTask.taskId,
						delegatedToId: peerTask.taskId,
					})
					peer.taskHistoryStore["cache"].set(peerTask.taskId, {
						...history,
						id: peerTask.taskId,
						status: "active",
						parentTaskId: "peer-parent",
					})
					peer["localModeConfigIds"].set("code", "old-peer-profile")
					peer["initialModeConfigIds"] = Promise.resolve({ code: "old-peer-profile" })
					foreign["localModeConfigIds"].set("code", "foreign-profile")
					foreign["initialModeConfigIds"] = Promise.resolve({ code: "foreign-profile" })
					const recapture = vi.spyOn(peer.providerSettingsManager, "getModeConfigIds").mockResolvedValue({})
					const cachedModes = [{ slug: "old-mode", name: "Old mode", roleDefinition: "Old role", groups: [] }]
					for (const view of [peer, foreign]) {
						view.customModesManager["cachedModes"] = cachedModes
						view.customModesManager["cachedAt"] = Date.now()
					}
					// Keep real cache reads. Only the file-loading boundary returns the reset contents.
					peer.customModesManager["loadModesFromFile"] = vi.fn(async () => [])
					expect(await peer.customModesManager.getCustomModes()).toEqual(cachedModes)
					vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
						t("common:answers.yes") as never,
					)
					if (failure) {
						vi.mocked(safeWriteJson).mockImplementation(async (...args) => {
							const data: unknown = args[1]
							if (
								data &&
								typeof data === "object" &&
								"id" in data &&
								data.id === peerTask.taskId &&
								"status" in data &&
								data.status === "interrupted"
							) {
								throw new Error("history write failed")
							}
							await previousWrite?.(...args)
						})
						vi.mocked(vscode.window.showErrorMessage).mockReturnValueOnce(new Promise<undefined>(() => {}))
					}
					await provider.resetState()
					expect(provider.getCurrentTask()).toBeUndefined()
					expect(peer.getCurrentTask()).toBeUndefined()
					expect(peer.taskHistoryStore.get(peerTask.taskId)).toMatchObject({
						status: failure ? "active" : "interrupted",
						parentTaskId: "peer-parent",
					})
					expect(peer.taskHistoryStore.get("peer-parent")).toMatchObject({
						status: "delegated",
						awaitingChildId: peerTask.taskId,
					})
					if (failure)
						expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(
							"A child task stopped. Its saved status could not update. Reopen it to finish or cancel it.",
						)
					else
						expect(vscode.window.showErrorMessage).not.toHaveBeenCalledWith(
							"A child task stopped. Its saved status could not update. Reopen it to finish or cancel it.",
						)
					expect(foreign.getCurrentTask()).toBe(foreignTask)
					expect(foreignTask.requestAbort).not.toHaveBeenCalled()
					expect(peer.postStateToWebview).toHaveBeenCalled()
					expect(foreign.postStateToWebview).not.toHaveBeenCalled()
					expect(peer["localModeConfigIds"].size).toBe(0)
					expect(recapture).toHaveBeenCalledOnce()
					expect(await peer["initialModeConfigIds"]).toEqual({})
					expect(peer.customModesManager["cachedModes"]).toBeNull()
					expect(await peer.customModesManager.getCustomModes()).toEqual([])
					expect(foreign["localModeConfigIds"].get("code")).toBe("foreign-profile")
					expect(await foreign["initialModeConfigIds"]).toEqual({ code: "foreign-profile" })
					expect(await foreign.customModesManager.getCustomModes()).toEqual(cachedModes)
				} finally {
					if (failure) {
						vi.mocked(safeWriteJson).mockReset()
						if (previousWrite) vi.mocked(safeWriteJson).mockImplementation(previousWrite)
					}
					await peer.dispose()
					await foreign.dispose()
				}
			})

			it("releases reset admission before a pending cleanup error message", async () => {
				await setupIncumbent()
				const { CloudService } = await import("@roo-code/cloud")
				vi.spyOn(CloudService, "hasInstance").mockReturnValue(false)
				vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)
				vi.spyOn(provider.providerSettingsManager, "resetAllConfigs").mockRejectedValueOnce(
					new ProviderSettingsResetCleanupError(new Error("cleanup failed")),
				)
				let release = () => {}
				const message = new Promise<undefined>((resolve) => {
					release = () => resolve(undefined)
				})
				vi.mocked(vscode.window.showErrorMessage).mockReturnValueOnce(message)
				const resetting = provider.resetState()
				try {
					await vi.waitFor(() => expect(vscode.window.showErrorMessage).toHaveBeenCalled())
					const task = await provider.createTask("after reset", undefined, undefined, {
						taskId: "after-reset",
						startTask: false,
					})
					expect(provider.getCurrentTask()).toBe(task)
					expect(vi.mocked(Task).mock.calls.at(-1)?.[0].apiConfiguration.apiKey).toBeUndefined()
				} finally {
					release()
					await resetting
				}
			})

			it("rejects delegation when the parent is cancelled during flush", async () => {
				const { task: parent } = await setupIncumbent()
				parent.getTaskMode = vi.fn().mockResolvedValue("code")
				parent.getTaskApiConfigName = vi.fn().mockResolvedValue("original")
				vi.spyOn(provider.taskHistoryStore, "invalidate").mockResolvedValue(undefined)
				let release = () => {}
				let entered = () => {}
				const blocked = new Promise<boolean>((resolve) => {
					release = () => resolve(true)
				})
				const flushing = new Promise<void>((resolve) => {
					entered = resolve
				})
				parent.flushPendingToolResultsToHistory = vi.fn(async () => {
					entered()
					return blocked
				})
				const remove = vi.spyOn(provider, "removeClineFromStack")
				const constructors = vi.mocked(Task).mock.calls.length
				const delegation = provider.delegateParentAndOpenChild({
					parentTaskId: parent.taskId,
					message: "child",
					initialTodos: [],
					mode: "code",
				})
				try {
					await flushing
					Object.defineProperty(parent, "abort", { get: () => true, configurable: true })
					release()
					await expect(delegation).rejects.toThrow("Delegating task is no longer current")
					expect(remove).not.toHaveBeenCalled()
					expect(Task).toHaveBeenCalledTimes(constructors)
					expect(provider.getCurrentTask()).toBe(parent)
				} finally {
					release()
					await Promise.allSettled([delegation])
				}
			})

			it.each(["return", "rollback", "stale-return"] as const)(
				"installs delegated history without queue reentry (%s)",
				async (outcome) => {
					await replaceProviderSettings(
						provider.contextProxy,
						{ apiProvider: providerIdentifiers.anthropic },
						"original",
					)
					vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
					const parent = await provider.createTask("parent", undefined, undefined, {
						taskId: "admission-parent",
						startTask: false,
					})
					parent.apiConfiguration = { apiProvider: providerIdentifiers.anthropic }
					parent.getTaskMode = vi.fn().mockResolvedValue("code")
					parent.getTaskApiConfigName = vi.fn().mockResolvedValue("original")
					parent.flushPendingToolResultsToHistory = vi.fn().mockResolvedValue(true)
					const parentHistory: HistoryItem = {
						id: parent.taskId,
						number: 1,
						ts: 1,
						task: "parent",
						status: "active",
						tokensIn: 0,
						tokensOut: 0,
						totalCost: 0,
					}
					const store = provider.taskHistoryStore
					await vi.waitFor(() => expect(provider["taskHistoryStoreInitialized"]).toBe(true))
					store["cache"].set(parent.taskId, parentHistory)
					vi.spyOn(store, "invalidate").mockResolvedValue(undefined)
					vi.mocked(fsPromises.readFile).mockResolvedValue("[]")
					// Task startup is the external boundary; provider installation and history reducers stay real.
					const child = new Task({ ...defaultTaskOptions, taskId: "admission-child", parentTask: parent })
					Object.assign(child, {
						parentTask: parent,
						apiConfiguration: parent.apiConfiguration,
						run: vi.fn().mockResolvedValue(undefined),
					})
					vi.mocked(Task).mockImplementationOnce(function () {
						return child
					})
					const publicHistory = vi
						.spyOn(provider, "createTaskWithHistoryItem")
						.mockRejectedValue(new Error("Nested history publication must use its private body"))
					const createTask = provider.createTask.bind(provider)
					vi.spyOn(provider, "createTask").mockImplementation((...args) => {
						if (args[2])
							return Promise.reject(new Error("Nested child publication must use its private body"))
						return createTask(...args)
					})
					if (outcome === "rollback")
						vi.spyOn(store, "atomicReadAndUpdate").mockRejectedValueOnce(new Error("parent store failed"))
					const delegation = provider.delegateParentAndOpenChild({
						parentTaskId: parent.taskId,
						originTask: parent,
						message: "child",
						initialTodos: [],
						mode: "code",
					})
					if (outcome === "rollback") {
						await expect(delegation).rejects.toThrow("parent store failed")
						expect(provider.getCurrentTask()?.taskId).toBe(parent.taskId)
						expect(vi.mocked(Task).mock.calls.at(-1)?.[0].historyItem?.id).toBe(parent.taskId)
					} else {
						await expect(delegation).resolves.toBe(child)
						expect(provider.getCurrentTask()).toBe(child)
						store["cache"].set(child.taskId, {
							...parentHistory,
							id: child.taskId,
							parentTaskId: parent.taskId,
						})
						await flushMacrotasks()
						if (outcome === "stale-return")
							await provider.createTask("new root", undefined, undefined, {
								taskId: "intervening-root",
								startTask: false,
							})
						let releaseRead = () => {}
						let readEntered = () => {}
						const readStarted = new Promise<void>((resolve) => {
							readEntered = resolve
						})
						const readGate = new Promise<void>((resolve) => {
							releaseRead = resolve
						})
						if (outcome === "return")
							vi.mocked(fsPromises.readFile).mockImplementationOnce(async () => {
								readEntered()
								await readGate
								return "[]"
							})
						const returning = provider.reopenParentFromDelegation({
							parentTaskId: parent.taskId,
							childTaskId: child.taskId,
							originTask: child,
							completionResultSummary: "done",
						})
						let following: Promise<Task> | undefined
						try {
							if (outcome === "return") {
								await readStarted
								const constructors = vi.mocked(Task).mock.calls.length
								following = provider.createTask("following root", undefined, undefined, {
									taskId: "following-root",
									startTask: false,
								})
								await flushMacrotasks()
								expect(Task).toHaveBeenCalledTimes(constructors)
								expect(provider.getCurrentTask()).toBe(child)
							}
						} finally {
							releaseRead()
						}
						if (outcome === "return") await expect(returning).resolves.toBe(true)
						else await expect(returning).rejects.toThrow("Completing task is no longer current")
						if (following) {
							await following
							expect(provider.getCurrentTask()?.taskId).toBe("following-root")
							expect(
								vi
									.mocked(Task)
									.mock.calls.some(([options]) => options.historyItem?.id === parent.taskId),
							).toBe(true)
						} else expect(provider.getCurrentTask()?.taskId).toBe("intervening-root")
					}
					expect(publicHistory).not.toHaveBeenCalled()
				},
			)

			it.each([false, true])(
				"uses the updated organization policy after handoff (restricted: %s)",
				async (restricted) => {
					await setupIncumbent()
					const { OrganizationAllowListViolationError } = await import("../../../utils/errors")
					let allowList = ORGANIZATION_ALLOW_ALL
					const fresh = { allowAll: !restricted, providers: {} }
					const { CloudService } = await import("@roo-code/cloud")
					Object.assign(CloudService.instance, { getAllowList: cloudGetAllowList })
					cloudGetAllowList.mockImplementation(async () => allowList)
					const setValues = provider.setValues.bind(provider)
					const settingsSpy = vi.spyOn(provider, "setValues").mockImplementation(async (settings) => {
						await setValues(settings)
						if (settings.mcpEnabled === false) allowList = fresh
					})
					const constructors = vi.mocked(Task).mock.calls.length
					try {
						const creating = provider.createTask(
							"replacement",
							undefined,
							undefined,
							{ startTask: false },
							{ currentApiConfigName: "selected", mcpEnabled: false },
						)
						if (restricted) {
							await expect(creating).rejects.toBeInstanceOf(OrganizationAllowListViolationError)
							expect(provider.getCurrentTask()).toBeUndefined()
							expect(Task).toHaveBeenCalledTimes(constructors)
						} else {
							const replacement = await creating
							expect(provider.getCurrentTask()).toBe(replacement)
							expect(Task).toHaveBeenCalledTimes(constructors + 1)
						}
						expect(allowList).toBe(fresh)
					} finally {
						cloudGetAllowList.mockResolvedValue(ORGANIZATION_ALLOW_ALL)
						settingsSpy.mockRestore()
					}
				},
			)

			it("keeps the old shared mode mapping during new-task preparation", async () => {
				await setupIncumbent()
				const mapping = vi.spyOn(provider, "setModeConfig")
				await provider.createTask(
					"replacement",
					undefined,
					undefined,
					{ startTask: false },
					{
						currentApiConfigName: "selected",
						mode: "architect",
					},
				)
				expect(mapping).not.toHaveBeenCalled()
				expect(provider.contextProxy.getValue("mode")).toBe("architect")
			})

			it.each([false, true])("validates custom modes before handoff (valid: %s)", async (valid) => {
				const { task } = await setupIncumbent()
				const before = provider.contextProxy.getProviderSettings()
				const mode = {
					slug: valid ? "review-mode" : "",
					name: "Review",
					roleDefinition: "Review code",
					groups: [],
				}
				const update = vi.spyOn(provider.customModesManager, "updateCustomMode").mockResolvedValue(undefined)
				const eviction = vi.spyOn(provider, "evictCurrentTask")
				const constructors = vi.mocked(Task).mock.calls.length
				const creating = provider.createTask(
					"replacement",
					undefined,
					undefined,
					{ startTask: false },
					{ apiKey: "changed-key", customModes: [mode] },
				)
				if (valid) {
					const replacement = await creating
					expect(provider.getCurrentTask()).toBe(replacement)
					expect(eviction).toHaveBeenCalledTimes(1)
					expect(update).toHaveBeenCalledExactlyOnceWith(mode.slug, mode)
				} else {
					await expect(creating).rejects.toBeInstanceOf(ZodError)
					expect(provider.contextProxy.getProviderSettings()).toEqual(before)
					expect(provider.getCurrentTask()).toBe(task)
					expect(eviction).not.toHaveBeenCalled()
					expect(update).not.toHaveBeenCalled()
					expect(Task).toHaveBeenCalledTimes(constructors)
				}
			})

			it.each(["eviction", "settings"] as const)("stops replacement when %s rejects", async (boundary) => {
				const { task } = await setupIncumbent()
				await provider.contextProxy.setValue("allowedCommands", ["old"])
				const config = makeWorkspaceConfiguration({ allowedCommands: ["old"] })
				vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
				const cause = new Error("handoff unavailable")
				if (boundary === "eviction") vi.spyOn(provider, "evictCurrentTask").mockRejectedValueOnce(cause)
				else {
					const write = provider.setValues.bind(provider)
					vi.spyOn(provider, "setValues").mockImplementation(async (values) => {
						if ("allowedCommands" in values) throw cause
						await write(values)
					})
				}
				const constructors = vi.mocked(Task).mock.calls.length
				await expect(
					provider.createTask(
						"replacement",
						undefined,
						undefined,
						{ startTask: false },
						{
							currentApiConfigName: "selected",
							allowedCommands: ["new"],
						},
					),
				).rejects.toBe(cause)
				expect(Task).toHaveBeenCalledTimes(constructors)
				expect(config.update).not.toHaveBeenCalled()
				expect(provider.contextProxy.getValue("allowedCommands")).toEqual(["old"])
				expect(provider.getCurrentTask()).toBe(boundary === "eviction" ? task : undefined)
				const recovered = await provider.createTask("retry", undefined, undefined, { startTask: false })
				expect(provider.getCurrentTask()).toBe(recovered)
			})

			it("keeps replacement command policy out of live settings until eviction completes", async () => {
				const { task } = await setupIncumbent()
				const mode = { slug: "review-mode", name: "Review", roleDefinition: "Review code", groups: [] }
				const modes = vi.spyOn(provider.customModesManager, "updateCustomMode").mockResolvedValue(undefined)
				await provider.contextProxy.setValues({
					customModes: [],
					experiments: { parallelToolExecution: false },
					mcpEnabled: false,
					diffFuzzyThreshold: 0.5,
					disabledTools: ["read_file"],
					allowedMaxRequests: 5,
					allowedMaxCost: 5,
					enableCheckpoints: true,
					autoApprovalEnabled: false,
					alwaysAllowExecute: false,
					allowedCommands: ["old"],
					deniedCommands: ["blocked"],
					commandExecutionTimeout: 10,
				})
				const config = makeWorkspaceConfiguration({
					allowedCommands: ["old"],
					deniedCommands: ["blocked"],
					commandExecutionTimeout: 10,
				})
				vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
				let release = () => {}
				let entered = () => {}
				const blocked = new Promise<void>((resolve) => {
					release = resolve
				})
				const started = new Promise<void>((resolve) => {
					entered = resolve
				})
				const evict = provider.evictCurrentTask.bind(provider)
				vi.spyOn(provider, "evictCurrentTask").mockImplementationOnce(async () => {
					entered()
					await blocked
					await evict()
				})
				const creating = provider.createTask(
					"replacement",
					undefined,
					undefined,
					{ startTask: false },
					{
						currentApiConfigName: "selected",
						customModes: [mode],
						experiments: { parallelToolExecution: true },
						mcpEnabled: true,
						diffFuzzyThreshold: 0.9,
						disabledTools: ["execute_command"],
						allowedMaxRequests: 1,
						allowedMaxCost: 1,
						enableCheckpoints: false,
						checkpointTimeout: 30,
						autoApprovalEnabled: true,
						alwaysAllowExecute: true,
						allowedCommands: ["new"],
						deniedCommands: [],
						commandExecutionTimeout: 30,
					},
				)
				try {
					await started
					expect(provider.contextProxy.getValue("autoApprovalEnabled")).toBe(false)
					expect(provider.contextProxy.getValue("alwaysAllowExecute")).toBe(false)
					expect(provider.contextProxy.getValue("disabledTools")).toEqual(["read_file"])
					expect(provider.contextProxy.getValue("allowedMaxRequests")).toBe(5)
					expect(provider.contextProxy.getValue("allowedMaxCost")).toBe(5)
					expect(provider.getCurrentTask()).toBe(task)
					expect(provider.contextProxy.getValue("allowedCommands")).toEqual(["old"])
					expect(provider.contextProxy.getValue("deniedCommands")).toEqual(["blocked"])
					expect(provider.contextProxy.getValue("commandExecutionTimeout")).toBe(10)
					expect(config.get("allowedCommands")).toEqual(["old"])
					expect(modes).not.toHaveBeenCalled()
					expect(provider.contextProxy.getValue("customModes")).toEqual([])
					expect(provider.contextProxy.getValue("experiments")).toEqual({ parallelToolExecution: false })
					expect(provider.contextProxy.getValue("mcpEnabled")).toBe(false)
					expect(config.update).not.toHaveBeenCalled()
					release()
					const replacement = await creating
					expect(provider.getCurrentTask()).toBe(replacement)
					expect(vi.mocked(Task).mock.calls.at(-1)?.[0]).toMatchObject({
						enableCheckpoints: false,
						checkpointTimeout: 30,
						experiments: expect.objectContaining({ parallelToolExecution: true }),
						diffFuzzyThreshold: 0.9,
					})
					expect(modes).toHaveBeenCalledExactlyOnceWith(mode.slug, mode)
					expect(provider.contextProxy.getValue("allowedCommands")).toEqual(["new"])
				} finally {
					release()
					await creating
				}
			})

			it.each(["allowedCommands", "deniedCommands", "commandExecutionTimeout"] as const)(
				"evicts without retargeting the incumbent before %s can fail",
				async (failedKey) => {
					const { task, original, update, sticky } = await setupIncumbent()
					let release = () => {}
					let entered = () => {}
					const blocked = new Promise<void>((resolve) => {
						release = resolve
					})
					const started = new Promise<void>((resolve) => {
						entered = resolve
					})
					const config = makeWorkspaceConfiguration({})
					config.update = vi.fn(async (key) => {
						if (key === failedKey) {
							entered()
							await blocked
							throw new Error("policy unavailable")
						}
					})
					vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
					const eviction = vi.spyOn(provider, "evictCurrentTask")
					const constructors = vi.mocked(Task).mock.calls.length
					const creating = provider
						.createTask(
							"new request",
							undefined,
							undefined,
							{ startTask: false },
							{
								currentApiConfigName: "selected",
								allowedCommands: ["echo"],
								deniedCommands: ["git push"],
								commandExecutionTimeout: 30,
							},
						)
						.then(
							() => undefined,
							(error: unknown) => error,
						)
					try {
						await started
						expect(provider.getCurrentTask()).toBeUndefined()
						expect(task.apiConfiguration).toEqual(original)
						expect(update).not.toHaveBeenCalled()
						expect(sticky).not.toHaveBeenCalled()
						release()
						expect(String(await creating)).toContain("Task was not created")
						expect(provider.getCurrentTask()).toBeUndefined()
						expect(eviction).toHaveBeenCalledTimes(1)
						expect(Task).toHaveBeenCalledTimes(constructors)
					} finally {
						release()
						await creating
					}
				},
			)

			it("checks task permission before evicting the incumbent", async () => {
				const { task } = await setupIncumbent()
				const { ProfileValidator } = await import("../../../shared/ProfileValidator")
				const { OrganizationAllowListViolationError } = await import("../../../utils/errors")
				vi.spyOn(ProfileValidator, "isProfileAllowed").mockReturnValueOnce(false)
				const eviction = vi.spyOn(provider, "evictCurrentTask").mockResolvedValue(undefined)
				await expect(
					provider.createTask(
						"denied request",
						undefined,
						undefined,
						{ startTask: false },
						{
							currentApiConfigName: "selected",
						},
					),
				).rejects.toBeInstanceOf(OrganizationAllowListViolationError)
				expect(eviction).not.toHaveBeenCalled()
				expect(provider.getCurrentTask()).toBe(task)
			})

			it.each(["any", "none", "match", "other"] as const)(
				"activation targets %s existing task",
				async (target) => {
					const { task, update, sticky } = await setupIncumbent()
					await provider.activateProviderProfile(
						{ name: "selected" },
						{
							expectedCurrentTaskId:
								target === "none"
									? null
									: target === "match"
										? task.taskId
										: target === "other"
											? "another-task"
											: undefined,
						},
					)
					const accepted = target === "any" || target === "match"
					expect(update).toHaveBeenCalledTimes(accepted ? 1 : 0)
					expect(sticky).toHaveBeenCalledTimes(accepted ? 1 : 0)
					if (accepted) {
						expect(task.apiConfiguration.apiKey).toBe("selected-key")
						expect(sticky).toHaveBeenCalledWith("selected")
					}
					expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("selected")
				},
			)
		})

		it.each(["allowedCommands", "deniedCommands", "commandExecutionTimeout"] as const)(
			"reports retained profile and policy effects without creating a task when %s fails",
			async (failedKey) => {
				const profile = { apiProvider: providerIdentifiers.anthropic, apiKey: "selected-key" }
				await replaceProviderSettings(
					provider.contextProxy,
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "original-key" },
					"original",
				)
				await provider.providerSettingsManager.saveConfig("selected", profile)
				const saved = new Map<string, unknown>()
				const cause = new Error("command settings unavailable")
				const config = makeWorkspaceConfiguration({})
				config.update = vi.fn(async (key, value) => {
					if (key === failedKey) throw cause
					saved.set(key, value)
				})
				vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(config)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				const creating = provider.createTask(
					"policy failure",
					undefined,
					undefined,
					{ startTask: false },
					{
						currentApiConfigName: "selected",
						allowedCommands: ["echo"],
						deniedCommands: ["git push"],
						commandExecutionTimeout: 30,
					},
				)
				await expect(creating).rejects.toMatchObject({
					cause,
					message: expect.stringContaining("Task was not created"),
				})
				expect(provider.getCurrentTask()).toBeUndefined()
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("selected")
				expect(provider.contextProxy.getProviderSettings()).toMatchObject(profile)
				const writes = [
					["allowedCommands", ["echo"]],
					["deniedCommands", ["git push"]],
					["commandExecutionTimeout", 30],
				] as const
				expect([...saved]).toEqual(
					writes.slice(
						0,
						writes.findIndex(([key]) => key === failedKey),
					),
				)
			},
		)

		describe("handleZooCodeCallback", () => {
			it.each([false, true])("notifies without profile I/O (existing preset: %s)", async (existing) => {
				const manager = provider.providerSettingsManager
				if (existing) await manager.saveConfig("Zoo Gateway", { apiProvider: providerIdentifiers.zooPass })
				const list = vi.spyOn(manager, "listConfig")
				const save = vi.spyOn(manager, "saveConfig")
				const read = vi.spyOn(provider.contextProxy, "getProviderSettings")
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
				await provider.handleZooCodeCallback()
				expect(list).not.toHaveBeenCalled()
				expect(save).not.toHaveBeenCalled()
				expect(read).not.toHaveBeenCalled()
				expect(post).toHaveBeenCalledWith({ type: "zooGatewayCredentialsReady" })
			})

			it.each([true, false])(
				"leaves existing profile and task state alone when active storage is available: %s",
				async (available) => {
					const manager = provider.providerSettingsManager
					const profile = {
						apiProvider: providerIdentifiers.zooGateway,
						zooGatewayModelId: "saved-model",
						zooGatewayBaseUrl: "https://previous.example/api/gateway/v1",
						zooSessionToken: "legacy-token",
					}
					await manager.saveConfig("Gateway", profile)
					await replaceProviderSettings(
						provider.contextProxy,
						{ ...profile, zooGatewayModelId: "active-model" },
						"Gateway",
					)
					const saved = await manager.getProfile({ name: "Gateway" })
					const active = provider.contextProxy.getProviderSettings()
					provider.contextProxy["canPatchProviderSettings"] = available
					const readActive = vi.spyOn(provider.contextProxy, "getProviderSettings")
					const task = vi.spyOn(provider, "getCurrentTask")
					const save = vi.spyOn(manager, "saveConfig")
					const activate = vi.spyOn(provider, "upsertProviderProfile")
					const queue = provider["providerProfileMutationQueue"]
					vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
					const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
					await provider.handleZooCodeCallback()
					expect(save).not.toHaveBeenCalled()
					expect(activate).not.toHaveBeenCalled()
					expect(readActive).not.toHaveBeenCalled()
					expect(task).not.toHaveBeenCalled()
					expect(provider["providerProfileMutationQueue"]).toBe(queue)
					expect(await manager.getProfile({ name: "Gateway" })).toEqual(saved)
					expect(provider.contextProxy.getProviderSettings()).toEqual(active)
					expect(post).toHaveBeenCalledWith({ type: "zooGatewayCredentialsReady" })
				},
			)
		})

		it("skips profile sync when signed out", async () => {
			const { getCachedZooCodeToken } = await import("../../../services/zoo-code-auth")
			vi.mocked(getCachedZooCodeToken).mockReturnValue("")
			const list = vi.spyOn(provider.providerSettingsManager, "listConfig")
			await provider.handleZooCodeCallback()
			expect(list).not.toHaveBeenCalled()
		})

		it("publishes credentials without rewriting a current Gateway profile", async () => {
			const entry = { name: "Gateway", id: "gateway", apiProvider: providerIdentifiers.zooGateway }
			const manager = provider.providerSettingsManager
			vi.spyOn(manager, "listConfig").mockResolvedValue([entry])
			vi.spyOn(manager, "getProfile").mockResolvedValue({
				...entry,
			})
			const save = vi.spyOn(manager, "saveConfig")
			const post = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.handleZooCodeCallback()

			expect(save).not.toHaveBeenCalled()
			expect(post).toHaveBeenCalledWith({ type: "zooGatewayCredentialsReady" })
		})
	})
})
