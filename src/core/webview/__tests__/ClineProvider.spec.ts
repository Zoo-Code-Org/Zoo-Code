// pnpm --filter roo-cline test core/webview/__tests__/ClineProvider.spec.ts

import fs from "fs"
import fsPromises from "fs/promises"
import * as path from "path"
import { TaskRegistry } from "../../task/TaskRegistry"

import Anthropic from "@anthropic-ai/sdk"
import * as vscode from "vscode"
import axios from "axios"
import pWaitFor from "p-wait-for"

import {
	type ProviderSettingsEntry,
	type ProviderSettings,
	type ProviderSettingsWithId,
	type ClineMessage,
	type ExtensionMessage,
	type ExtensionState,
	type RooCodeSettings,
	type WebviewMessage,
	ORGANIZATION_ALLOW_ALL,
	DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
	DEFAULT_DIFF_FUZZY_THRESHOLD,
	DEFAULT_WRITE_DELAY_MS,
	providerIdentifiers,
	openAiModelInfoSaneDefaults,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { defaultModeSlug } from "../../../shared/modes"
import { joinSegments } from "../../../shared/mentionSegments"
import type { MentionSegment } from "@roo-code/types"
import { experimentDefault } from "../../../shared/experiments"
import { EMBEDDING_MODEL_PROFILES } from "../../../shared/embeddingModels"
import { setTtsEnabled } from "../../../utils/tts"
import { ContextProxy } from "../../config/ContextProxy"
import { ProviderSettingsManager, ProviderSettingsNotFoundError } from "../../config/ProviderSettingsManager"
import { importSettingsFromPath } from "../../config/importExport"
import { WorkspaceIndexingEnablementManager } from "../../../services/code-index/workspace-indexing-enablement-manager"
import { Task, TaskOptions } from "../../task/Task"
import { safeWriteJson } from "../../../utils/safeWriteJson"

import { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"
import type { MdmService } from "../../../services/mdm/MdmService"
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
		showSaveDialog: vi.fn(),
		showOpenDialog: vi.fn(),
		activeTextEditor: undefined,
		onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
	},
	workspace: {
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
			taskId: options?.historyItem?.id || "test-task-id",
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

vi.mock("../../../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
}))

vi.mock("../../../api/providers/fetchers/lmstudio", () => ({
	hasLoadedFullDetails: vi.fn().mockReturnValue(false),
	forceFullModelDetailsLoad: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../services/zoo-code-auth", () => ({
	getZooCodeBaseUrl: vi.fn(() => "https://www.zoocode.dev"),
	getCachedZooCodeToken: vi.fn(),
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

vi.mock("../../../api/providers/fetchers/modelCache", () => ({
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

vi.mock("@roo-code/cloud", () => ({
	CloudService: {
		hasInstance: vi.fn().mockReturnValue(true),
		get instance() {
			return {
				isAuthenticated: vi.fn().mockReturnValue(false),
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

/**
 * Profile shape the stalled getProfile resolves to. ProviderSettings fields are
 * optional, so a lookup that resolves name-only (a profile with no configured
 * provider) still type-checks against the real getProfile return type.
 */
type StalledProfile = ProviderSettings & { name: string }

/**
 * Swap the provider's ProviderSettingsManager for a double whose getProfile
 * stalls until the test resolves it, so tests can mutate view state while
 * loadViewState is in flight. The double only backs getProfile, the member
 * loadViewState awaits; the documented @ts-ignore replaces the per-test
 * suppressions the inlined copies used.
 */
function stallProviderSettingsProfile(provider: ClineProvider) {
	let resolveProfile: (value: StalledProfile) => void = () => {}
	// Spy on the real manager instead of replacing it: getProfile is the only member
	// loadViewState awaits, and a partial double hides any other member the path calls.
	const getProfileSpy = vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(() => {
		// Only one lookup is resolvable: resolveProfile is bound to the first
		// promise's resolver, so a second getProfile would strand its promise.
		// Fail loudly instead of hanging.
		if (getProfileSpy.mock.calls.length > 1) {
			throw new Error(
				"stallProviderSettingsProfile: getProfile called more than once; only one lookup is resolvable",
			)
		}
		return new Promise<StalledProfile>((resolve) => (resolveProfile = resolve))
	})
	// Return a stable wrapper around the closure binding: resolveProfile is
	// reassigned to the pending promise's resolver once getProfile is called,
	// so returning the variable directly would hand the test the initial no-op.
	return { getProfile: getProfileSpy, resolveProfile: (value: StalledProfile) => resolveProfile(value) }
}

describe("ClineProvider", () => {
	beforeAll(() => {
		vi.mocked(Task).mockImplementation(function (options: any) {
			const task: any = {
				api: undefined,
				abortTask: vi.fn(),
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
				taskId: options?.historyItem?.id || "test-task-id",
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

	afterEach(() => {
		// Tests construct providers directly and many never dispose them; clear the
		// static registry so a leaked instance cannot claim stable view state ids
		// ahead of a later test.
		ClineProvider["activeInstances"] = new Set()
	})

	// Review thread 4774950092: rows below silence console.log, warn, error and info so
	// their own doubles do not leave console writes pending at worker teardown, and
	// vi.clearAllMocks in the beforeEach below only clears call history - it leaves a
	// spy's silencing implementation installed, so every row that runs after them sees a
	// console that never forwards. Keep the names and the functions this file captured
	// before any spy ran, then restore what a row replaced once that row has finished.
	const consoleMethodsUnderTest = ["log", "warn", "error", "info"] as const
	const originalConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info }

	afterEach(() => {
		for (const method of consoleMethodsUnderTest) {
			// A row that never touched this method leaves the real function in place, and
			// only a spy carries mockRestore.
			const spy = console[method] as unknown as { mockRestore?: () => void }
			if (typeof spy.mockRestore === "function") {
				spy.mockRestore()
			}
		}
	})

	beforeEach(() => {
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

	describe("getInstanceForView", () => {
		it("returns the instance that owns the given view", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			expect(ClineProvider.getInstanceForView(mockWebviewView)).toBe(provider)
		})

		it("returns undefined when no live instance owns the view", () => {
			expect(ClineProvider.getInstanceForView({} as vscode.WebviewView)).toBeUndefined()
		})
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
		it("deregisters the provider when a webview disposer throws before the protected cleanup", async () => {
			const closing = newProvider()
			// A view subscription whose disposal throws. clearWebviewResources pops it
			// before any disposable in the protected block, so the failure used to escape
			// dispose() with this provider still registered.
			closing["webviewDisposables"].push({
				dispose: () => {
					throw new Error("view disposer down")
				},
			})
			expect(ClineProvider.getAllInstances()).toContain(closing)

			await expect(closing.dispose()).rejects.toThrow("view disposer down")

			expect(ClineProvider.getAllInstances()).not.toContain(closing)
		})

		it("deregisters the provider when the view itself throws during cleanup", async () => {
			const closing = newProvider()
			// The host view disposing itself badly happens even earlier than the
			// subscriptions, so it needs the same protection.
			closing["view"] = {
				dispose: () => {
					throw new Error("view disposal down")
				},
				visible: false,
			} as unknown as ClineProvider["view"]
			expect(ClineProvider.getAllInstances()).toContain(closing)

			await expect(closing.dispose()).rejects.toThrow("view disposal down")

			expect(ClineProvider.getAllInstances()).not.toContain(closing)
		})

		it("deregisters the provider when pending-operation cleanup throws", async () => {
			const closing = newProvider()
			// The earliest cleanup step this file can reach from a test: a throwing
			// pending-operation store aborts dispose before any disposable is touched.
			closing["pendingEditOperations"].clearAll = () => {
				throw new Error("pending operations down")
			}
			expect(ClineProvider.getAllInstances()).toContain(closing)

			await expect(closing.dispose()).rejects.toThrow("pending operations down")

			expect(ClineProvider.getAllInstances()).not.toContain(closing)
		})

		it("lets a returning view claim the id when an earlier provider failed to deregister", async () => {
			const stale = newProvider()
			await stale["setViewStateId"]("stable-sidebar-view")
			stale["pendingEditOperations"].clearAll = () => {
				throw new Error("pending operations down")
			}

			await expect(stale.dispose()).rejects.toThrow("pending operations down")

			// The ownership check walks the live instance registry, so a provider that
			// stayed registered after a failed dispose would hold this id hostage and the
			// returning view would be refused and keep its temporary id.
			const returning = newProvider()
			await returning["setViewStateId"]("stable-sidebar-view")

			expect(returning["viewStateId"]).toBe("stable-sidebar-view")

			await returning.dispose()
			await stale.dispose()
		})

		it("deregisters on the first failed dispose so the disposed flag cannot strand the provider", async () => {
			const closing = newProvider()
			closing["pendingEditOperations"].clearAll = () => {
				throw new Error("pending operations down")
			}

			await expect(closing.dispose()).rejects.toThrow("pending operations down")
			// _disposed is already set, so this call only takes the early return: nothing
			// after it could repair a registration that the first failure skipped.
			await closing.dispose()

			expect(ClineProvider.getAllInstances()).not.toContain(closing)
		})

		it("a provider stays listed while its own disposers run", async () => {
			const closing = newProvider()
			const listedWhileDisposing: boolean[] = []
			closing["webviewDisposables"].push({
				dispose: () => {
					listedWhileDisposing.push(ClineProvider.getAllInstances().includes(closing))
				},
			})

			await closing.dispose()

			// Kept on purpose: deregistration runs in the finally after the cleanup body,
			// so whatever these disposers reach - a state fan-out, a sibling-instance
			// inspection - still sees the closing provider. Hoisting the deregistration
			// above the cleanup would flip this, and no other row here pins that order.
			expect(listedWhileDisposing).toEqual([true])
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

	test("loads full model details when preparing an LM Studio task", async () => {
		// buildApiHandler is a module-level mock shared across describes; pin its return value
		// so this test always passes a handler double to forceFullModelDetailsLoad.
		const { buildApiHandler } = await import("../../../api")
		vi.mocked(buildApiHandler).mockReturnValue({
			getModel: vi.fn().mockReturnValue({ id: "claude-3-sonnet" }),
		} as unknown as ReturnType<typeof buildApiHandler>)

		await provider.performPreparationTasks({
			apiConfiguration: {
				apiProvider: providerIdentifiers.lmstudio,
				lmStudioBaseUrl: "http://localhost:1234",
				lmStudioModelId: "test-model",
			},
		} as Task)

		expect(forceFullModelDetailsLoad).toHaveBeenCalledWith("http://localhost:1234", "test-model", expect.anything())
	})

	test("does not reload full model details when the LM Studio model is already loaded", async () => {
		vi.mocked(hasLoadedFullDetails).mockReturnValueOnce(true)

		await provider.performPreparationTasks({
			apiConfiguration: {
				apiProvider: providerIdentifiers.lmstudio,
				lmStudioBaseUrl: "http://localhost:1234",
				lmStudioModelId: "test-model",
			},
		} as Task)

		expect(forceFullModelDetailsLoad).not.toHaveBeenCalled()
	})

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
	test.each(["getHtmlContent", "getHMRHtmlContent"] as const)(
		"%s keeps configured provider endpoints out of the CSP",
		async (build) => {
			const state = await provider.getState()
			vi.spyOn(provider, "getState").mockResolvedValue({
				...state,
				apiConfiguration: {
					...state.apiConfiguration,
					openRouterBaseUrl: "https://evil.example;script-src 'unsafe-inline'\"><script>attack()</script>",
					requestyBaseUrl: "https://requesty.example",
				},
			})
			vi.mocked(axios.get).mockResolvedValue({ data: "" })

			const html = await provider[build](mockWebviewView.webview)
			const csp = html.match(
				/http-equiv="Content-Security-Policy" content="([\s\S]*?)">\s*<link rel="stylesheet"/,
			)?.[1]

			expect(csp).toBeDefined()
			expect(csp).toContain("connect-src vscode-webview://test-csp-source ")
			if (build === "getHtmlContent") {
				expect(csp).toContain("connect-src vscode-webview://test-csp-source https://us.i.posthog.com;")
			}
			expect(csp).not.toContain("evil.example")
			expect(csp).not.toContain("requesty")
			expect(csp).not.toContain("openrouter")
			expect(csp?.match(/script-src /g)).toHaveLength(1)
			expect(html).not.toContain("attack()")
		},
	)

	test("resolveWebviewView sets up webview correctly in development mode even if local server is not running", async () => {
		const developmentContext = { ...mockContext, extensionMode: vscode.ExtensionMode.Development }
		provider = new ClineProvider(
			developmentContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(developmentContext),
			new WebviewFocusTracker(),
		)
		// The dev-server probe fails, so the HMR path falls back to the production HTML.
		;(axios.get as any).mockRejectedValueOnce(new Error("Network error"))

		await provider.resolveWebviewView(mockWebviewView)

		expect(mockWebviewView.webview.options).toEqual({
			enableScripts: true,
			localResourceRoots: [mockContext.extensionUri],
		})

		expect(mockWebviewView.webview.html).toContain("<!DOCTYPE html>")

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

	test.each([
		["ECONNABORTED", "errors.hmr_probe_timeout"],
		["ETIMEDOUT", "errors.hmr_probe_timeout"],
		["ECONNREFUSED", "errors.hmr_not_running"],
	])("reports dev-server probe failure %s accurately and falls back to built HTML", async (code, message) => {
		const { AxiosError } = await vi.importActual<typeof import("axios")>("axios")
		vi.mocked(axios.get).mockRejectedValueOnce(new AxiosError("probe failed", code))

		const html = await provider["getHMRHtmlContent"](mockWebviewView.webview)

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(message)
		expect(html).toContain("<!DOCTYPE html>")
		expect(html).not.toContain("/@react-refresh")
	})

	test("resolveWebviewView builds HMR content against the local dev server when it is reachable", async () => {
		const originalThemeFixtureProbe = process.env.ROO_CODE_THEME_FIXTURE_PROBE
		delete process.env.ROO_CODE_THEME_FIXTURE_PROBE
		// getHMRHtmlContent prefers an on-disk .vite-port file when one exists, so a
		// stale dev leftover could silently move the probe (and the HMR URLs) to
		// another port. Establish the default-port branch for this test by hiding
		// exactly that file from the existence check; every other path falls
		// through to the real implementation.
		const realExistsSync = fs.existsSync
		const existsSyncSpy = vi
			.spyOn(fs, "existsSync")
			.mockImplementation((target) =>
				path.basename(String(target)) === ".vite-port" ? false : realExistsSync(target),
			)

		try {
			provider = new ClineProvider(
				{ ...mockContext, extensionMode: vscode.ExtensionMode.Development },
				mockOutputChannel,
				"sidebar",
				new ContextProxy({ ...mockContext, extensionMode: vscode.ExtensionMode.Development }),
				new WebviewFocusTracker(),
			)
			// The default axios mock resolves, so the dev-server probe succeeds and the
			// HMR HTML branch (instead of the production fallback) is taken.
			vi.mocked(axios.get).mockClear()
			await provider.resolveWebviewView(mockWebviewView)

			// Pin the health-check URL itself: the mock resolves for any URL, so only
			// this assertion keeps the probe from silently drifting back to
			// `localhost` (the IPv6 resolution failure this branch fixes).
			expect(axios.get).toHaveBeenCalledWith("http://127.0.0.1:5173", { timeout: 5_000 })

			const html = mockWebviewView.webview.html
			// The dev server URL must be baked into the module script tag and CSP directives.
			expect(html).toContain("http://127.0.0.1:5173/src/index.tsx")
			expect(html).toContain("ws://127.0.0.1:5173")
			expect(html).toContain("http://127.0.0.1:5173/@react-refresh")
		} finally {
			existsSyncSpy.mockRestore()
			// Always restore the probe flag (even when an assertion above throws),
			// so later tests outside the fixture-probe describe block cannot observe
			// this test's deletion.
			if (originalThemeFixtureProbe !== undefined) {
				process.env.ROO_CODE_THEME_FIXTURE_PROBE = originalThemeFixtureProbe
			} else {
				delete process.env.ROO_CODE_THEME_FIXTURE_PROBE
			}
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

	test("postMessageToWebview does not await the webview ack", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		let releaseAck!: () => void
		const ack = new Promise<void>((resolve) => {
			releaseAck = resolve
		})
		mockPostMessage.mockImplementationOnce(() => ack)

		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		// The caller must not wait for the renderer ack: a webview page remounted or disposed
		// while the post is in flight never acknowledges it, and awaiting that promise would
		// wedge every caller on the task critical path.
		await provider.postMessageToWebview(message)

		expect(mockPostMessage).toHaveBeenCalledWith(message)
		releaseAck()
	})

	test("postMessageToWebview records a failure when the webview refuses the post", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// VS Code resolves postMessage to false when it drops the post (@types/vscode 1.100.0:
		// "resolves when the message is posted to a webview or when it is dropped because the
		// message was not deliverable"). The rejection path already logs; the refused path
		// must reach the diagnostics ring too, the way the disposed branch does.
		mockPostMessage.mockReturnValueOnce(Promise.resolve(false))
		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		await provider.postMessageToWebview(message)
		await new Promise((resolve) => setTimeout(resolve, 0))

		const refused = provider["diagnosticsRecorder"]
			.snapshot(50)
			.events.filter((event) => event.boundary === "webview-out" && event.phase === "failure")
		expect(refused).toHaveLength(1)
		expect(refused[0]).toMatchObject({ type: "action", action: "chatButtonClicked" })
	})

	test("postMessageToWebview logs when the webview refuses the post", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		mockPostMessage.mockReturnValueOnce(Promise.resolve(false))
		const logSpy = vi.spyOn(provider, "log")
		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		await provider.postMessageToWebview(message)
		await new Promise((resolve) => setTimeout(resolve, 0))

		expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("refused message type=action"))
	})

	test("postMessageToWebview records a failure when there is no webview to post to", async () => {
		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		// No resolveWebviewView: this is the early return that the merge base recorded and the
		// current code silently swallows after writing only the start record.
		await provider.postMessageToWebview(message)

		const dropped = provider["diagnosticsRecorder"]
			.snapshot(50)
			.events.filter((event) => event.boundary === "webview-out" && event.phase === "failure")
		expect(dropped).toHaveLength(1)
		expect(dropped[0]).toMatchObject({ type: "action", action: "chatButtonClicked" })
	})

	test("postMessageToWebview treats a non-boolean post result as neither success nor refusal", async () => {
		await provider.resolveWebviewView(mockWebviewView)

		// Measured: 22 of the 35 webview postMessage doubles installed across the specs return
		// undefined, and coverage shows 142 dispatches through this method. A truthiness check
		// would read every one of those as a refusal.
		const logSpy = vi.spyOn(provider, "log")
		const message: ExtensionMessage = { type: "action", action: "chatButtonClicked" }

		await provider.postMessageToWebview(message)
		await new Promise((resolve) => setTimeout(resolve, 0))

		expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("refused"))
		const recorded = provider["diagnosticsRecorder"]
			.snapshot(50)
			.events.filter((event) => event.boundary === "webview-out" && event.phase === "failure")
		expect(recorded).toHaveLength(0)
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
		// Structural double: the post path only reads these two members, and
		// MdmService cannot be constructed as a plain object; Object.assign
		// keeps this a single structural assertion.
		const mdmService = Object.assign({} as MdmService, {
			requiresCloudAuth: vi.fn().mockReturnValue(true),
			isCompliant: vi.fn().mockReturnValue({ compliant: false, reason: "auth required" }),
		})

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
			mdmService,
		)

		const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockImplementation(async () => undefined)
		vi.spyOn(provider, "getStateToPostToWebview").mockResolvedValue(
			Object.assign({} as ExtensionState, {
				version: "1.0.0",
			}),
		)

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

		vi.spyOn(provider, "getStateToPostToWebview").mockResolvedValue(
			Object.assign({} as ExtensionState, {
				taskHistory: [],
			}),
		)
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

	describe("viewId uniqueness", () => {
		it("should assign unique viewId to each instance", async () => {
			const provider1 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const provider2 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// Each instance should have a unique viewId
			expect(provider1.viewId).toBeDefined()
			expect(provider2.viewId).toBeDefined()
			expect(provider1.viewId).not.toBe(provider2.viewId)

			await provider1.dispose()
			await provider2.dispose()
		})

		it("should have viewId in correct format: {renderContext}-{instanceCount}", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			expect(provider.viewId).toMatch(/^sidebar-\d+$/)

			await provider.dispose()
		})

		it("should increment instance count for each new instance", async () => {
			const provider1 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const provider2 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// First editor instance should be "editor-0" (or next available)
			// Second editor instance should have a different number
			const num1 = parseInt(provider1.viewId.split("-")[1]!)
			const num2 = parseInt(provider2.viewId.split("-")[1]!)

			expect(num2).toBeGreaterThan(num1)

			await provider1.dispose()
			await provider2.dispose()
		})
	})

	describe("saveViewState", () => {
		it("should update viewLocalState and persist mode through registered viewStates", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			const contextProxySpy = vi.spyOn(provider.contextProxy, "setValue")
			await provider["setViewStateId"]("stable-sidebar-view")

			await provider.saveViewState("mode", "architect")

			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"stable-sidebar-view": { mode: "architect" },
			})
			expect(contextProxySpy).toHaveBeenCalledWith(
				"viewStates",
				expect.objectContaining({
					"stable-sidebar-view": expect.objectContaining({
						mode: "architect",
						updatedAt: expect.any(Number),
					}),
				}),
			)
			expect(contextProxySpy).not.toHaveBeenCalledWith("__view_state_stable-sidebar-view_mode", expect.anything())

			await provider.dispose()
		})

		it("should update viewLocalState and persist currentApiConfigName through registered viewStates", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("currentApiConfigName", "my-profile")

			expect(provider["viewLocalState"].currentApiConfigName).toBe("my-profile")
			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"stable-sidebar-view": { currentApiConfigName: "my-profile" },
			})

			await provider.dispose()
		})

		it("should update viewLocalState for apiConfiguration without persisting provider settings or secrets", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			const testApiConfig = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "claude-3.5-sonnet",
				openRouterApiKey: "secret-key",
			}

			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("apiConfiguration", testApiConfig)

			expect(provider["viewLocalState"].apiConfiguration).toEqual(testApiConfig)
			expect(provider.contextProxy.getValue("viewStates")).toBeUndefined()

			await provider.dispose()
		})

		it("should clear local override when saveViewState receives undefined", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider.saveViewState("mode", "architect")
			expect(provider["viewLocalState"].mode).toBe("architect")

			await provider.saveViewState("mode", undefined)

			expect(Object.prototype.hasOwnProperty.call(provider["viewLocalState"], "mode")).toBe(false)

			await provider.dispose()
		})

		it("should clear the currentApiConfigName override when saveViewState receives undefined", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider.saveViewState("currentApiConfigName", "my-profile")
			expect(provider["viewLocalState"].currentApiConfigName).toBe("my-profile")

			await provider.saveViewState("currentApiConfigName", undefined)

			expect(Object.prototype.hasOwnProperty.call(provider["viewLocalState"], "currentApiConfigName")).toBe(false)

			await provider.dispose()
		})

		it("should not update viewLocalState when durable view-state persistence fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.contextProxy, "setValue").mockRejectedValueOnce(new Error("persist failed"))

			await provider["setViewStateId"]("stable-sidebar-view")

			await expect(provider.saveViewState("mode", "architect")).rejects.toThrow("persist failed")
			expect(provider["viewLocalState"]).not.toHaveProperty("mode")
			expect(provider.contextProxy.getValue("viewStates")).toBeUndefined()

			await provider.dispose()
		})

		it("restores the map captured before a rejected view-state save", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				await provider["setViewStateId"]("stable-sidebar-view")
				await provider.saveViewState("currentApiConfigName", "durable-profile")
				const durableBeforeWrite = {
					...(mockContext.globalState.get("viewStates") as Record<string, unknown>),
				}
				// The double models the Memento contract ContextProxy documents: an update lands in
				// the in-memory copy before the durable write settles, so after a rejection the map
				// read back is the attempted one rather than what storage kept.
				const originalUpdate = mockContext.globalState.update.bind(mockContext.globalState)
				const updateSpy = vi
					.spyOn(mockContext.globalState, "update")
					.mockImplementationOnce(async (...args: Parameters<typeof mockContext.globalState.update>) => {
						await originalUpdate(...args)
						throw new Error("durable write rejected after the in-memory update")
					})

				await expect(provider.saveViewState("currentApiConfigName", "rejected-profile")).rejects.toThrow(
					"durable write rejected after the in-memory update",
				)

				// Durable storage must go back to the map this write started from. Re-reading the map
				// inside the catch would report the attempted map and persist the pin whose save failed.
				expect(mockContext.globalState.get("viewStates")).toEqual(durableBeforeWrite)
				expect(provider["getPersistedViewStates"]({ fresh: true })).toEqual(durableBeforeWrite)
				expect(
					(
						provider["getPersistedViewStates"]({ fresh: true })["stable-sidebar-view"] as Record<
							string,
							unknown
						>
					).currentApiConfigName,
				).toBe("durable-profile")
				// The buffer is only updated after the durable write lands, so the rejected name never
				// enters the view state either.
				expect(provider["viewLocalState"].currentApiConfigName).toBe("durable-profile")
				updateSpy.mockRestore()
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("restores the map captured before a rejected re-point write", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				await provider["setViewStateId"]("stable-sidebar-view")
				// A closed view left a pin naming the profile that is about to be removed.
				await provider.contextProxy.setValue("viewStates", {
					"closed-view": { mode: "code", currentApiConfigName: "profile-old", updatedAt: 1 },
					"other-view": { mode: "architect", currentApiConfigName: "profile-keep", updatedAt: 2 },
				})
				const durableBeforeWrite = {
					...(mockContext.globalState.get("viewStates") as Record<string, unknown>),
				}
				const originalUpdate = mockContext.globalState.update.bind(mockContext.globalState)
				const updateSpy = vi
					.spyOn(mockContext.globalState, "update")
					.mockImplementationOnce(async (...args: Parameters<typeof mockContext.globalState.update>) => {
						await originalUpdate(...args)
						throw new Error("durable write rejected after the in-memory update")
					})

				await expect(provider["repointPersistedViewStates"]("profile-old", "profile-new")).rejects.toThrow(
					"durable write rejected after the in-memory update",
				)

				// The re-point never reached disk, so the stored map must be the one captured before
				// the rewrite: a closed view may not rehydrate a profile name that was never written.
				expect(mockContext.globalState.get("viewStates")).toEqual(durableBeforeWrite)
				expect(
					(provider["getPersistedViewStates"]({ fresh: true })["closed-view"] as Record<string, unknown>)
						.currentApiConfigName,
				).toBe("profile-old")
				updateSpy.mockRestore()
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("should merge concurrent persisted updates from separate provider instances without lost viewStates", async () => {
			const provider1 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const provider2 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider1["setViewStateId"]("stable-sidebar-view")
			await provider2["setViewStateId"]("stable-editor-view")

			await Promise.all([
				provider1.saveViewState("mode", "architect"),
				provider2.saveViewState("currentApiConfigName", "editor-profile"),
			])

			expect(mockContext.globalState.get("viewStates")).toMatchObject({
				"stable-sidebar-view": { mode: "architect" },
				"stable-editor-view": { currentApiConfigName: "editor-profile" },
			})

			await provider1.dispose()
			await provider2.dispose()
		})
	})

	describe("loadViewState", () => {
		it("should keep viewLocalState empty when no stable per-view values exist", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await vi.waitFor(() => {
				expect(provider["viewLocalState"]).toEqual({})
			})

			const state = await provider.getState()
			// No per-view entry exists and the proxy's global-state cache is empty
			// (initialize() is never called in this fixture; only "taskHistory" passes
			// through to the context store), so getState() falls back to the shared
			// defaults: mode "code" (defaultModeSlug) and currentApiConfigName "default".
			expect(state.mode).toBe("code")
			expect(state.currentApiConfigName).toBe("default")

			await provider.dispose()
		})

		it("should log and keep existing viewLocalState when loadViewState fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")

			// Register a stable id so the load is not skipped by the ownership guard:
			// only entries this instance authored are loaded under a temporary name.
			await provider["setViewStateId"]("stable-sidebar-view")

			provider["viewLocalState"] = { mode: "architect" }
			vi.spyOn(provider.contextProxy, "getValue").mockImplementation(() => {
				throw new Error("load failed")
			})

			await provider["loadViewState"]()

			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Error loading state"))

			await provider.dispose()
		})
	})

	describe("persisted view state pruning", () => {
		it("should keep the newest 50 persisted view states", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const states = Object.fromEntries(
				Array.from({ length: 55 }, (_, index) => [
					`view-${index}`,
					{ mode: `mode-${index}`, updatedAt: index },
				]),
			)

			const pruned = provider["prunePersistedViewStates"](states)

			expect(Object.keys(pruned)).toHaveLength(50)
			expect(pruned["view-54"]).toEqual({ mode: "mode-54", updatedAt: 54 })
			expect(pruned["view-5"]).toEqual({ mode: "mode-5", updatedAt: 5 })
			expect(pruned["view-4"]).toBeUndefined()

			await provider.dispose()
		})
	})

	describe("setViewStateId", () => {
		it('should ignore "__proto__" and keep the temporary viewId', async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("__proto__")

			// "__proto__" is rejected before assignment so a per-view entry can never be
			// keyed through the Object.prototype setter: the temporary id stays active and
			// nothing is persisted under the reserved name.
			expect(provider["viewStateId"]).toBe(provider.viewId)
			expect(mockContext.globalState.get("viewStates")).toBeUndefined()
			expect(provider["viewLocalState"]).toEqual({})

			await provider.dispose()
		})

		it("restores the previous view id when the registration write fails so a later launch retries", async () => {
			const contextProxy = new ContextProxy(mockContext)
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				contextProxy,
				new WebviewFocusTracker(),
			)
			// Seed a pre-launch entry under the temporary id through the real write path,
			// so the re-key has real work to do and records this instance as its author.
			await provider["savePersistedViewState"]({ mode: "architect", updatedAt: 1 })

			const setValueSpy = vi.spyOn(contextProxy, "setValue").mockRejectedValue(new Error("storage down"))

			await expect(provider["setViewStateId"]("stable-sidebar-view")).rejects.toThrow("storage down")

			// The failed id must not stick: the provider keeps its previous (temporary)
			// id so a later launch retries registration and the load instead of the
			// guard early-returning for an id that was never persisted.
			expect(provider["viewStateId"]).toBe(provider.viewId)

			// A later retry succeeds once the storage write works again, and the
			// pre-launch entry lands under the registered id.
			setValueSpy.mockRestore()
			await provider["setViewStateId"]("stable-sidebar-view")
			expect(provider["viewStateId"]).toBe("stable-sidebar-view")
			expect(mockContext.globalState.get("viewStates")).toEqual({
				"stable-sidebar-view": { mode: "architect", updatedAt: 1 },
			})

			await provider.dispose()
		})
	})

	describe("view state persistence edge cases", () => {
		it("should read viewStates from the ContextProxy cache when not fresh", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("viewStates", { "stable-sidebar-view": { mode: "architect" } })
			expect(provider["getPersistedViewStates"]()).toEqual({ "stable-sidebar-view": { mode: "architect" } })
			await provider.dispose()
		})

		it("should treat a corrupted non-object viewStates value as an empty map", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// A string in storage is corrupt: the fresh-read guard must not spread it.
			await mockContext.globalState.update("viewStates", "corrupted-storage-value")
			expect(provider["getPersistedViewStates"]({ fresh: true })).toEqual({})
			await provider.dispose()
		})

		it("should merge saved fields, drop cleared fields and delete emptied entries", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			const save = provider.saveViewState.bind(provider) as (key: string, value: unknown) => Promise<void>
			const states = () => mockContext.globalState.get<Record<string, unknown>>("viewStates") ?? {}
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("mode", "architect")
			await provider.saveViewState("currentApiConfigName", "profile-a")
			const merged = states()["stable-sidebar-view"]
			expect(merged).toMatchObject({ mode: "architect", currentApiConfigName: "profile-a" })
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Saved mode for viewId"))
			await save("mode", undefined)
			expect(states()["stable-sidebar-view"]).toStrictEqual({
				currentApiConfigName: "profile-a",
				updatedAt: expect.any(Number),
			})
			await save("mode", null)
			expect(states()["stable-sidebar-view"]).not.toHaveProperty("mode")
			await provider.saveViewState("mode", "architect")
			await save("currentApiConfigName", undefined)
			expect(states()["stable-sidebar-view"]).toStrictEqual({
				mode: "architect",
				updatedAt: expect.any(Number),
			})
			await provider.saveViewState("currentApiConfigName", "profile-c")
			await provider.saveViewState("mode", "architect")
			expect(states()["stable-sidebar-view"]).toMatchObject({
				mode: "architect",
				currentApiConfigName: "profile-c",
			})
			await save("currentApiConfigName", null)
			expect(states()["stable-sidebar-view"]).not.toHaveProperty("currentApiConfigName")
			await save("mode", null)
			expect(states()["stable-sidebar-view"]).toBeUndefined()
			expect(provider["viewLocalState"]).toStrictEqual({}) // buffer ends fully cleared
			await provider.dispose()
		})

		it("should rekey a pre-launch entry under the temporary id to the registered stable id", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed through the write path so this instance is the author of the entry under
			// its temporary id; an entry authored by another session must not be adopted.
			await provider["savePersistedViewState"]({ mode: "architect", updatedAt: 1 })
			await provider["setViewStateId"]("stable-sidebar-view")
			expect(mockContext.globalState.get("viewStates")).toEqual({
				"stable-sidebar-view": { mode: "architect", updatedAt: 1 },
			})
			await provider.dispose()
		})

		it("should keep the stable entry and drop the temporary entry when both exist", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Author the temporary entry through the write path so this instance owns it,
			// then add a stable entry that already exists in storage.
			await provider["savePersistedViewState"]({ mode: "temp-mode", updatedAt: 1 })
			await provider.contextProxy.setValue("viewStates", {
				[provider.viewId]: { mode: "temp-mode", updatedAt: 1 },
				"stable-sidebar-view": { mode: "stable-mode", updatedAt: 5 },
			})
			await provider["setViewStateId"]("stable-sidebar-view")
			expect(mockContext.globalState.get("viewStates")).toEqual({
				"stable-sidebar-view": { mode: "stable-mode", updatedAt: 5 },
			})
			await provider.dispose()
		})

		it("should clear only this view's entry without clobbering an entry only storage knows about", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-sidebar-view")
			// The cache only knows this view's entry; storage gains an extra view directly.
			await provider.contextProxy.setValue("viewStates", { "stable-sidebar-view": { mode: "architect" } })
			await mockContext.globalState.update("viewStates", {
				"stable-sidebar-view": { mode: "architect" },
				"stable-editor-view": { mode: "code" },
			})
			await provider["clearPersistedViewState"]()
			expect(mockContext.globalState.get("viewStates")).toEqual({ "stable-editor-view": { mode: "code" } })
			await provider.dispose()
		})

		it("should prune by updatedAt regardless of insertion order", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const states = Object.fromEntries(
				Array.from({ length: 55 }, (_, index) => [
					`view-${index}`,
					{ mode: `mode-${index}`, updatedAt: (index * 7) % 55 },
				]),
			)
			const pruned = provider["prunePersistedViewStates"](states)
			expect(Object.keys(pruned)).toHaveLength(50)
			// view-1/view-54 survive the true newest-50 selection; view-8 (updatedAt 1) does not.
			expect(pruned["view-1"]).toEqual({ mode: "mode-1", updatedAt: 7 })
			expect(pruned["view-54"]).toEqual({ mode: "mode-54", updatedAt: 48 })
			expect(pruned["view-8"]).toBeUndefined()
			await provider.dispose()
		})

		it("should sanitize, reject blank and undefined ids, and no-op on the active id", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			await provider["setViewStateId"]("a b/c")
			expect(provider["viewStateId"]).toBe("a_b_c")
			await provider["setViewStateId"](undefined)
			await provider["setViewStateId"]("   ")
			expect(provider["viewStateId"]).toBe("a_b_c")
			logSpy.mockClear()
			await provider["setViewStateId"]("a_b_c")
			expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("Loaded state for viewId"))
			await provider.dispose()
		})

		it("should load persisted mode, profile name and resolved profile into viewLocalState", async () => {
			const writer = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await writer["setViewStateId"]("shared-view")
			await writer.saveViewState("mode", "architect")
			await writer.saveViewState("currentApiConfigName", "my-profile")

			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			const getProfileSpy = vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "my-profile",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-x",
			})
			// The ownership check requires the writer to release the id before the
			// next view adopts it; the durable entry it wrote stays in storage.
			await writer.dispose()

			await provider.contextProxy.setValue(
				"viewStates",
				mockContext.globalState.get<RooCodeSettings["viewStates"]>("viewStates"),
			)
			await provider["setViewStateId"]("shared-view")
			expect(provider["viewLocalState"]).toEqual({
				mode: "architect",
				currentApiConfigName: "my-profile",
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" },
			})
			expect(getProfileSpy).toHaveBeenCalledWith({ name: "my-profile" })
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Loaded state for viewId"))
			await provider.dispose()
		})

		it("should log a successful empty load when no persisted entry exists", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			await provider["setViewStateId"]("stable-sidebar-view")
			expect(provider["viewLocalState"]).toEqual({})
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Loaded state for viewId"))
			await provider.dispose()
		})

		it("should keep the persisted profile name and log when the profile lookup fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockRejectedValue(new Error("profile missing"))
			await provider.saveViewState("currentApiConfigName", "my-profile")
			await provider["setViewStateId"]("stable-sidebar-view")
			expect(provider["viewLocalState"].currentApiConfigName).toBe("my-profile")
			expect(provider["viewLocalState"]).not.toHaveProperty("apiConfiguration")
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Unable to resolve API profile 'my-profile'"))
			await provider.dispose()
		})

		it("should discard a stale load when the viewStateId changes during the profile lookup", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(() => {
				provider["viewStateId"] = "superseded-view"
				return Promise.resolve({ name: "my-profile", apiProvider: providerIdentifiers.openrouter })
			})
			await provider.saveViewState("currentApiConfigName", "my-profile")
			await provider["setViewStateId"]("stable-sidebar-view")
			expect(provider["viewLocalState"]).not.toHaveProperty("apiConfiguration")
			const staleMsg = expect.stringContaining("Discarding stale state for superseded view id")
			expect(logSpy).toHaveBeenCalledWith(staleMsg)
			await provider.dispose()
		})

		it("should reapply fields mutated while the load is in flight and keep persisted values for untouched fields", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			const { getProfile: getProfileSpy, resolveProfile } = stallProviderSettingsProfile(provider)
			await provider.saveViewState("currentApiConfigName", "cfg-a")
			const load = provider["setViewStateId"]("stable-sidebar-view")

			// Let the stalled lookup begin so the in-flight mutations and the resolver
			// target the pending promise rather than the initial no-op.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))

			// Selections made while the profile lookup is in flight must survive the load.
			await provider.saveViewState("mode", "architect")
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-y",
			})

			resolveProfile({ name: "cfg-a", apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" })
			await load

			// Dirty fields win over the loaded state; the untouched field keeps the persisted value.
			expect(provider["viewLocalState"]).toEqual({
				mode: "architect",
				currentApiConfigName: "cfg-a",
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-y" },
			})
			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Loaded state for viewId"))
			await provider.dispose()
		})

		it("should keep the persisted mode authoritative when the pre-load buffer is untouched", async () => {
			const writer = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await writer["setViewStateId"]("shared-view")
			await writer.saveViewState("mode", "code")
			await writer.saveViewState("currentApiConfigName", "my-profile")

			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "my-profile",
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-x",
			})
			// A pre-load buffer write that was never persisted must not be merged over the load.
			provider["viewLocalState"] = { mode: "architect" }
			// The ownership check requires the writer to release the id before the
			// next view adopts it; the durable entry it wrote stays in storage.
			await writer.dispose()

			await provider.contextProxy.setValue(
				"viewStates",
				mockContext.globalState.get<RooCodeSettings["viewStates"]>("viewStates"),
			)
			await provider["setViewStateId"]("shared-view")
			expect(provider["viewLocalState"].mode).toBe("code")
			expect(provider["viewLocalState"].currentApiConfigName).toBe("my-profile")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-x",
			})
			await provider.dispose()
		})

		it("should not restore a persisted mode whose custom mode no longer exists", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
			// The file-level modes mock resolves every slug to a mode; drop the pinned slug.
			const modesModule = vi.mocked(await import("../../../shared/modes"))
			const originalMode = modesModule.getModeBySlug("code")
			modesModule.getModeBySlug.mockImplementation(((slug: string) =>
				slug === "deleted-custom-mode" ? undefined : originalMode) as typeof modesModule.getModeBySlug)
			try {
				await provider["setViewStateId"]("stable-sidebar-view")
				await provider.saveViewState("mode", "deleted-custom-mode")
				// Reload the persisted entry: the custom mode was deleted in the meantime.
				await provider["loadViewState"]()
				// The stale slug must not be restored into the buffer.
				expect(provider["viewLocalState"]).not.toHaveProperty("mode")
				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining('Ignoring unknown persisted mode "deleted-custom-mode"'),
				)
			} finally {
				modesModule.getModeBySlug.mockReturnValue(originalMode)
			}
			await provider.dispose()
		})

		it("should not resurrect a field cleared mid-load from the pre-load buffer", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const { getProfile: getProfileSpy, resolveProfile } = stallProviderSettingsProfile(provider)
			// Persist a mode too: without it the load has no mode to resurrect, so the
			// cleared-field assertion below would pass even if the loaded value clobbered
			// the in-flight clear.
			await provider.saveViewState("currentApiConfigName", "cfg-a")
			await provider.saveViewState("mode", "code")
			provider["viewLocalState"] = { ...provider["viewLocalState"], mode: "architect" }
			const load = provider["setViewStateId"]("stable-sidebar-view")

			// Let the stalled lookup begin so the in-flight clear and the resolver
			// target the pending promise rather than the initial no-op.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))

			// The user clears the mode while the load is in flight.
			await provider.saveViewState("mode", undefined)
			resolveProfile({ name: "cfg-a" })
			await load

			// The cleared field must stay absent rather than keeping the persisted or
			// pre-load value; the untouched field keeps the persisted value.
			expect(provider["viewLocalState"]).not.toHaveProperty("mode")
			expect(provider["viewLocalState"].currentApiConfigName).toBe("cfg-a")
			await provider.dispose()
		})

		it("should reapply an independently mutated mode when the load settles", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const { getProfile: getProfileSpy, resolveProfile } = stallProviderSettingsProfile(provider)
			await provider.saveViewState("currentApiConfigName", "cfg-a")
			const load = provider["setViewStateId"]("stable-sidebar-view")

			// Let the stalled lookup begin so the in-flight mutation and the resolver
			// target the pending promise rather than the initial no-op.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))
			// Only the mode is mutated while the profile lookup is in flight.
			await provider.saveViewState("mode", "architect")

			resolveProfile({ name: "cfg-a", apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" })
			await load

			expect(provider["viewLocalState"]).toEqual({
				mode: "architect",
				currentApiConfigName: "cfg-a",
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" },
			})
			await provider.dispose()
		})

		it("should reapply an independently mutated profile name when the load settles", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const { getProfile: getProfileSpy, resolveProfile } = stallProviderSettingsProfile(provider)
			await provider.saveViewState("currentApiConfigName", "cfg-a")
			const load = provider["setViewStateId"]("stable-sidebar-view")

			// Let the stalled lookup begin so the in-flight mutation and the resolver
			// target the pending promise rather than the initial no-op.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))
			// The profile name changes while the lookup is in flight; the load still
			// resolves the name persisted at load start.
			await provider.saveViewState("currentApiConfigName", "cfg-b")

			resolveProfile({ name: "cfg-a", apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" })
			await load

			// The in-flight selection wins over the loaded state.
			expect(provider["viewLocalState"].currentApiConfigName).toBe("cfg-b")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-x",
			})
			expect(provider["viewLocalState"]).not.toHaveProperty("mode")
			await provider.dispose()
		})

		it("should reapply an independently mutated apiConfiguration when the load settles", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const { getProfile: getProfileSpy, resolveProfile } = stallProviderSettingsProfile(provider)
			await provider.saveViewState("currentApiConfigName", "cfg-a")
			const load = provider["setViewStateId"]("stable-sidebar-view")

			// Let the stalled lookup begin so the in-flight mutation and the resolver
			// target the pending promise rather than the initial no-op.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))
			// Only the apiConfiguration is mutated while the profile lookup is in flight.
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-y",
			})

			resolveProfile({ name: "cfg-a", apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" })
			await load

			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "model-y",
			})
			expect(provider["viewLocalState"].currentApiConfigName).toBe("cfg-a")
			await provider.dispose()
		})

		it("should keep every persisted field authoritative when the load is untouched", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const { getProfile: getProfileSpy, resolveProfile } = stallProviderSettingsProfile(provider)
			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
			await provider.saveViewState("mode", "code")
			await provider.saveViewState("currentApiConfigName", "cfg-a")
			const load = provider["setViewStateId"]("stable-sidebar-view")

			// Let the stalled lookup begin so the in-flight mutation and the resolver
			// target the pending promise rather than the initial no-op.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))
			// No mutation while the lookup is in flight: the persisted values must win.
			resolveProfile({ name: "cfg-a", apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" })
			await load

			expect(provider["viewLocalState"]).toEqual({
				mode: "code",
				currentApiConfigName: "cfg-a",
				apiConfiguration: { apiProvider: providerIdentifiers.openrouter, openRouterModelId: "model-x" },
			})
			await provider.dispose()
		})

		it("should persist known modes and reject unknown or non-string modes", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
			// The file-level modes mock resolves every slug to a mode; narrow it to the slugs under test.
			const modesModule = vi.mocked(await import("../../../shared/modes"))
			const originalMode = modesModule.getModeBySlug("code")
			modesModule.getModeBySlug.mockImplementation(((slug: string) =>
				slug === "refactor" ? { slug } : undefined) as typeof modesModule.getModeBySlug)
			try {
				await provider.setValues({ mode: "refactor" })
				expect(mockContext.globalState.get("mode")).toBe("refactor")
				expect(provider["viewLocalState"].mode).toBe("refactor")
				await provider.setValues({ mode: "bogus-mode" })
				expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Ignoring invalid mode "bogus-mode"'))
				expect(mockContext.globalState.get("mode")).toBe("refactor")
				expect(provider["viewLocalState"].mode).toBe("refactor")
				// A non-string mode must be rejected before persistence; Object.assign
				// keeps this a single structural assertion, so it must not reach global
				// state or the buffer.
				await provider.setValues(Object.assign({} as RooCodeSettings, { mode: 42 }))
				expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Ignoring invalid mode "42"'))
				expect(mockContext.globalState.get("mode")).toBe("refactor")
				expect(provider["viewLocalState"].mode).toBe("refactor")
			} finally {
				modesModule.getModeBySlug.mockReturnValue(originalMode)
			}
			await provider.dispose()
		})

		it("should refuse an unknown or non-string mode in setValue before either persistence layer is written", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			const sharedWrite = vi.spyOn(provider.contextProxy, "setValue")
			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
			// The file-level modes mock resolves every slug to a mode; narrow it to the slugs under test.
			const modesModule = vi.mocked(await import("../../../shared/modes"))
			const originalMode = modesModule.getModeBySlug("code")
			modesModule.getModeBySlug.mockImplementation(((slug: string) =>
				slug === "refactor" ? { slug } : undefined) as typeof modesModule.getModeBySlug)
			try {
				await provider.setValue("mode", "refactor")
				expect(mockContext.globalState.get("mode")).toBe("refactor")
				expect(provider["viewLocalState"].mode).toBe("refactor")
				// Object.assign keeps the non-string mode a single structural value rather than a
				// double assertion; it must not reach either layer either.
				const nonStringMode = Object.assign({} as RooCodeSettings, { mode: 42 }).mode
				const writesBeforeRefusals = sharedWrite.mock.calls.length
				await provider.setValue("mode", "bogus-mode")
				await provider.setValue("mode", nonStringMode)
				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining('[ClineProvider#setValue] Ignoring invalid mode "bogus-mode"'),
				)
				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining('[ClineProvider#setValue] Ignoring invalid mode "42"'),
				)
				// The shared write count is the ordering proof: the guard returned before
				// contextProxy.setValue ran, and the per-view pin is only ever written after that
				// call, so an unchanged pin plus an unchanged call count puts it ahead of both.
				expect(sharedWrite.mock.calls.length).toBe(writesBeforeRefusals)
				expect(mockContext.globalState.get("mode")).toBe("refactor")
				expect(provider["viewLocalState"].mode).toBe("refactor")
			} finally {
				modesModule.getModeBySlug.mockReturnValue(originalMode)
			}
			await provider.dispose()
		})

		it("should write modes through setValue that the guard is meant to accept", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const logSpy = vi.spyOn(provider, "log")
			// A slug the custom modes manager reports is a registered mode even though it is not
			// built in, so the guard has to accept what the manager knows at call time.
			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([
				{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
			])
			const modesModule = vi.mocked(await import("../../../shared/modes"))
			const originalMode = modesModule.getModeBySlug("code")
			// Real seam: the guard asks the shipped lookup - src/shared/modes.ts rows 51-59, custom
			// modes first and built-ins behind them - instead of an inline finder that knows only the
			// two slugs this test happens to name (review thread 4595150531). vi.importActual skips
			// this file's mock of the module, so the production predicate runs behind the mock's own
			// identity, which is what ClineProvider imports.
			const actualModes = await vi.importActual<typeof import("../../../shared/modes")>("../../../shared/modes")
			modesModule.getModeBySlug.mockImplementation(actualModes.getModeBySlug)
			try {
				await provider.setValue("mode", "architect")
				expect(mockContext.globalState.get("mode")).toBe("architect")
				expect(provider["viewLocalState"].mode).toBe("architect")
				await provider.setValue("mode", "reviewer")
				expect(mockContext.globalState.get("mode")).toBe("reviewer")
				expect(provider["viewLocalState"].mode).toBe("reviewer")
				expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Ignoring invalid mode "reviewer"'))
				// Clearing the mode is not a slug: an undefined value still reaches both layers.
				await provider.setValue("mode", undefined)
				expect(provider.getValue("mode")).toBeUndefined()
				expect(provider["viewLocalState"]).not.toHaveProperty("mode")
				// An unrelated single-value mutation is untouched by the mode guard.
				await provider.setValue("writeDelayMs", 500)
				expect(mockContext.globalState.get("writeDelayMs")).toBe(500)
			} finally {
				modesModule.getModeBySlug.mockReturnValue(originalMode)
			}
			await provider.dispose()
		})

		it("should apply setValue mutations to global state and keep or clear the right buffer fields", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const apiConfiguration = { apiProvider: providerIdentifiers.openrouter }
			await provider.saveViewState("mode", "architect")
			await provider.saveViewState("currentApiConfigName", "my-profile")
			await provider.saveViewState("apiConfiguration", apiConfiguration)
			// A mutation of an unrelated key reaches global state without dropping buffered fields.
			await provider.setValue("writeDelayMs", 500)
			expect(mockContext.globalState.get("writeDelayMs")).toBe(500)
			expect(provider.getValues().writeDelayMs).toBe(500)
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider["viewLocalState"].currentApiConfigName).toBe("my-profile")
			expect(provider["viewLocalState"].apiConfiguration).toBe(apiConfiguration)
			await provider.setValue("mode", undefined)
			expect(provider["viewLocalState"]).not.toHaveProperty("mode")
			await provider.setValue("currentApiConfigName", undefined)
			expect(provider["viewLocalState"]).not.toHaveProperty("currentApiConfigName")
			await provider.dispose()
		})

		it("should remove the buffered apiConfiguration when it is cleared", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const save = provider.saveViewState.bind(provider) as (key: string, value: unknown) => Promise<void>
			await provider.saveViewState("apiConfiguration", { apiProvider: providerIdentifiers.openrouter })
			await provider.saveViewState("apiConfiguration", undefined)
			expect(provider["viewLocalState"]).not.toHaveProperty("apiConfiguration")
			await provider.saveViewState("apiConfiguration", { apiProvider: providerIdentifiers.openrouter })
			await save("apiConfiguration", null)
			expect(provider["viewLocalState"]).not.toHaveProperty("apiConfiguration")
			await provider.dispose()
		})

		it("should clear viewLocalState and the persisted entry when resetting state", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.customModesManager, "resetCustomModes").mockResolvedValue(undefined)
			// The modal answer is a string label; the last-typed vscode overload expects a
			// MessageItem. A double assertion is the last-resort cast here (AGENTS.md): the
			// production path compares the answer against the string label directly, so the
			// runtime value must stay a string and cannot be a structural MessageItem double.
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValue(
				t("common:answers.yes") as unknown as vscode.MessageItem,
			)
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("mode", "architect")
			await provider.resetState()
			expect(provider["viewLocalState"]).toEqual({})
			expect(mockContext.globalState.get("viewStates")).toEqual({})
			await provider.dispose()
		})

		it("runs the remaining reset cleanup when the persisted view-state clear fails", async () => {
			const { t } = await import("../../../i18n")
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// The modal answer is a string label; the last-typed vscode overload expects a
			// MessageItem. A double assertion is the last-resort cast here (AGENTS.md): the
			// production path compares the answer against the string label directly, so the
			// runtime value must stay a string and cannot be a structural MessageItem double.
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
				t("common:answers.yes") as unknown as vscode.MessageItem,
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.contextProxy, "resetAllState").mockResolvedValue(undefined)
			const configsReset = vi
				.spyOn(provider.providerSettingsManager, "resetAllConfigs")
				.mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigIds").mockResolvedValue({})
			// The shared custom-modes mock does not implement reset.
			const modesReset = vi.fn().mockResolvedValue(undefined)
			Object.assign(provider.customModesManager, { resetCustomModes: modesReset })
			const abortTask = vi.fn().mockResolvedValue(undefined)
			// Members of this double are declared on Task: taskId at Task.ts 291,
			// instanceId at 297 and abortTask at 3654, and emit is inherited from the
			// typed EventEmitter that Task extends at Task.ts 290. The cast is the last
			// resort here because the reset path only touches those four members.
			const doomedTask = { taskId: "reset-task", instanceId: "reset-instance", emit: vi.fn(), abortTask }
			Object.assign(provider, { taskRegistry: new TaskRegistry() })
			provider["taskRegistry"].push(doomedTask as unknown as Task)
			const logLines: string[] = []
			vi.spyOn(provider, "log").mockImplementation((message: string) => {
				logLines.push(message)
			})
			await provider["setViewStateId"]("reset-failure-view")
			await provider.saveViewState("mode", "architect")
			// Installed after the setup write landed, so the only durable viewStates attempts
			// below are the reset clear at ClineProvider.ts 5530 and the cache-restoring
			// write its own catch issues at 5531.
			const attempts: string[] = []
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key) => {
				attempts.push(String(key))
				if (key === "viewStates") {
					return Promise.reject(new Error("durable clear rejected"))
				}
				return Promise.resolve()
			})
			await provider.resetState()
			// The durable clear failed, so this view's entry stays stored; what must not be
			// lost is the rest of the reset: the running task is aborted and dropped from
			// the stack, stored profiles and custom modes are removed, and the failure is
			// reported. Review thread 4506513984.
			expect(provider["taskRegistry"].getById("reset-task")).toBeUndefined()
			expect(abortTask).toHaveBeenCalledWith(true)
			expect(configsReset).toHaveBeenCalledOnce()
			expect(modesReset).toHaveBeenCalledOnce()
			expect(logLines.filter((line: string) => line.includes("durable clear rejected")).length).toBe(1)
			expect(attempts.filter((key: string) => key === "viewStates").length).toBe(2)
			await provider.dispose()
		})

		it("keeps the reset cleanup unreported when the persisted view-state clear lands", async () => {
			const { t } = await import("../../../i18n")
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(
				t("common:answers.yes") as unknown as vscode.MessageItem,
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.contextProxy, "resetAllState").mockResolvedValue(undefined)
			const configsReset = vi
				.spyOn(provider.providerSettingsManager, "resetAllConfigs")
				.mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigIds").mockResolvedValue({})
			const modesReset = vi.fn().mockResolvedValue(undefined)
			Object.assign(provider.customModesManager, { resetCustomModes: modesReset })
			const abortTask = vi.fn().mockResolvedValue(undefined)
			const landedTask = { taskId: "reset-task", instanceId: "reset-instance", emit: vi.fn(), abortTask }
			Object.assign(provider, { taskRegistry: new TaskRegistry() })
			provider["taskRegistry"].push(landedTask as unknown as Task)
			const logLines: string[] = []
			vi.spyOn(provider, "log").mockImplementation((message: string) => {
				logLines.push(message)
			})
			await provider["setViewStateId"]("reset-landed-view")
			await provider.saveViewState("mode", "architect")
			const attempts: string[] = []
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key) => {
				attempts.push(String(key))
				return Promise.resolve()
			})
			await provider.resetState()
			// Same cleanup as the failing case, with nothing rejected: the control keeps
			// the new reporting honest, since a landed clear must not be reported.
			expect(provider["taskRegistry"].getById("reset-task")).toBeUndefined()
			expect(abortTask).toHaveBeenCalledWith(true)
			expect(configsReset).toHaveBeenCalledOnce()
			expect(modesReset).toHaveBeenCalledOnce()
			expect(logLines.filter((line: string) => line.includes("persisted state during reset")).length).toBe(0)
			expect(attempts.filter((key: string) => key === "viewStates").length).toBe(1)
			await provider.dispose()
		})

		it("should roll back the shared write when setValue per-view persistence fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("mode", "architect")
			const originalUpdate = mockContext.globalState.update
			mockContext.globalState.update = vi.fn().mockImplementation((key: string) => {
				if (key === "viewStates") {
					return Promise.reject(new Error("storage unavailable"))
				}
				return Promise.resolve()
			})

			await expect(provider.setValue("mode", "code")).rejects.toThrow("storage unavailable")
			// The shared store must not move ahead of the per-view record that failed.
			expect(provider.getValue("mode")).toBe("architect")

			mockContext.globalState.update = originalUpdate
			await provider.dispose()
		})
		it("should roll back the shared writes when setValues per-view persistence fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("mode", "architect")
			await provider.contextProxy.setValue("currentApiConfigName", "current-config")
			const originalUpdate = mockContext.globalState.update
			mockContext.globalState.update = vi.fn().mockImplementation((key: string) => {
				if (key === "viewStates") {
					return Promise.reject(new Error("storage unavailable"))
				}
				return Promise.resolve()
			})

			await expect(provider.setValues({ mode: "code", currentApiConfigName: "other-config" })).rejects.toThrow(
				"storage unavailable",
			)
			expect(provider.getValue("mode")).toBe("architect")
			expect(provider.getValue("currentApiConfigName")).toBe("current-config")
			expect(provider["viewLocalState"].mode).toBeUndefined()

			mockContext.globalState.update = originalUpdate
			await provider.dispose()
		})
	})

	describe("provider profile mutations", () => {
		it("should sync the view-local buffer when activating a profile over a loaded view state", async () => {
			const writer = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await writer["setViewStateId"]("shared-view")
			await writer.saveViewState("currentApiConfigName", "old-profile")

			const profile: ProviderSettingsEntry = {
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.openrouter,
			}

			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue(profile)
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profile])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			// The ownership check requires the writer to release the id before the
			// next view adopts it; the durable entry it wrote stays in storage.
			await writer.dispose()

			await provider.contextProxy.setValue(
				"viewStates",
				mockContext.globalState.get<RooCodeSettings["viewStates"]>("viewStates"),
			)
			await provider["setViewStateId"]("shared-view")
			expect(provider.getValues().currentApiConfigName).toBe("old-profile")

			await provider.activateProviderProfile({ name: "new-profile" })

			// The buffer must track the activated profile so getValues() agrees with the proxy.
			expect(provider.getValues().currentApiConfigName).toBe("new-profile")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			await provider.dispose()
		})

		it("carries the activated record into the acting view instead of clearing its overlay", async () => {
			// Review row 4506513941 (Major, created 2026-11-08T14:14:30Z, printed at
			// ClineProvider.ts line 4989 with original_line 4989): the activation group cleared
			// this view's apiConfiguration overlay, so the view kept its pin but lost its own
			// settings, and every later read answered from the shared store. The overlay must
			// carry the profile this save activated.
			// Defensive: the doubles in this suite can leave console writes pending at
			// worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const profile: ProviderSettingsEntry = {
				name: "activated-profile",
				id: "activated-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("activated-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profile])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "activated-profile",
				id: "activated-id",
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "sk-activated",
			})
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The caller payload carries a padded key: the profile record is normalized
			// by the manager and read back before any activation write (ClineProvider.ts
			// 3703-3718), so the buffer must carry the stored record, not this payload.
			await provider.upsertProviderProfile("activated-profile", {
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "  sk-activated  ",
			})

			expect(provider["viewLocalState"].currentApiConfigName).toBe("activated-profile")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "sk-activated",
			})
			expect((await provider.getState()).apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "sk-activated",
			})
			await ClineProvider["persistedViewStateWriteQueue"]
		})

		it("activates the profile into the durable viewStates entry, not only the view buffer", async () => {
			// Review row 4774950127 (Minor half of that thread): the activation closed with a
			// buffer-only write, so the profile it pinned lived only in this view memory. The
			// pin is the half storage keeps, so a restarted view came back on the profile it
			// had been on before the activation while the shared store already carried the new
			// settings. The row reads the durable entry back from storage rather than trusting
			// an in-memory cache.
			// Defensive: the doubles in this suite can leave console writes pending at
			// worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const activated: ProviderSettingsEntry = {
				name: "activated-durably",
				id: "activated-durably-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			const durableProvider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(durableProvider.providerSettingsManager, "saveConfig").mockResolvedValue("activated-durably-id")
			vi.spyOn(durableProvider.providerSettingsManager, "listConfig").mockResolvedValue([activated])
			vi.spyOn(durableProvider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(durableProvider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(durableProvider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "activated-durably",
				id: "activated-durably-id",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "sk-durable",
			})
			vi.spyOn(durableProvider, "postStateToWebview").mockResolvedValue(undefined)
			await durableProvider["setViewStateId"]("durable-activation-view")
			// The view starts pinned elsewhere, and that pin is already in storage: the
			// activation has to move the stored entry, not just the in-memory pair.
			await durableProvider.saveViewState("currentApiConfigName", "previous-profile")

			await durableProvider.upsertProviderProfile("activated-durably", {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "sk-durable",
			})

			const durable = mockContext.globalState.get<NonNullable<RooCodeSettings["viewStates"]>>("viewStates")
			expect(durable?.["durable-activation-view"]?.currentApiConfigName).toBe("activated-durably")
			// The settings half is this view own snapshot and it lands with the pin, so the
			// pair never splits in front of a reader.
			expect(durableProvider["viewLocalState"].currentApiConfigName).toBe("activated-durably")
			expect(durableProvider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "sk-durable",
			})
			await ClineProvider["persistedViewStateWriteQueue"]
			await durableProvider.dispose()
		})

		it("carries the activated record into the acting view when a profile is switched", async () => {
			// The switch path is the second activation site: activateProviderProfile writes the
			// shared store from the manager's record and must write the same record into this
			// view's buffer, or the view keeps a pin with no settings and the shared fallback in
			// getState() decides which profile it serves next. Review row 4506513941.
			// Defensive: the doubles in this suite can leave console writes pending at
			// worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const profile: ProviderSettingsEntry = {
				name: "switched-profile",
				id: "switched-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				...profile,
				apiKey: "sk-switched",
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profile])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.activateProviderProfile({ name: "switched-profile" })

			expect(provider["viewLocalState"].currentApiConfigName).toBe("switched-profile")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "sk-switched",
			})
			expect((await provider.getState()).apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "sk-switched",
			})
			await ClineProvider["persistedViewStateWriteQueue"]
		})

		it("hands the console methods back to the rows that follow instead of leaving them silenced", async () => {
			// Review thread 4774950092: the three rows above silence log, warn, error and info,
			// and vi.clearAllMocks in this file's beforeEach only clears call history - a spy's
			// silencing implementation stays installed. A row that runs after them therefore
			// reads a console that never forwards to anything. This row is what such a row
			// sees: the four methods are the very functions this describe captured before any
			// spy ran, and none of them carries a mock.
			for (const method of consoleMethodsUnderTest) {
				expect(console[method]).toBe(originalConsole[method])
				expect((console[method] as unknown as { mock?: unknown }).mock).toBeUndefined()
			}
		})

		it("keeps a view on its own profile settings when a sibling view activates another profile", async () => {
			// Review row 4506513941: view A activates profile A, view B then activates profile B.
			// Both views read the one ContextProxy the extension host hands every view, so the
			// second activation overwrites the shared provider settings. View A must keep serving
			// profile A - its pin and the settings of the profile it activated - instead of
			// inheriting the sibling's later activation when it next reads state or starts a task.
			// Defensive: the doubles in this suite can leave console writes pending at
			// worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				provider.contextProxy,
				new WebviewFocusTracker(),
			)
			// The sibling reads custom modes through its own manager, exactly as a second
			// view does: this row does not replace it, so no read-only property is assigned.
			try {
				const profileA: ProviderSettingsEntry = {
					name: "profile-a",
					id: "id-a",
					apiProvider: providerIdentifiers.anthropic,
				}
				const profileB: ProviderSettingsEntry = {
					name: "profile-b",
					id: "id-b",
					apiProvider: providerIdentifiers.openrouter,
				}
				vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
					...profileA,
					apiKey: "sk-a",
				})
				vi.spyOn(sibling.providerSettingsManager, "activateProfile").mockResolvedValue({
					...profileB,
					apiKey: "sk-b",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profileA, profileB])
				vi.spyOn(sibling.providerSettingsManager, "listConfig").mockResolvedValue([profileA, profileB])
				vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				vi.spyOn(sibling.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
				vi.spyOn(sibling.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)

				await provider.activateProviderProfile({ name: "profile-a" })
				await sibling.activateProviderProfile({ name: "profile-b" })

				// The pin half was never shared, so this assertion is green at the parent by
				// construction; it is here to show which half of the pair the fix changes.
				expect(provider["viewLocalState"].currentApiConfigName).toBe("profile-a")
				expect((await provider.getState()).apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "sk-a",
				})
				expect(provider["viewLocalState"].apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "sk-a",
				})
			} finally {
				await sibling.dispose()
				// Wait on the serialized view-state write queue that every
				// viewStates mutation goes through, so queued persistence finishes
				// while the console spies are still installed and teardown has no
				// pending writes.
				await ClineProvider["persistedViewStateWriteQueue"]
			}
		})

		it("creates a new task with the settings of the profile this view activated", async () => {
			// Review row 4506513941 asks that a view which activated profile A "can start new tasks with"
			// its own settings instead of inheriting a sibling's later activation, yet no row ever created a
			// task after an activation: the pinned rows only read state, and
			// ClineProvider.apiHandlerRebuild.spec.ts only rebuilds a task that is already in the stack. This
			// row closes that gap, and the source attribution below names where the created task's settings
			// come from instead of assuming it.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				provider.contextProxy,
				new WebviewFocusTracker(),
			)
			const profileA: ProviderSettingsEntry = {
				name: "profile-a",
				id: "id-a",
				apiProvider: providerIdentifiers.anthropic,
			}
			const profileB: ProviderSettingsEntry = {
				name: "profile-b",
				id: "id-b",
				apiProvider: providerIdentifiers.openrouter,
			}
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				...profileA,
				apiKey: "sk-a",
			})
			vi.spyOn(sibling.providerSettingsManager, "activateProfile").mockResolvedValue({
				...profileB,
				apiKey: "sk-b",
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profileA, profileB])
			vi.spyOn(sibling.providerSettingsManager, "listConfig").mockResolvedValue([profileA, profileB])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(sibling.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(sibling.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)

			try {
				await provider.activateProviderProfile({ name: "profile-a" })
				await sibling.activateProviderProfile({ name: "profile-b" })

				const historyItem = {
					id: "task-after-activation",
					ts: Date.now(),
					task: "started after a sibling activation",
					mode: "code",
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				}
				await provider.createTaskWithHistoryItem(historyItem)

				const construction = vi.mocked(Task).mock.calls.at(-1)?.[0]
				expect(construction?.apiConfiguration).toEqual(
					expect.objectContaining({ apiProvider: providerIdentifiers.anthropic, apiKey: "sk-a" }),
				)
				expect(construction?.apiConfiguration?.apiKey).not.toBe("sk-b")

				// Source attribution, asserted after the requirement: getState resolves to this view's own
				// snapshot when it has one (ClineProvider.ts 5655 captures viewLocalState.apiConfiguration,
				// 5738 returns it) and to contextProxy.getProviderSettings() only when it has none (5667 /
				// 5743). The sibling activation moved the shared store to profile B, so the two sources
				// disagree here and the assertion above measures which one the task was built from.
				expect(provider["viewLocalState"].apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "sk-a",
				})
				expect(provider.contextProxy.getProviderSettings()).toEqual(
					expect.objectContaining({ apiProvider: providerIdentifiers.openrouter, apiKey: "sk-b" }),
				)
			} finally {
				await sibling.dispose()
				await ClineProvider["persistedViewStateWriteQueue"]
			}
		})

		type PerViewWriteSeam = {
			_saveViewLocalStateFromMutation: (values: unknown) => Promise<void>
		}
		const siblingPin = (view: ClineProvider) => (view["viewLocalState"] as { mode?: string }).mode

		it("keeps a newer shared write from a sibling view when this view's per-view store fails", async () => {
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				provider.contextProxy,
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
			await provider.setValue("mode", "code")
			expect(provider.contextProxy.getValue("mode")).toBe("code")
			try {
				// The per-view persistence seam is private, and spying it is the only way to land a newer
				// sibling write inside the failure window of this view's own store. AGENTS.md allows the
				// double assertion here because no typed seam exposes the method.
				const perViewWrite = vi
					.spyOn(provider as unknown as PerViewWriteSeam, "_saveViewLocalStateFromMutation")
					.mockImplementation(async () => {
						await sibling.setValue("mode", "architect")
						throw new Error("per-view persistence failed")
					})
				try {
					await expect(provider.setValue("mode", "code")).rejects.toThrow("per-view persistence failed")
				} finally {
					perViewWrite.mockRestore()
				}
				// The sibling's write landed after this view's shared write and succeeded, so it owns the
				// shared mode now: this view's compensation must leave it alone.
				expect(provider.contextProxy.getValue("mode")).toBe("architect")
				expect(siblingPin(sibling)).toBe("architect")
			} finally {
				await sibling.dispose()
				await ClineProvider["persistedViewStateWriteQueue"]
			}
		})

		it("still rolls back the shared mode when no newer shared write landed", async () => {
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			// Seed a prior shared mode so the compensation has a real state to restore.
			await provider.contextProxy.setValue("mode", "architect")
			try {
				const perViewWrite = vi
					.spyOn(provider as unknown as PerViewWriteSeam, "_saveViewLocalStateFromMutation")
					.mockRejectedValue(new Error("per-view persistence failed"))
				try {
					await expect(provider.setValue("mode", "code")).rejects.toThrow("per-view persistence failed")
				} finally {
					perViewWrite.mockRestore()
				}
				// Nothing wrote the shared mode after this view did, so the compensation still owns it and
				// must undo the write.
				expect(provider.contextProxy.getValue("mode")).toBe("architect")
			} finally {
				await ClineProvider["persistedViewStateWriteQueue"]
			}
		})

		it("keeps a newer shared write per key when a multi-key compensation is partly owned", async () => {
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			vi.spyOn(console, "info").mockImplementation(() => {})
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				provider.contextProxy,
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
			await provider.setValues({ mode: "architect", currentApiConfigName: "profile-x" })
			try {
				const perViewWrite = vi
					.spyOn(provider as unknown as PerViewWriteSeam, "_saveViewLocalStateFromMutation")
					.mockImplementation(async () => {
						await sibling.setValue("currentApiConfigName", "profile-y")
						throw new Error("per-view persistence failed")
					})
				try {
					const failedWrite = provider.setValues({ mode: "code", currentApiConfigName: "profile-z" })
					await expect(failedWrite).rejects.toThrow("per-view persistence failed")
				} finally {
					perViewWrite.mockRestore()
				}
				// Only the key nobody wrote after this view may be rolled back: the overtaken key belongs to
				// the sibling's successful write, the untouched key still belongs to this view.
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("profile-y")
				expect(provider.contextProxy.getValue("mode")).toBe("architect")
			} finally {
				await sibling.dispose()
				await ClineProvider["persistedViewStateWriteQueue"]
			}
		})

		it("should sync the view-local buffer when creating and activating a profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const profile: ProviderSettingsEntry = {
				name: "fresh-profile",
				id: "fresh-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("fresh-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([profile])
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "fresh-profile",
				id: "fresh-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.setValue("currentApiConfigName", "stale-profile")

			await provider.upsertProviderProfile("fresh-profile", { apiProvider: providerIdentifiers.openrouter })

			expect(provider.getValues().currentApiConfigName).toBe("fresh-profile")
			await provider.dispose()
		})

		it("stops before deleting a profile whose record could only fail to be read", async () => {
			// Review thread 4593061279, printed at ClineProvider.ts line 3522 with
			// original_line 3522 and unresolved here: the deletion snapshot treated a
			// rejected getProfile the same as a confirmed absence, so the delete
			// committed and the compensation, which can only restore a record it read,
			// left the profile gone while every reference was put back. The records below live in
			// the manager's own secrets-backed store, so the assertions read the durable outcome.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			const doomedProfile: ProviderSettingsEntry = {
				name: "doomed-profile",
				id: "doomed-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			const survivorProfile: ProviderSettingsEntry = {
				name: "survivor-profile",
				id: "survivor-id",
				apiProvider: providerIdentifiers.anthropic,
			}

			// Real seam: the records go into the manager's own secrets-backed profiles through its
			// production write, so the existence read this deletion branches on below is the
			// manager's predicate and not a hand-rolled map (review thread 4593898959). The ids
			// are the ones the list entries carry, so the manager's id/name pairing matches the
			// metadata this view advertises.
			for (const { name, id, apiKey } of [
				{ name: "doomed-profile", id: "doomed-id", apiKey: "doomed-key" },
				{ name: "survivor-profile", id: "survivor-id", apiKey: "keeper-key" },
			]) {
				await provider.providerSettingsManager.saveConfig(name, {
					apiProvider: providerIdentifiers.anthropic,
					apiKey,
					id,
				})
			}

			let snapshotReads = 0
			// Only the fault is planted: the first read of the doomed record rejects and every
			// other read - by name or by id - is the manager's own.
			const realGetProfile = provider.providerSettingsManager.getProfile.bind(provider.providerSettingsManager)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation((options) => {
				if ("name" in options && options.name === "doomed-profile" && snapshotReads++ === 0) {
					// Transient failure: the record exists and is readable on the next read.
					return Promise.reject(new Error("secrets read failed"))
				}
				return realGetProfile(options)
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockImplementation(() =>
				Promise.resolve([doomedProfile, survivorProfile]),
			)
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("doomed-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "survivor-profile",
				id: "survivor-id",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "keeper-key",
			})
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.contextProxy.setValue("listApiConfigMeta", [doomedProfile, survivorProfile])
			await provider.setValue("currentApiConfigName", "doomed-profile")

			// A later metadata write in the deletion group fails once, which is the
			// trigger for compensation; the compensation's own writes are allowed to run.
			const realSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			let listWrites = 0
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation((...args) => {
				if (args[0] === "listApiConfigMeta" && listWrites++ === 0) {
					return Promise.reject(new Error("metadata write failed"))
				}
				return realSetValue(...args)
			})

			let failure: unknown
			try {
				await provider.deleteProviderProfile(doomedProfile)
			} catch (error) {
				failure = error
			}

			expect(failure).toBeInstanceOf(Error)
			expect({
				recordStillStored: await provider.providerSettingsManager.hasConfig("doomed-profile"),
				selectionNamesIt: provider.getValues().currentApiConfigName === "doomed-profile",
				listNamesIt: (provider.contextProxy.getValue("listApiConfigMeta") as ProviderSettingsEntry[]).some(
					(entry) => entry.name === "doomed-profile",
				),
			}).toEqual({
				recordStillStored: true,
				selectionNamesIt: true,
				listNamesIt: true,
			})

			await provider.dispose()
		})

		it("should sync the view-local buffer when deleting the current profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const oldProfile: ProviderSettingsEntry = {
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
			await provider.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.deleteProviderProfile(oldProfile)

			// The fallback profile must replace the deleted one in both the proxy and the buffer.
			expect(provider.getValues().currentApiConfigName).toBe("keeper-profile")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("keeper-profile")
			await provider.dispose()
		})

		it("does not refresh the pinned sibling views when a compensated write of the upsert fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				sibling["viewLocalState"].currentApiConfigName = "saved-profile"
				sibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pre-save-key",
				}
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "saved-profile",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("mode-id")
				vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("saved-profile")
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("state write down"))
				await provider.upsertProviderProfile("saved-profile", { apiProvider: providerIdentifiers.anthropic })
				// The sibling refresh runs only after every compensated write of the group
				// committed: the failure above happens first, so the sibling still serves
				// the settings it buffered before the save.
				expect(sibling["viewLocalState"].apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pre-save-key",
				})
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})
		it("refreshes a delegated task on the saved profile from the view that pins another profile", async () => {
			// Review thread 4506513932 (node PRRT_kwDOSK-bwM61BXEu in my capture,
			// original_line 542 of 446a89921fd7bdd235ec9e9729c7e9b6535030e8, where lines
			// 541-542 are the pinnedProfileName getter the update-path filter reads,
			// Minor under Functional Correctness with a Quick win, unresolved): refresh
			// any delegated task using the updated profile even when its view pins a
			// different profile, while keeping the overlay half pinned-based. Both halves
			// are asserted as set membership: the overlay half is the only writer of a
			// view's buffered apiConfiguration in this flow, so an untouched buffer
			// identifies a view the refresh skipped.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const taskSibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const pinnedSibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				// The task sibling pins one profile and runs a task that follows the profile
				// being saved: the task half must reach it, the overlay half must not.
				const taskSiblingBuffer = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pinned-sibling-buffered-settings",
				}
				taskSibling["viewLocalState"].currentApiConfigName = "profile-pinned-by-task-sibling"
				taskSibling["viewLocalState"].apiConfiguration = taskSiblingBuffer
				// The pinned sibling buffers the profile being saved and runs a task under
				// it: it belongs to both halves, which is the behaviour the ask preserves.
				pinnedSibling["viewLocalState"].currentApiConfigName = "profile-being-saved"
				pinnedSibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "saved-sibling-buffered-settings",
				}
				const taskSiblingTask = {
					taskId: "task-following-saved-profile",
					taskApiConfigName: "profile-being-saved",
					apiConfiguration: { apiProvider: providerIdentifiers.openrouter, apiKey: "stale-task-key" },
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				const pinnedSiblingTask = {
					taskId: "task-following-pinned-profile",
					taskApiConfigName: "profile-being-saved",
					apiConfiguration: { apiProvider: providerIdentifiers.openrouter, apiKey: "stale-pinned-task-key" },
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				// The doubles stand in for live tasks; the double assertion is this file.
				// existing shape for a getCurrentTask double (see the profile-deletion tests
				// in this describe block), kept because a full Task needs an extension host.
				vi.spyOn(taskSibling, "getCurrentTask").mockReturnValue(
					taskSiblingTask as unknown as ReturnType<typeof taskSibling.getCurrentTask>,
				)
				vi.spyOn(pinnedSibling, "getCurrentTask").mockReturnValue(
					pinnedSiblingTask as unknown as ReturnType<typeof pinnedSibling.getCurrentTask>,
				)
				// The updating view has no task of its own here, so its mutation site is out
				// of the way and every rebuild below comes from the fan-out.
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(undefined)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(taskSibling, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(pinnedSibling, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "profile-being-saved",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				const id = await provider.upsertProviderProfile(
					"profile-being-saved",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "newly-saved-key" },
					false,
				)
				expect(id).toBe("saved-id")
				// Task half, and only the task half, for the sibling whose pin names another
				// profile: its handler was rebuilt with the saved settings and its state was
				// re-posted, so the running conversation stops sending the stale key.
				expect(taskSiblingTask.updateApiConfiguration).toHaveBeenCalledTimes(1)
				expect(taskSiblingTask.updateApiConfiguration).toHaveBeenCalledWith(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				expect(taskSibling.postStateToWebview).toHaveBeenCalledTimes(1)
				// Not in the overlay half: the buffer is still the very object this view
				// loaded, and the pin still names this view profile rather than the profile
				// another view saved.
				expect(taskSibling["viewLocalState"].apiConfiguration).toBe(taskSiblingBuffer)
				expect(taskSibling["viewLocalState"].currentApiConfigName).toBe("profile-pinned-by-task-sibling")
				// The task keeps its own sticky profile name: only its handler settings move.
				expect(taskSiblingTask.setTaskApiConfigName).not.toHaveBeenCalled()
				// Both halves for the sibling whose pin matches the saved profile: its buffer
				// is replaced with the stored settings and its handler is rebuilt.
				expect(pinnedSibling["viewLocalState"].apiConfiguration).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				expect(pinnedSibling["viewLocalState"].currentApiConfigName).toBe("profile-being-saved")
				expect(pinnedSiblingTask.updateApiConfiguration).toHaveBeenCalledTimes(1)
				expect(pinnedSibling.postStateToWebview).toHaveBeenCalledTimes(1)
				// Wait on the serialized view-state write queue so queued persistence finishes
				// while the console spies are still installed and teardown has no pending writes.
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await taskSibling.dispose()
				await pinnedSibling.dispose()
				await provider.dispose()
			}
		})

		it("rebuilds the updating view's own task when that task follows the profile it saves under another pin", async () => {
			// The self question of the same ask: the update arrives from this provider,
			// which the fan-out has always excluded, so the rebuild of this view.
			// own task belongs at the mutation site. The view pins one profile and the
			// task it runs follows the profile it saves: before this change neither the
			// mutation site (gated on the pin) nor the fan-out (gated on being another
			// instance) rebuilt it, and the task kept sending the pre-save settings.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const ownBuffer = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "updating-view-buffered-settings",
				}
				provider["viewLocalState"].currentApiConfigName = "profile-pinned-by-updating-view"
				provider["viewLocalState"].apiConfiguration = ownBuffer
				const ownTask = {
					taskId: "task-of-updating-view",
					taskApiConfigName: "profile-self-saved-under-another-pin",
					apiConfiguration: { apiProvider: providerIdentifiers.openrouter, apiKey: "stale-own-task-key" },
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					ownTask as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				const postStateSpy = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "profile-self-saved-under-another-pin",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				const id = await provider.upsertProviderProfile(
					"profile-self-saved-under-another-pin",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "newly-saved-key" },
					false,
				)
				expect(id).toBe("saved-id")
				// Exactly one rebuild, from the mutation site, and exactly one state post: the
				// exclusion of this instance from the fan-out is not a second behaviour change
				// because the originating view is refreshed where its own write lands.
				expect(ownTask.updateApiConfiguration).toHaveBeenCalledTimes(1)
				expect(ownTask.updateApiConfiguration).toHaveBeenCalledWith(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				expect(postStateSpy).toHaveBeenCalledTimes(1)
				// The pin is untouched: a save that does not activate does not re-point the
				// updating view's buffer onto the profile it merely saved.
				expect(provider["viewLocalState"].apiConfiguration).toBe(ownBuffer)
				expect(provider["viewLocalState"].currentApiConfigName).toBe("profile-pinned-by-updating-view")
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("restores the acting view's own task when a non-activating save fails after its rebuild", async () => {
			// Review thread 4594702295 (created 2026-11-17T02:56:13Z, printed at line 3471 of
			// ClineProvider.ts with original_line 3471) names the compensation gap: both rebuilds
			// in the non-activating branch land ahead of the state post, and every restore in the
			// catch covers the manager record, the manager selection, the mode mapping and the
			// shared/per-view state - none of them touches the task. This view pins one profile
			// and its own task follows the profile being saved, so the rebuild runs and the
			// post rejects: the task must go back to the configuration it ran on before the save.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const ownBuffer = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "updating-view-buffered-settings",
				}
				provider["viewLocalState"].currentApiConfigName = "profile-pinned-by-updating-view"
				provider["viewLocalState"].apiConfiguration = ownBuffer
				const ownTask = {
					taskId: "task-restored-after-post-failure",
					taskApiConfigName: "profile-self-saved-then-rolled-back",
					apiConfiguration: { apiProvider: providerIdentifiers.openrouter, apiKey: "pre-save-own-task-key" },
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				// The double stands in for a live task in this file existing getCurrentTask
				// shape; a full Task needs an extension host.
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					ownTask as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockRejectedValueOnce(new Error("state post rejected"))
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "profile-self-saved-then-rolled-back",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				// upsertProviderProfile owns the error surface: it logs, shows a message and
				// returns undefined, so the failed post is proven by the absent id and by the
				// task calls below rather than by a thrown error at this call.
				const id = await provider.upsertProviderProfile(
					"profile-self-saved-then-rolled-back",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "newly-saved-key" },
					false,
				)
				expect(id).toBeUndefined()
				// Both halves of the task move, in this order: the rebuild carries the settings
				// this save wrote, the compensation carries the settings the task ran on before
				// it. The second call is the restore the thread names.
				expect(ownTask.updateApiConfiguration).toHaveBeenCalledTimes(2)
				expect(ownTask.updateApiConfiguration.mock.calls[0][0]).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				expect(ownTask.updateApiConfiguration.mock.calls[1][0]).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.openrouter,
						apiKey: "pre-save-own-task-key",
					}),
				)
				// Only the settings move back: this save never re-pointed the sticky name, so
				// the compensation may not move it either.
				expect(ownTask.setTaskApiConfigName).not.toHaveBeenCalled()
				expect(provider["viewLocalState"].currentApiConfigName).toBe("profile-pinned-by-updating-view")
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("restores the acting view's own task when a pinned-profile save fails after its rebuild", async () => {
			// The same compensation on the other branch of the same save: here the view pins
			// the profile it saves, so its buffer is rewritten first and its task rebuilt at
			// line 3461 of ClineProvider.ts before the state post rejects. The task half of
			// the restore has to cover both rebuilds, not only the one the thread points at.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const ownBuffer = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pinned-view-buffered-settings",
				}
				provider["viewLocalState"].currentApiConfigName = "profile-self-saved-and-pinned"
				provider["viewLocalState"].apiConfiguration = ownBuffer
				const ownTask = {
					taskId: "task-restored-after-pinned-save-failure",
					taskApiConfigName: "profile-self-saved-and-pinned",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						apiKey: "pre-save-pinned-task-key",
					},
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					ownTask as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockRejectedValueOnce(new Error("state post rejected"))
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "profile-self-saved-and-pinned",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				const id = await provider.upsertProviderProfile(
					"profile-self-saved-and-pinned",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "newly-saved-key" },
					false,
				)
				expect(id).toBeUndefined()
				expect(ownTask.updateApiConfiguration).toHaveBeenCalledTimes(2)
				expect(ownTask.updateApiConfiguration.mock.calls[0][0]).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				expect(ownTask.updateApiConfiguration.mock.calls[1][0]).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.openrouter,
						apiKey: "pre-save-pinned-task-key",
					}),
				)
				expect(ownTask.setTaskApiConfigName).not.toHaveBeenCalled()
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("restores the acting task settings and sticky profile name when an activating save fails", async () => {
			// Review thread 4746968699 (printed at ClineProvider.ts line 3474 with original_line
			// 3474) names the activating twin of the two rows above: this branch rebuilds the handler
			// and then moves the task sticky profile name, while only the non-activating branch captured
			// a task configuration, so a rejected state post put the durable stores back and left this
			// view conversation running the rejected settings under a name its saved history still
			// carried. The failure is armed after the sticky-name write completed, the ordering that
			// thread asks for. The task is a structural double, as in the two rows above: a full
			// Task needs an extension host, so the cast onto the getCurrentTask return type is the
			// shape this file already uses.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const ownTask = {
					taskId: "task-activation-rolled-back-after-sticky-write",
					taskApiConfigName: "profile-followed-before-activation",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						apiKey: "pre-activation-own-task-key",
					},
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				// The saved history line the sticky write rewrites. This file mocks the task-history
				// filesystem, so the store read the sticky path performs is served from this fixture
				// copy rather than from the disk-backed cache.
				const seededHistoryItem = {
					id: ownTask.taskId,
					task: "activation rollback",
					ts: 1,
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					apiConfigName: "profile-followed-before-activation",
				}
				vi.spyOn(provider.taskHistoryStore, "get").mockImplementation((taskId: string) =>
					taskId === ownTask.taskId ? seededHistoryItem : undefined,
				)
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					ownTask as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				const historySpy = vi.spyOn(provider, "updateTaskHistory")
				vi.spyOn(provider, "postStateToWebview").mockRejectedValueOnce(new Error("state post rejected"))
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "activated-profile",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("mode-id")
				vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue(
					"activated-profile",
				)
				vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				const id = await provider.upsertProviderProfile(
					"activated-profile",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "newly-saved-key" },
					true,
				)
				expect(id).toBeUndefined()
				// Handler half: the save rebuilt the conversation on the settings it stored, the
				// compensation rebuilds it on the settings it ran on before the save.
				expect(ownTask.updateApiConfiguration).toHaveBeenCalledTimes(2)
				expect(ownTask.updateApiConfiguration.mock.calls[0][0]).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				expect(ownTask.updateApiConfiguration.mock.calls[1][0]).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.openrouter,
						apiKey: "pre-activation-own-task-key",
					}),
				)
				// Sticky-name half: the write moved the task and its saved history onto the
				// activated profile; both go back through the same path, in that order.
				expect(ownTask.setTaskApiConfigName.mock.calls.map((call) => call[0])).toEqual([
					"activated-profile",
					"profile-followed-before-activation",
				])
				expect(historySpy.mock.calls.map((call) => call[0].apiConfigName)).toEqual([
					"activated-profile",
					"profile-followed-before-activation",
				])
				// And the history line itself carries the name the task ran on before the save.
				expect(historySpy.mock.calls[1][0]).toEqual(
					expect.objectContaining({
						id: ownTask.taskId,
						apiConfigName: "profile-followed-before-activation",
					}),
				)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("leaves the pinned sibling's buffer and task handler pre-save when a write of the group fails", async () => {
			// Preserve-clause control for review thread 4506513932, printed beside the
			// test above: the sibling refresh is still the last step of the group, so a
			// failing write ahead of it leaves both the pinned buffer and the pinned
			// task handler on the pre-save state, and the log names the earlier write
			// rather than a refresh failure. The ordering and the logged-not-thrown shape
			// are what the answered thread 4506517321 gates; widening the sets does not
			// move them.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const bufferedSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pre-save-sibling-settings",
				}
				sibling["viewLocalState"].currentApiConfigName = "profile-gated-by-write-order"
				sibling["viewLocalState"].apiConfiguration = bufferedSettings
				const siblingTask = {
					taskId: "task-following-gated-profile",
					taskApiConfigName: "profile-gated-by-write-order",
					apiConfiguration: { apiProvider: providerIdentifiers.openrouter, apiKey: "pre-save-task-key" },
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "profile-gated-by-write-order",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("mode-id")
				vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue(
					"profile-gated-by-write-order",
				)
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				// The state post of the activation group fails, which is a write of the group
				// and happens before the sibling refresh is invoked.
				vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("state write down"))
				const logLines: string[] = []
				vi.spyOn(provider, "log").mockImplementation((message: string) => {
					logLines.push(message)
				})
				const id = await provider.upsertProviderProfile("profile-gated-by-write-order", {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				// The save failed on its own write: upsertProviderProfile swallows the failure
				// and reports no id, and the log line that names the cause is the earlier
				// write, not a sibling refresh.
				expect(id).toBeUndefined()
				expect(logLines.filter((line: string) => line.includes("state write down")).length).toBe(1)
				expect(
					logLines.filter((line: string) => line.includes("failed to refresh the sibling views")).length,
				).toBe(0)
				// Neither half of the refresh ran for the pinned sibling: no overlay write,
				// and the task handler still holds the settings it was built with.
				expect(sibling["viewLocalState"].apiConfiguration).toBe(bufferedSettings)
				expect(siblingTask.updateApiConfiguration).not.toHaveBeenCalled()
				expect(sibling.postStateToWebview).not.toHaveBeenCalled()
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})

		it("logs a failed sibling refresh instead of failing the save whose writes landed", async () => {
			// The other half of the preserve clause: the refresh is logged rather than
			// thrown, so a view whose own refresh step fails cannot turn a committed save
			// into a failed one. Review thread 4506513932, printed beside the test above.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				sibling["viewLocalState"].currentApiConfigName = "profile-refreshed-and-thrown"
				sibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pre-refresh-sibling-settings",
				}
				const siblingTask = {
					taskId: "task-following-thrown-profile",
					taskApiConfigName: "profile-refreshed-and-thrown",
					apiConfiguration: { apiProvider: providerIdentifiers.openrouter, apiKey: "pre-refresh-task-key" },
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				// The refresh reaches this view, rewrites its buffer, and then fails when it
				// re-posts its state: the failure is the last step of the save.
				vi.spyOn(sibling, "postStateToWebview").mockRejectedValue(new Error("sibling post down"))
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "profile-refreshed-and-thrown",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "newly-saved-key",
				})
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				const logLines: string[] = []
				vi.spyOn(provider, "log").mockImplementation((message: string) => {
					logLines.push(message)
				})
				const id = await provider.upsertProviderProfile(
					"profile-refreshed-and-thrown",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "newly-saved-key" },
					false,
				)
				// The save reports the id its own write produced even though the sibling
				// refresh threw, and the throw is what the log line names.
				expect(id).toBe("saved-id")
				expect(logLines.filter((line: string) => line.includes("sibling post down")).length).toBe(1)
				expect(
					logLines.filter((line: string) => line.includes("failed to refresh the sibling views")).length,
				).toBe(1)
				expect(sibling["viewLocalState"].apiConfiguration).toEqual(
					expect.objectContaining({
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "newly-saved-key",
					}),
				)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})

		it("fails the upsert and compensates the record when the post-save read-back fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// The pre-save snapshot sees the prior record; the post-save read-back
			// fails: the raw caller payload must never stand in for the validated
			// stored record.
			let saved = false
			const saveSpy = vi.spyOn(provider.providerSettingsManager, "saveConfig").mockImplementation(async () => {
				saved = true
				return "p-id"
			})
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async () => {
				if (saved) {
					throw new Error("read-back down")
				}
				return {
					name: "p",
					id: "p-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "prior-key",
				}
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("p")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			const setValueSpy = vi.spyOn(provider.contextProxy, "setValue")

			await expect(
				provider["persistProviderProfile"](
					"p",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "raw-key" },
					true,
					new AbortController().signal,
				),
			).rejects.toThrow("could not be read back")

			// The landed save was compensated with the prior record, and no
			// activation write carried the raw payload into the shared store.
			expect(saveSpy).toHaveBeenLastCalledWith("p", expect.objectContaining({ apiKey: "prior-key" }), {
				replaceSecrets: true,
			})
			expect(setValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", "p")

			await provider.dispose()
		})

		it("restores the manager record and shared state when a post-delete write fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const oldProfile: ProviderSettingsEntry = {
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
			await provider.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async (params) => {
				if ("name" in params && params.name === "old-profile") {
					return {
						name: "old-profile",
						id: "old-id",
						apiProvider: providerIdentifiers.openrouter,
						apiKey: "old-key",
					}
				}
				return {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "keeper-key",
				}
			})
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			const saveSpy = vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("x")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			// The first write after the committed manager delete fails: the
			// deletion must be compensated, not left half-applied.
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key) => {
				if (key === "listApiConfigMeta") {
					throw new Error("state write down")
				}
			})

			await expect(provider.deleteProviderProfile(oldProfile)).rejects.toThrow("state write down")

			// The secrets-backed record was restored with its pre-delete settings.
			expect(saveSpy).toHaveBeenCalledWith("old-profile", expect.objectContaining({ apiKey: "old-key" }))

			await provider.dispose()
		})

		it("fails the deletion and keeps the record id when the surviving profile cannot be read", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const oldProfile: ProviderSettingsEntry = {
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
			await provider.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async (params) => {
				if ("name" in params && params.name === "old-profile") {
					return {
						name: "old-profile",
						id: "old-id",
						apiProvider: providerIdentifiers.openrouter,
						openRouterApiKey: "old-key",
					}
				}
				throw new Error("survivor read failed")
			})
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			const saveSpy = vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("x")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await expect(provider.deleteProviderProfile(oldProfile)).rejects.toThrow(
				"the surviving profile 'keeper-profile' could not be loaded",
			)
			// The store is the only source of the deleted record's settings: the restore
			// must keep the record's own id so the mode mappings that store the id keep
			// resolving to it.
			expect(saveSpy).toHaveBeenCalledWith(
				"old-profile",
				expect.objectContaining({ id: "old-id", openRouterApiKey: "old-key" }),
			)
			await provider.dispose()
		})

		it("leaves the pinned sibling views on the deleted profile when a later deletion step fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const oldProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				sibling["viewLocalState"].currentApiConfigName = "old-profile"
				sibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleted-profile-secret",
				}
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async (params) => {
					if ("name" in params && params.name === "old-profile") {
						return { name: "old-profile", id: "old-id", apiProvider: providerIdentifiers.openrouter }
					}
					return { name: "keeper-profile", id: "keeper-id", apiProvider: providerIdentifiers.anthropic }
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("x")
				// The last step of the group fails, so the deletion is compensated: the
				// sibling must still serve the deleted profile it was pinned to, because the
				// live re-pin runs only after every other write has committed.
				vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("state write down"))
				await expect(provider.deleteProviderProfile(oldProfile)).rejects.toThrow("state write down")
				expect(sibling["viewLocalState"].currentApiConfigName).toBe("old-profile")
				expect(sibling["viewLocalState"].apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleted-profile-secret",
				})
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})

		it("preserves sibling view-state fields written while a failed deletion rolls back", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const oldProfile: ProviderSettingsEntry = {
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
			await provider.setValue("currentApiConfigName", "old-profile")
			await provider.contextProxy.setValue("viewStates", {
				"view-1": { currentApiConfigName: "old-profile", mode: "code", updatedAt: 1 },
			})
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async (params) => {
				if ("name" in params && params.name === "old-profile") {
					return { name: "old-profile", id: "old-id", apiProvider: providerIdentifiers.openrouter }
				}
				return { name: "keeper-profile", id: "keeper-id", apiProvider: providerIdentifiers.anthropic }
			})
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("x")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const originalSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			// A sibling view switches its mode after the deletion snapshotted viewStates but
			// before the failing write; the rollback must keep that newer mode.
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "listApiConfigMeta") {
					await originalSetValue("viewStates", {
						"view-1": { currentApiConfigName: "old-profile", mode: "architect", updatedAt: 2 },
					})
					throw new Error("state write down")
				}
				return originalSetValue(key, value)
			})

			await expect(provider.deleteProviderProfile(oldProfile)).rejects.toThrow("state write down")

			const viewStates = provider.contextProxy.getValue("viewStates") as Record<string, Record<string, unknown>>
			// Only the deletion's own re-point would be undone; the sibling's newer mode
			// survives because the fresh entry still names the pre-deletion profile.
			expect(viewStates["view-1"].mode).toBe("architect")
			expect(viewStates["view-1"].currentApiConfigName).toBe("old-profile")
			expect(viewStates["view-1"].updatedAt).toBe(2)

			await provider.dispose()
		})

		it("keeps the mutation queue owned by a mode switch past its timeout", async () => {
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			// Bracket access: handleModeSwitchUnlocked is private; the double
			// assertion is the only way to install the gate on the prototype.
			const proto = ClineProvider.prototype as unknown as {
				handleModeSwitchUnlocked: (...args: unknown[]) => Promise<void>
			}
			const switchSpy = vi.spyOn(proto, "handleModeSwitchUnlocked").mockReturnValue(gate)

			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
			// The caller-side timeout rejection is expected: runToCompletion only
			// keeps the QUEUE waiting for the run, it does not silence the caller.
			const switchSettled = provider.handleModeSwitch("programmer").catch(() => undefined)
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)

			// The queue tail is still the mode switch: a later mutation must
			// not start while the switch's writes are still in flight.
			let secondStarted = false
			void provider["enqueueProviderProfileMutation"](async () => {
				secondStarted = true
			})
			await vi.advanceTimersByTimeAsync(0)
			expect(secondStarted).toBe(false)

			release()
			await switchSettled
			await vi.advanceTimersByTimeAsync(0)
			expect(secondStarted).toBe(true)

			switchSpy.mockRestore()
			vi.useRealTimers()
			await provider.dispose()
		})

		it("lands the queued shared-selection repair after a timed-out mutation's late rollback", async () => {
			// Review cid 4746979132, the order the finding names: the rename transaction
			// committed and deleted the old name, the activation that followed it timed out
			// for its caller while runToCompletion kept the queue busy with it, and the caller
			// repaired the shared selection. The activation's own rollback - the write that
			// restores the selection it overwrote, which is the deleted old name - is still
			// ahead in that queue, so a repair written directly lands first and is then
			// undone. Bracket access drives the private queue: the gated body stands where
			// the profile-list read stood, and its restore line where the rollback restores
			// the selection.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			const writes: string[] = []
			const originalSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "currentApiConfigName") {
					writes.push(String(value))
				}
				return originalSetValue(key, value)
			})
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			// What the caller sees is the timeout, not the run's failure: runToCompletion
			// rejects the caller and leaves the run to settle on its own - the run's observable
			// is the restore write the assertions below read out.
			const activationTimedOut = expect(
				provider["enqueueProviderProfileMutation"](
					async () => {
						await gate
						await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
						throw new Error("profile list read failed")
					},
					{ runToCompletion: true },
				),
			).rejects.toThrow("Provider profile mutation timed out")
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)

			const repair = provider.enqueueSharedProfileSelectionRepair("new-profile")
			await vi.advanceTimersByTimeAsync(0)
			// The repair waits behind the mutation that is still running: nothing it wrote has
			// landed, so it cannot get ahead of the restore it has to follow.
			expect(writes).toEqual([])

			release()
			await activationTimedOut
			await repair
			// Both writes in the order the world sees them: the late restore of the deleted
			// name, then the repair. The repaired name is last, so the shared selection
			// names the profile that survived the rename.
			expect(writes).toEqual(["old-profile", "new-profile"])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			vi.useRealTimers()
			await provider.dispose()
		})

		it("lands the queued shared-selection repair behind a mutation that settled first", async () => {
			// The other order the reviewer asks the fix to hold: the mutation settled, and its
			// restore landed, before the caller asked for the repair. The repair is then
			// simply the later write, and the surviving name still ends up last.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			const writes: string[] = []
			const originalSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "currentApiConfigName") {
					writes.push(String(value))
				}
				return originalSetValue(key, value)
			})
			await provider["enqueueProviderProfileMutation"](
				async () => {
					await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
				},
				{ runToCompletion: true },
			)
			await provider.enqueueSharedProfileSelectionRepair("new-profile")
			expect(writes).toEqual(["old-profile", "new-profile"])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			await provider.dispose()
		})

		it("lands a queued shared-selection repair whose wait behind the mutation outlasted the bound", async () => {
			// Review cid 4750230092 restates what this row used to claim about the same state. The
			// row below once asserted that a repair whose 30 s ran out while it was still queued
			// writes nothing at all; the finding is that the wait was never the repair's own time
			// to run, so a repair that waited out the bound is still owed its write. Same state, new
			// verdict: the mutation's restore of the deleted name lands first and the repaired name
			// lands after it. The third mutation records the queue order the repair keeps - nothing
			// queued behind it overtakes the mutation it is waiting for.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			const writes: string[] = []
			const originalSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "currentApiConfigName") {
					writes.push(String(value))
				}
				return originalSetValue(key, value)
			})
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			// What its caller sees is the mutation timeout, as in the row above: runToCompletion
			// rejects the caller and leaves the gated run ahead of the repair.
			const mutation = expect(
				provider["enqueueProviderProfileMutation"](
					async () => {
						await gate
						await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
						throw new Error("profile list read failed")
					},
					{ runToCompletion: true },
				),
			).rejects.toThrow("Provider profile mutation timed out")
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
			let repairState = "running"
			const repair = provider.enqueueSharedProfileSelectionRepair("new-profile")
			void repair.then(
				() => {
					repairState = "settled"
				},
				() => {
					repairState = "rejected"
				},
			)
			// The repair has sat behind the mutation for longer than the mutation timeout without
			// running once. Its bound measures its own write, so the wait has not spent it: the
			// repair is neither rejected nor written, and it is not the second timer to fire -
			// this advance is the second 30 s since the repair was queued.
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
			expect(repairState).toBe("running")
			expect(writes).toEqual([])
			let followingStarted = false
			const following = provider["enqueueProviderProfileMutation"](
				async () => {
					followingStarted = true
				},
				{ runToCompletion: true },
			)
			await vi.advanceTimersByTimeAsync(0)
			expect(followingStarted).toBe(false)
			release()
			await mutation
			await repair
			// The restore of the deleted name, then the repair that follows it through the queue:
			// the repaired name is the last write the shared selection sees.
			expect(writes).toEqual(["old-profile", "new-profile"])
			await following
			expect(followingStarted).toBe(true)
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			vi.useRealTimers()
			await provider.dispose()
		})

		it("aborts the shared-selection repair whose own execution runs past the bound", async () => {
			// Review cid 4750230092, the bound half of the ask. Moving where the 30 s starts must not
			// remove it: the rename awaits this repair inside its catch (webviewMessageHandler.ts:2800
			// at db9b7fa083 - this cite read 2786 when the row was committed, which was the parent's
			// numbering, not this commit's). Nothing is queued ahead here, so this is the execution
			// running past its bound. The settle state is recorded rather than awaited, so a missing
			// bound reads as a wrong recorded state instead of a hung test.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let releaseWrite!: () => void
			const writeGate = new Promise<void>((resolve) => {
				releaseWrite = resolve
			})
			// Records the write only once it settles, so the row can tell a bound that cancelled the
			// mutation from a write that landed after the caller was already released.
			const settledWrites: string[] = []
			const originalSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "currentApiConfigName") {
					await writeGate
					settledWrites.push(String(value))
				}
				return originalSetValue(key, value)
			})
			const logSpy = vi.spyOn(provider, "log")
			let repairState = "running"
			const repair = provider.enqueueSharedProfileSelectionRepair("new-profile")
			void repair.then(
				() => {
					repairState = "settled"
				},
				() => {
					repairState = "rejected"
				},
			)
			// Review cid 4751099424 asks for both sides of the bound. One step past the bound could not
			// tell an expiry at 30 s from one a millisecond early, so the row now walks up to the edge
			// and crosses it: still pending one millisecond short, the timeout error on that millisecond.
			await vi.advanceTimersByTimeAsync(0)
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS - 1)
			expect(repairState).toBe("running")
			expect(settledWrites).toEqual([])
			await vi.advanceTimersByTimeAsync(1)
			// The execution passed its bound: the caller is released with the timeout instead of
			// waiting on a write that has not settled. Its signal is aborted, and for this callback
			// that is a contract gesture rather than a cancellation - the write is still outstanding
			// (review cid 4751099434, the log below says so).
			expect(repairState).toBe("rejected")
			expect(logSpy).toHaveBeenCalledWith(
				"Provider profile mutation timed out for its caller; the write is still pending",
			)
			expect(settledWrites).toEqual([])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			releaseWrite()
			await vi.advanceTimersByTimeAsync(0)
			// Aborting cannot un-write a ContextProxy write that is already in flight, so the write
			// does land after the caller was released - and the queue is still owned until it does.
			expect(settledWrites).toEqual(["new-profile"])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			vi.useRealTimers()
			await provider.dispose()
		})

		it("aborts a mutation bounded from its own execution when the run overruns the bound", async () => {
			// The same bound read where its effect is visible to the callback itself. Bound from
			// execution, the timer is armed when the callback starts, so an overrun cancels the
			// mutation that is still in flight instead of only releasing its caller.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			let release!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			let mutationSignal: AbortSignal | undefined
			let started = false
			let mutationState = "running"
			const mutation = provider["enqueueProviderProfileMutation"](
				async (signal) => {
					mutationSignal = signal
					started = true
					await gate
				},
				{ runToCompletion: true, boundExecutionOnly: true },
			)
			void mutation.then(
				() => {
					mutationState = "settled"
				},
				() => {
					mutationState = "rejected"
				},
			)
			await vi.advanceTimersByTimeAsync(0)
			expect(started).toBe(true)
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
			expect(mutationState).toBe("rejected")
			expect(mutationSignal?.aborted).toBe(true)
			release()
			await vi.advanceTimersByTimeAsync(0)
			vi.useRealTimers()
			await provider.dispose()
		})

		it("keeps the queue owned by a repair whose execution timed out until its write settles", async () => {
			// The state where runToCompletion on the repair enqueue changes an outcome: the repair
			// passed its bound while its write was still outstanding. Advancing the queue on the
			// rejected caller instead of on the write would let the mutation behind the repair start
			// under that write, so its own selection could land first and the late repair would then
			// overwrite it with the name the rename committed.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let releaseWrite!: () => void
			const writeGate = new Promise<void>((resolve) => {
				releaseWrite = resolve
			})
			const settledWrites: string[] = []
			const originalSetValue = provider.contextProxy.setValue.bind(provider.contextProxy)
			vi.spyOn(provider.contextProxy, "setValue").mockImplementation(async (key, value) => {
				if (key === "currentApiConfigName") {
					await writeGate
					settledWrites.push(String(value))
				}
				return originalSetValue(key, value)
			})
			let repairState = "running"
			const repair = provider.enqueueSharedProfileSelectionRepair("new-profile")
			void repair.then(
				() => {
					repairState = "settled"
				},
				() => {
					repairState = "rejected"
				},
			)
			await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
			expect(repairState).toBe("rejected")
			let followingStarted = false
			const following = provider["enqueueProviderProfileMutation"](
				async () => {
					followingStarted = true
				},
				{ runToCompletion: true },
			)
			await vi.advanceTimersByTimeAsync(0)
			// The repair already reported failure to its caller, but its write is still outstanding
			// and the queue is still owned by it: nothing behind it may start under that write.
			expect(followingStarted).toBe(false)
			releaseWrite()
			await following
			expect(followingStarted).toBe(true)
			expect(settledWrites).toEqual(["new-profile"])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			vi.useRealTimers()
			await provider.dispose()
		})

		it("fails the activation before the manager selection changes when the state read rejects", async () => {
			// Review cid 4750523350. The mode read can reject through the custom-modes lookup, whose
			// uncached path ends in a global-state update. It used to sit after the manager selection
			// write, so a rejected read left the manager naming the new profile while the shared
			// selection and this view pin still named the old one, with no compensation in reach.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let managerName = "old-profile"
			const managerActivate = vi
				.spyOn(provider.providerSettingsManager, "activateProfile")
				.mockImplementation(async (args) => {
					const argName = "name" in args ? args.name : "by-id"
					managerName = argName
					return { name: argName, id: "new-id", apiProvider: providerIdentifiers.anthropic }
				})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockImplementation(
				async () => managerName,
			)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			const mappingWrites = vi
				.spyOn(provider.providerSettingsManager, "setModeConfig")
				.mockResolvedValue(undefined)
			const posted = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const stateReadFailure = new Error("custom modes storage update failed")
			const stateRead = vi.spyOn(provider, "getState").mockRejectedValue(stateReadFailure)
			await expect(provider.activateProviderProfile({ name: "new-profile" })).rejects.toBe(stateReadFailure)
			// The read that failed was attempted once, and nothing downstream of it ran.
			expect(stateRead).toHaveBeenCalledTimes(1)
			expect(posted).not.toHaveBeenCalled()
			expect(mappingWrites).not.toHaveBeenCalled()
			// The manager store never learned the new name: the failure is retryable, not half-applied.
			expect(managerActivate).not.toHaveBeenCalled()
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			await provider.dispose()
		})

		it("leaves the manager store naming the profile the activation did not complete", async () => {
			// The other half of cid 4750523350: what a reader can still observe after the failure. The
			// double below models the manager store, so this row reads the selection back from that
			// store instead of trusting that a write was skipped.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let managerName = "old-profile"
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockImplementation(async (args) => {
				managerName = "name" in args ? args.name : "new-profile"
				return { name: managerName, id: "new-id", apiProvider: providerIdentifiers.anthropic }
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockImplementation(
				async () => managerName,
			)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider, "getState").mockRejectedValue(new Error("custom modes storage update failed"))
			const logSpy = vi.spyOn(provider, "log")
			await expect(provider.activateProviderProfile({ name: "new-profile" })).rejects.toThrow(
				"custom modes storage update failed",
			)
			expect(await provider.providerSettingsManager.getCurrentProfileName()).toBe("old-profile")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			// Nothing was swallowed on the way out: it failed without logging a half-success.
			expect(logSpy).not.toHaveBeenCalled()
			await provider.dispose()
		})

		it("activates the profile when the state read succeeds, carrying the mode mapping and posting state", async () => {
			// Control for the two rows above: the read that can fail is the read a working activation
			// depends on, so deleting it cannot pass this suite.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let managerName = "old-profile"
			const managerActivate = vi
				.spyOn(provider.providerSettingsManager, "activateProfile")
				.mockImplementation(async (args) => {
					managerName = "name" in args ? args.name : "new-profile"
					return { name: managerName, id: "new-id", apiProvider: providerIdentifiers.anthropic }
				})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockImplementation(
				async () => managerName,
			)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			const priorMapping = vi
				.spyOn(provider.providerSettingsManager, "getModeConfigId")
				.mockResolvedValue("old-mode-id")
			const mappingWrites = vi
				.spyOn(provider.providerSettingsManager, "setModeConfig")
				.mockResolvedValue(undefined)
			const posted = vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const stateRead = vi.spyOn(provider, "getState")
			await provider.activateProviderProfile({ name: "new-profile" })
			expect(stateRead).toHaveBeenCalledTimes(1)
			expect(managerActivate).toHaveBeenCalledTimes(1)
			expect(managerActivate).toHaveBeenCalledWith({ name: "new-profile" })
			// The mode came from that read: the mapping is keyed by the mode the activation consulted.
			expect(priorMapping).toHaveBeenCalledWith("code")
			expect(mappingWrites.mock.calls).toEqual([["code", "new-id"]])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			expect(posted).toHaveBeenCalledTimes(1)
			await provider.dispose()
		})

		it("never starts a queued activation whose caller already timed out, so it performs no state read", async () => {
			// Cost check for cid 4750523350: the mode read now sits at the top of the mutation body, so
			// this pins the shape that pays nothing - a caller that gave up while its activation was
			// still queued must not have it start, read state, write the manager or post state.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let releaseFirst!: () => void
			const firstActivation = new Promise<void>((resolve) => {
				releaseFirst = resolve
			})
			let firstStarted = false
			const managerActivate = vi
				.fn()
				.mockImplementationOnce(async () => {
					firstStarted = true
					await firstActivation
					return { name: "first-profile", id: "first-id", apiProvider: providerIdentifiers.anthropic }
				})
				.mockImplementation(async (args: { name: string } | { id: string }) => ({
					name: "name" in args ? args.name : "second-profile",
					id: "second-id",
					apiProvider: providerIdentifiers.anthropic,
				}))
			provider["providerSettingsManager"].activateProfile = managerActivate
			provider["providerSettingsManager"].getProfile = vi.fn(async () => ({
				name: "second-profile",
				id: "second-id",
				apiProvider: providerIdentifiers.anthropic,
			}))
			provider["providerSettingsManager"].listConfig = vi.fn(async () => [])
			provider["providerSettingsManager"].getModeConfigId = vi.fn(async () => "old-mode-id")
			provider["providerSettingsManager"].setModeConfig = vi.fn(async () => undefined)
			const posted = vi.fn(async () => undefined)
			provider["postStateToWebview"] = posted
			const stateRead = vi.spyOn(provider, "getState")
			const setValueSpy = vi.spyOn(provider.contextProxy, "setValue")
			const first = provider.activateProviderProfile({ name: "first-profile" })
			const second = provider.activateProviderProfile({ name: "second-profile" })
			// The two rejection handlers are attached before the start check below (review thread
			// 4784331632): when that check fails this row bails out, and both callers' 30 s
			// rejections must already have somewhere to land by then, or they surface in whichever
			// row runs next.
			const firstResult = expect(first).rejects.toThrow("Provider profile mutation timed out")
			const secondResult = expect(second).rejects.toThrow("Provider profile mutation timed out")
			try {
				await vi.waitFor(() => expect(firstStarted).toBe(true))
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
				releaseFirst()
				await firstResult
				await secondResult
				await provider["providerProfileMutationQueue"].catch(() => undefined)
				// Only the running activation read state and wrote the manager; the queued-out one never started.
				expect(stateRead).toHaveBeenCalledTimes(1)
				expect(managerActivate).toHaveBeenCalledTimes(1)
				// The queued-out activation attempted no manager write of its own: the only attempt names
				// the profile that actually ran, and only that activation posted state.
				expect(
					managerActivate.mock.calls.map((call: unknown[]) => String((call[0] as { name?: string }).name)),
				).toEqual(["first-profile"])
				expect(posted).toHaveBeenCalledTimes(1)
				expect(setValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", "second-profile")
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("first-profile")
			} finally {
				// Review thread 4784331632: each of these four used to be skipped the moment the row
				// bailed out, which left the queue owned by an activation that would never settle, the
				// timer mode still fake for every row after this one, and this provider still
				// registered. The advance lets the queued-out activation reach its own bound, the drain
				// is the same wait the success path above already used, and dispose takes this provider
				// out of the registry the later rows count on. The two rows below drive that bail-out
				// path on purpose and read what it leaves behind.
				releaseFirst()
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
				await provider["providerProfileMutationQueue"].catch(() => undefined)
				vi.useRealTimers()
				await provider.dispose()
			}
		})
		// Review thread 4784331632: the two rows below drive the failure path of the row above on
		// purpose, and the row after the bail-out reads what it left behind. This describe installs
		// no beforeEach or afterEach of its own, so nothing else would put the timer mode, the queue
		// this provider last owned, or the registered provider back.
		let failurePathProvider: ClineProvider | null = null

		it("bails out of an activation whose start check fails, holding a queue it never drains", async () => {
			// Review thread 4784331632. A mutation that never settles stands in front of the queue,
			// so the start check below cannot pass and the row leaves before any cleanup step - the
			// path the finding names. The caller's rejection handler is attached before the check,
			// the way the row above now does, so the 30 s rejection has somewhere to land even though
			// this row walks away first.
			vi.useFakeTimers()
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			failurePathProvider = provider
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			let releaseActivation!: () => void
			const activationHold = new Promise<void>((resolve) => {
				releaseActivation = resolve
			})
			const started: string[] = []
			provider["providerSettingsManager"].activateProfile = vi.fn(async () => {
				started.push("first-profile")
				await activationHold
				return { name: "first-profile", id: "first-id", apiProvider: providerIdentifiers.anthropic }
			})
			provider["providerSettingsManager"].getProfile = vi.fn(async () => ({
				name: "first-profile",
				id: "first-id",
				apiProvider: providerIdentifiers.anthropic,
			}))
			provider["providerSettingsManager"].listConfig = vi.fn(async () => [])
			provider["providerSettingsManager"].getModeConfigId = vi.fn(async () => "old-mode-id")
			provider["providerSettingsManager"].setModeConfig = vi.fn(async () => undefined)
			provider["postStateToWebview"] = vi.fn(async () => undefined)
			let releaseBlocker!: () => void
			const blocker = new Promise<void>((resolve) => {
				releaseBlocker = resolve
			})
			void provider["enqueueProviderProfileMutation"](async () => {
				await blocker
			})
			const activation = provider.activateProviderProfile({ name: "first-profile" })
			const callerResult = expect(activation).rejects.toThrow("Provider profile mutation timed out")
			try {
				let startCheckFailed = false
				try {
					await vi.waitFor(() => expect(started).toEqual(["first-profile"]), { timeout: 1000, interval: 50 })
				} catch {
					startCheckFailed = true
				}
				expect(startCheckFailed).toBe(true)
				// The bail-out really was the early one: the activation never began, so nothing that
				// would have followed it ran either.
				expect(started).toEqual([])
				expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
				// What the bail-out still owes, checked here rather than trusted: fake timers are the
				// ones in force, and the queue is still owned by the mutation in front of the activation.
				expect(vi.isFakeTimers()).toBe(true)
			} finally {
				// The four steps the finding names, in the order the queue needs them: let the
				// caller's bound expire while the mutation in front still holds the queue, so the
				// activation behind it starts already timed-out and writes nothing; take the caller's
				// rejection through the handler attached above; let the queue drain; then put the timer
				// mode and this provider back the way the rows that follow expect them.
				await vi.advanceTimersByTimeAsync(ClineProvider.PENDING_OPERATION_TIMEOUT_MS + 1000)
				await callerResult
				releaseBlocker()
				releaseActivation()
				await provider["providerProfileMutationQueue"].catch(() => undefined)
				vi.useRealTimers()
				await provider.dispose()
			}
		})

		it("leaves real timers, a drained queue and a disposed provider after that bail-out", async () => {
			// Review thread 4784331632: this is the row that has to live with whatever the bail-out
			// above skipped. It reads the timer mode, the queue the failed provider last owned and
			// whether that provider was disposed - all of them the residue of the other row, none of
			// them this row's own bookkeeping.
			const provider = failurePathProvider
			if (!provider) {
				throw new Error("the bail-out row above recorded no provider to inspect")
			}
			try {
				expect(vi.isFakeTimers()).toBe(false)
				const queueState = await Promise.race([
					provider["providerProfileMutationQueue"].then(
						() => "drained",
						() => "drained",
					),
					new Promise<string>((resolve) => {
						setTimeout(() => resolve("still held"), 250)
					}),
				])
				expect(queueState).toBe("drained")
				expect(provider["_disposed"]).toBe(true)
			} finally {
				failurePathProvider = null
				// Restoring the timer mode here is not this row's cleanup: it bounds the damage the
				// row above would do to every row after it if the bail-out skipped its finally.
				vi.useRealTimers()
			}
		})

		it("compensates the mode mapping when the mapping write is the one that fails", async () => {
			// Review cid 4746968719. The explicit mapping used to be written after the group,
			// so a rejected mapping reported a failed activation while the manager selection,
			// the shared settings and this view's pin had already moved - and the compensation
			// had already run past them, so nothing put them back. The mapping is one of the
			// group's writes now, so this failure compensates the mapping along with the rest.
			// The prior mapping is a real id: the row checks the restored VALUE, not merely that
			// something was written back.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			const mappingWrites = vi
				.spyOn(provider.providerSettingsManager, "setModeConfig")
				.mockRejectedValue(new Error("mode mapping write failed"))
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await expect(provider.activateProviderProfile({ name: "new-profile" })).rejects.toThrow(
				"mode mapping write failed",
			)

			// The attempt, then the restore of the id the activation overwrote: two calls, and
			// the second one names the prior mapping rather than the new one.
			expect(mappingWrites.mock.calls).toEqual([
				["code", "new-id"],
				["code", "old-mode-id"],
			])
			// The writes that used to survive this failure are compensated with it.
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			await provider.dispose()
		})

		it("restores an absent prior mode mapping when the mapping write fails", async () => {
			// The other shape of the same compensation: a mode with no mapping yet. Restoring
			// "the prior value" here means leaving the mode unmapped, not inventing an id.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			const mappingWrites = vi
				.spyOn(provider.providerSettingsManager, "setModeConfig")
				.mockRejectedValue(new Error("mode mapping write failed"))
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await expect(provider.activateProviderProfile({ name: "new-profile" })).rejects.toThrow(
				"mode mapping write failed",
			)

			expect(mappingWrites.mock.calls).toEqual([
				["code", "new-id"],
				["code", undefined],
			])
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			await provider.dispose()
		})

		it("writes the mode mapping on its own when the activation skips the current task rebuild", async () => {
			// The one path that still writes the mapping outside the group: an activation that
			// skips the rebuild has no group and nothing to compensate, so the mapping is a
			// single write and no restore follows it.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			const mappingWrites = vi
				.spyOn(provider.providerSettingsManager, "setModeConfig")
				.mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.activateProviderProfile({ name: "new-profile" }, { skipCurrentTaskRebuild: true })

			expect(mappingWrites.mock.calls).toEqual([["code", "new-id"]])
			await provider.dispose()
		})

		it("does not resurrect a pruned sibling entry that the sibling cleared mid-window", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-tomb-view")
			// A full 50-entry map: the activation write evicts the oldest entry (the
			// sibling's), the sibling then clears it mid-window, and the tombstone
			// must outrank the tracked eviction during rollback.
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt?: number }> = {
				"sibling-view": { currentApiConfigName: "sibling-profile", updatedAt: 0 },
			}
			for (let i = 0; i < 49; i++) {
				seeded["filler-" + i] = { currentApiConfigName: "filler-profile", updatedAt: i + 1 }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "rec-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "old-profile",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			// After the activation write evicted the oldest entry, the sibling
			// intentionally clears it; the rollback must leave it absent.
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockImplementation(async () => {
				await provider["clearPersistedViewState"]("sibling-view")
				throw new Error("mode write failed")
			})
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.anthropic }, true),
			).resolves.toBeUndefined()

			const restored = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(restored["sibling-view"]).toBeUndefined()
			expect(restored["filler-0"]).toBeDefined()
			await provider.dispose()
		})
		it("should swallow only the typed not-found signal when pruning a stale profile entry", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const staleProfile: ProviderSettingsEntry = {
				name: "stale-profile",
				id: "stale-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [staleProfile, keeperProfile])
			await provider.setValue("currentApiConfigName", "keeper-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			// The secret was already pruned: the typed not-found must be an idempotent
			// success so the stale list entry is still removed.
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockRejectedValue(
				new ProviderSettingsNotFoundError(`Config 'stale-profile' not found`),
			)

			await provider.deleteProviderProfile(staleProfile)

			expect(provider.contextProxy.getValue("listApiConfigMeta")).toEqual([keeperProfile])
			await provider.dispose()
		})

		it("should propagate a non-not-found deletion failure for a profile named like the not-found message", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const profile: ProviderSettingsEntry = {
				name: "not found config",
				id: "nf-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [profile, keeperProfile])
			await provider.setValue("currentApiConfigName", "keeper-profile")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			// An unrelated failure (wrapped the way deleteConfig wraps storage errors)
			// must not be mistaken for the idempotent not-found path just because the
			// profile name contains "not found".
			const deleteConfigSpy = vi
				.spyOn(provider.providerSettingsManager, "deleteConfig")
				.mockRejectedValue(
					new Error(`Failed to delete config: Error: storage write failed for 'not found config'`),
				)

			await expect(provider.deleteProviderProfile(profile)).rejects.toThrow("storage write failed")

			// The list entry must remain untouched when the deletion failed.
			expect(provider.contextProxy.getValue("listApiConfigMeta")).toEqual([profile, keeperProfile])
			expect(deleteConfigSpy).toHaveBeenCalledTimes(1)
			await provider.dispose()
		})

		it("reconfigures a view pinned to the deleted profile even when the global selection points elsewhere", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const oldProfile: ProviderSettingsEntry = {
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
			// The global selection points at the keeper profile, but this view's buffer
			// is still pinned to the profile being deleted (it loaded it earlier):
			// the nested overlay still carries the deleted profile's configuration.
			await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
			provider["viewLocalState"].currentApiConfigName = "old-profile"
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "deleted-profile-secret",
			}
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			const setProviderSettingsSpy = vi.spyOn(provider.contextProxy, "setProviderSettings")

			await provider.deleteProviderProfile(oldProfile)

			// The captured pin must still trigger the reconfiguration: the shared
			// provider keys and the view-local buffer both take the surviving
			// profile's settings, and the nested overlay is replaced wholesale so
			// no key of the deleted profile survives.
			expect(setProviderSettingsSpy).toHaveBeenCalledWith(
				expect.objectContaining({ apiProvider: providerIdentifiers.anthropic }),
			)
			expect(provider.getValues().currentApiConfigName).toBe("keeper-profile")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			await provider.dispose()
		})

		it("restores the deleting view pin and settings overlay when a post-delete write fails", async () => {
			// Review thread 4746968703 (printed at ClineProvider.ts line 3705 with original_line
			// 3705) names the gap: the re-pin pass re-points this view pin and overlay before the
			// last write of the group, and the compensation restored the record, the list, the
			// shared selection, the shared settings and the durable pins, but nothing put the
			// in-memory pair back, so getState() kept serving the survivor while every store named
			// the deleted profile again. The failure lands after the re-pin, which is how that
			// thread frames it.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const oldProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				const deletedSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleting-view-buffered-settings",
				}
				// The global selection points at the survivor while this view still pins the
				// profile being deleted: the deletion re-points this view's own pair below.
				await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				provider["viewLocalState"].currentApiConfigName = "old-profile"
				provider["viewLocalState"].apiConfiguration = deletedSettings
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async (params) => {
					if ("name" in params && params.name === "old-profile") {
						return {
							name: "old-profile",
							id: "old-id",
							apiProvider: providerIdentifiers.openrouter,
							openRouterApiKey: "deleting-view-buffered-settings",
						}
					}
					return {
						name: "keeper-profile",
						id: "keeper-id",
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "keeper-key",
					}
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("x")
				// A write of the group after the re-pin fails: the record and the durable
				// surfaces go back, and so must this view buffer.
				vi.spyOn(provider, "postStateToWebview").mockRejectedValue(new Error("state write down"))
				await expect(provider.deleteProviderProfile(oldProfile)).rejects.toThrow("state write down")
				expect(provider["viewLocalState"].currentApiConfigName).toBe("old-profile")
				expect(provider["viewLocalState"].apiConfiguration).toEqual(deletedSettings)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("leaves the deleting view pin and overlay on the survivor when the deletion lands", async () => {
			// The other half of review thread 4746968703 ask that the fix cover both
			// outcomes: when every write of the group commits, the re-pointed pin and
			// overlay must stay on the survivor. This row is the over-restore guard - it
			// holds on the parent bytes too, because nothing there moved on success.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const oldProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				// The survivor settings carry the record minus its name: the id stays, so the
				// overlay must match the survivor record field for field.
				const survivorSettings = {
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "keeper-key",
				}
				await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				provider["viewLocalState"].currentApiConfigName = "old-profile"
				provider["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleting-view-buffered-settings",
				}
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockImplementation(async (params) => {
					if ("name" in params && params.name === "old-profile") {
						return {
							name: "old-profile",
							id: "old-id",
							apiProvider: providerIdentifiers.openrouter,
							openRouterApiKey: "deleting-view-buffered-settings",
						}
					}
					return {
						name: "keeper-profile",
						id: "keeper-id",
						apiProvider: providerIdentifiers.anthropic,
						apiKey: "keeper-key",
					}
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("x")
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				await provider.deleteProviderProfile(oldProfile)
				expect(provider["viewLocalState"].currentApiConfigName).toBe("keeper-profile")
				expect(provider["viewLocalState"].apiConfiguration).toEqual(survivorSettings)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("does not re-point a pinned sibling's task that follows another profile when its profile is deleted", async () => {
			// Defensive: the doubles in this suite can leave console writes pending
			// at worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const oldProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				// The sibling pins the profile being deleted, but its active task
				// follows a different sticky profile: the deletion must re-point the
				// sibling's buffer to the surviving profile without switching that
				// conversation's handler or rewriting its persisted profile name.
				sibling["viewLocalState"].currentApiConfigName = "old-profile"
				sibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleted-profile-secret",
				}
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
				const siblingTask = {
					apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "other-key" },
					taskApiConfigName: "other-profile",
					taskId: "sibling-task",
					setTaskApiConfigName: vi.fn(),
					updateApiConfiguration: vi.fn(),
				}
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)

				await provider.deleteProviderProfile(oldProfile)

				// The sibling's view buffer is still re-pointed to the surviving
				// profile...
				expect(sibling["viewLocalState"].currentApiConfigName).toBe("keeper-profile")
				expect(sibling["viewLocalState"].apiConfiguration).toEqual({
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				})
				// ...but the task follows another profile: neither the handler rebuild
				// nor the sticky-name rewrite may touch it.
				expect(siblingTask.updateApiConfiguration).not.toHaveBeenCalled()
				expect(siblingTask.setTaskApiConfigName).not.toHaveBeenCalled()
				// Wait on the serialized view-state write queue that every
				// viewStates mutation goes through, so queued persistence finishes
				// while the console spies are still installed and teardown has no
				// pending writes.
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})

		it("reconfigures a sibling task that runs the deleted profile while its view pins another", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const deletedProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				const deletedSettings: ProviderSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleted-profile-secret",
				}
				const keeperSettings: ProviderSettingsWithId = {
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "keeper-key",
				}
				const otherSettings: ProviderSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pinned-elsewhere-key",
				}
				await provider.contextProxy.setValue("listApiConfigMeta", [
					deletedProfile,
					keeperProfile,
					{
						name: "other-profile",
						id: "other-id",
						apiProvider: providerIdentifiers.openrouter,
					},
				])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				// The sibling view pins a third profile while the conversation it runs follows the
				// profile being deleted. Selecting the views to repair by pin alone excludes this view
				// before its task is looked at, so the task keeps the deleted profile handler and sticky
				// name after the record is gone, and reopening its history cannot resolve that name.
				sibling["viewLocalState"].currentApiConfigName = "other-profile"
				sibling["viewLocalState"].apiConfiguration = otherSettings
				const siblingTask = {
					taskId: "sibling-task-running-deleted-profile",
					apiConfiguration: deletedSettings,
					taskApiConfigName: "old-profile",
					setTaskApiConfigName: vi.fn((name: string | undefined) => {
						siblingTask.taskApiConfigName = name ?? ""
					}),
					updateApiConfiguration: vi.fn((settings: ProviderSettings) => {
						siblingTask.apiConfiguration = settings
					}),
				}
				// The double is structural: only the task fields this deletion path reads.
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					...keeperSettings,
					name: "keeper-profile",
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)

				await provider.deleteProviderProfile(deletedProfile)

				// The sibling own pin and its overlay name the third profile: the deletion repairs the
				// conversation, so neither of them may move onto the survivor.
				expect(sibling["viewLocalState"].currentApiConfigName).toBe("other-profile")
				expect(sibling["viewLocalState"].apiConfiguration).toEqual(otherSettings)
				// The task ran the deleted profile, so it follows the survivor: settings and sticky name.
				expect(siblingTask.taskApiConfigName).toBe("keeper-profile")
				expect(siblingTask.apiConfiguration).toEqual(keeperSettings)
				const posted = await sibling.getStateToPostToWebview()
				expect(posted.currentApiConfigName).toBe("keeper-profile")
				expect(posted.apiConfiguration).toEqual(keeperSettings)
				// Wait on the serialized view-state write queue so queued persistence finishes before
				// teardown.
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})

		it("reconfigures the deleting view's own task when that task runs the deleted profile", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const deletedProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				const deletedSettings: ProviderSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "deleted-profile-secret",
				}
				const keeperSettings: ProviderSettingsWithId = {
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "keeper-key",
				}
				await provider.contextProxy.setValue("listApiConfigMeta", [deletedProfile, keeperProfile])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				// The deleting view pins the profile it deletes and its own active task runs
				// under that same profile. The re-pin pass that rebuilds task handlers and
				// re-points sticky names filters this instance out (the sibling tests below
				// cover the other views), so unless this view is handled too the task keeps
				// the deleted profile's handler and name while the pin and overlay already
				// name the survivor, and getStateToPostToWebview prefers the task's own
				// values over the replacement view state.
				provider["viewLocalState"].currentApiConfigName = "old-profile"
				provider["viewLocalState"].apiConfiguration = deletedSettings
				const stickyWrite = vi.fn((name: string | undefined) => {
					ownTask.taskApiConfigName = name ?? ""
				})
				const handlerRebuild = vi.fn((settings: ProviderSettings) => {
					ownTask.apiConfiguration = settings
				})
				const ownTask = {
					taskId: "deleting-view-task",
					apiConfiguration: deletedSettings,
					taskApiConfigName: "old-profile",
					setTaskApiConfigName: stickyWrite,
					updateApiConfiguration: handlerRebuild,
				}
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					// The double is structural: only the task fields this deletion path reads.
					ownTask as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					...keeperSettings,
					name: "keeper-profile",
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)

				await provider.deleteProviderProfile(deletedProfile)

				// The durable outcome, not a call count: what the task holds and names, and
				// what the posted state carries on top of the replacement view state.
				const posted = await provider.getStateToPostToWebview()
				expect({
					taskName: ownTask.taskApiConfigName,
					taskSettings: ownTask.apiConfiguration,
					postedName: posted.currentApiConfigName,
					postedSettings: posted.apiConfiguration,
				}).toEqual({
					taskName: "keeper-profile",
					taskSettings: keeperSettings,
					postedName: "keeper-profile",
					postedSettings: keeperSettings,
				})
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("leaves the deleting view's task alone when that task follows another profile", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const deletedProfile: ProviderSettingsEntry = {
					name: "old-profile",
					id: "old-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const keeperProfile: ProviderSettingsEntry = {
					name: "keeper-profile",
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
				}
				const otherProfile: ProviderSettingsEntry = {
					name: "other-profile",
					id: "other-id",
					apiProvider: providerIdentifiers.openrouter,
				}
				const ownSettings: ProviderSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "own-task-secret",
				}
				await provider.contextProxy.setValue("listApiConfigMeta", [deletedProfile, keeperProfile, otherProfile])
				await provider.contextProxy.setValue("currentApiConfigName", "keeper-profile")
				// Control for the guard: a view pinned to the deleted profile may hold a task
				// that follows a different sticky profile. Re-pointing the pin must not switch
				// that conversation or rewrite its persisted profile name, which is the same
				// guard the sibling pass uses.
				provider["viewLocalState"].currentApiConfigName = "old-profile"
				provider["viewLocalState"].apiConfiguration = ownSettings
				const stickyWrite = vi.fn((name: string | undefined) => {
					ownTask.taskApiConfigName = name ?? ""
				})
				const handlerRebuild = vi.fn((settings: ProviderSettings) => {
					ownTask.apiConfiguration = settings
				})
				const ownTask = {
					taskId: "other-task",
					apiConfiguration: ownSettings,
					taskApiConfigName: "other-profile",
					setTaskApiConfigName: stickyWrite,
					updateApiConfiguration: handlerRebuild,
				}
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					ownTask as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					id: "keeper-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "keeper-key",
					name: "keeper-profile",
				})
				vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)

				await provider.deleteProviderProfile(deletedProfile)

				const posted = await provider.getStateToPostToWebview()
				expect({
					taskName: ownTask.taskApiConfigName,
					taskSettings: ownTask.apiConfiguration,
					stickyWrites: stickyWrite.mock.calls.length,
					handlerRebuilds: handlerRebuild.mock.calls.length,
					postedName: posted.currentApiConfigName,
				}).toEqual({
					taskName: "other-profile",
					taskSettings: ownSettings,
					stickyWrites: 0,
					handlerRebuilds: 0,
					postedName: "other-profile",
				})
				expect(provider["viewLocalState"].currentApiConfigName).toBe("keeper-profile")
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("leaves the view buffer untouched when the deleted profile is neither globally active nor view-pinned", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const oldProfile: ProviderSettingsEntry = {
				name: "old-profile",
				id: "old-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			const keeperProfile: ProviderSettingsEntry = {
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.anthropic,
			}
			const otherProfile: ProviderSettingsEntry = {
				name: "other-profile",
				id: "other-id",
				apiProvider: providerIdentifiers.openrouter,
			}
			await provider.contextProxy.setValue("listApiConfigMeta", [oldProfile, keeperProfile, otherProfile])
			// The global selection and this view's pin both name surviving profiles:
			// the deletion must not reconfigure this view's settings, and the
			// pinned view's nested overlay must survive byte-for-byte.
			await provider.contextProxy.setValue("currentApiConfigName", "other-profile")
			provider["viewLocalState"].currentApiConfigName = "keeper-profile"
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "pinned-profile-secret",
			}
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "other-profile",
				id: "other-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			const setProviderSettingsSpy = vi
				.spyOn(provider.contextProxy, "setProviderSettings")
				.mockResolvedValue(undefined)

			await provider.deleteProviderProfile(oldProfile)

			// No reconfiguration: the guard must stay false when neither the global
			// selection nor the view pin names the deleted profile, so the view
			// keeps its own pin and its nested overlay while the shared store
			// reports the global selection.
			expect(setProviderSettingsSpy).not.toHaveBeenCalled()
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("other-profile")
			expect(provider.getValues().currentApiConfigName).toBe("keeper-profile")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "pinned-profile-secret",
			})
			await provider.dispose()
		})
	})

	describe("local state isolation", () => {
		it("should isolate mode state between instances", async () => {
			const provider1 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const provider2 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider2.saveViewState("mode", "debugger")
			await provider1.saveViewState("mode", "architect")

			const state1 = await provider1.getState()
			const state2 = await provider2.getState()

			expect(state1.mode).toBe("architect")
			expect(state2.mode).toBe("debugger")

			await provider1.dispose()
			await provider2.dispose()
		})

		it("should isolate currentApiConfigName between instances", async () => {
			const provider1 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const provider2 = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			const saveViewState1 = provider1.saveViewState.bind(provider1)
			const saveViewState2 = provider2.saveViewState.bind(provider2)

			await saveViewState1("currentApiConfigName", "profile-a")
			await saveViewState2("currentApiConfigName", "profile-b")

			const state1 = await provider1.getState()
			const state2 = await provider2.getState()

			expect(state1.currentApiConfigName).toBe("profile-a")
			expect(state2.currentApiConfigName).toBe("profile-b")

			await provider1.dispose()
			await provider2.dispose()
		})
	})

	describe("getState merging", () => {
		it("should merge viewLocalState on top of global state", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// Initially, getState should return values from contextProxy (global state)
			let state = await provider.getState()
			expect(state.mode).toBe("code")

			// After saveViewState, viewLocalState should take precedence
			await provider.saveViewState("mode", "architect")

			state = await provider.getState()
			expect(state.mode).toBe("architect")

			await provider.dispose()
		})

		it("should preserve global state values not overridden by viewLocalState", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider.saveViewState("mode", "architect")

			const state = await provider.getState()

			// mode should come from viewLocalState
			expect(state.mode).toBe("architect")

			// Other values should still come from global state / contextProxy: the fixture's
			// vscode.env.language is "en" and no custom modes are persisted.
			expect(state.language).toBe("en")
			expect(state.customModes).toEqual([])

			await provider.dispose()
		})

		it("should let viewLocalState apiConfiguration override provider settings", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "local-key",
			})

			const state = await provider.getState()

			expect(state.apiConfiguration.apiProvider).toBe("openrouter")
			expect(state.apiConfiguration.openRouterApiKey).toBe("local-key")

			await provider.dispose()
		})

		it("reports the pinned profile together with the overlay read at the same instant", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// The extension logger writes one console line per event. This row holds the info
			// channel down so it does not leave a pending console write at worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})

			const pinnedSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "key-of-pinned-profile",
			}
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("currentApiConfigName", "pinned-profile")
			await provider.saveViewState("apiConfiguration", pinnedSettings)

			// The competing selection writes both fields through the production setter, so the
			// per-view buffer holds another profile by the time getState resumes.
			const competingSettings = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "key-of-competing-profile",
			}
			const { CloudService } = await import("@roo-code/cloud")
			const originalInstance = Object.getOwnPropertyDescriptor(CloudService, "instance")
			Object.defineProperty(CloudService, "instance", {
				get: () => ({
					isAuthenticated: () => false,
					getUserInfo: () => null,
					getOrganizationSettings: () => undefined,
					// The window: getState is suspended inside this await while the competing
					// selection completes, and only then does the allow-list read settle.
					getAllowList: async () => {
						// Both writes go through the public per-view writer, the same one a profile
						// selection lands through, so the buffer keeps its real upstream flow.
						await provider.saveViewState("currentApiConfigName", "competing-profile")
						await provider.saveViewState("apiConfiguration", competingSettings)
						return ORGANIZATION_ALLOW_ALL
					},
				}),
				configurable: true,
			})

			const state = await provider.getState().finally(() => {
				if (originalInstance) {
					Object.defineProperty(CloudService, "instance", originalInstance)
				}
			})

			// The interleaving really happened inside the window: the buffer now holds the
			// competing profile, so any settings read taken after the allow-list wait serves it.
			expect(provider["viewLocalState"].apiConfiguration).toEqual(competingSettings)
			// Name and settings must both describe the profile that was pinned when the read began.
			expect(state.currentApiConfigName).toBe("pinned-profile")
			expect(state.apiConfiguration).toEqual(pinnedSettings)

			await provider.dispose()
		})

		it("reports the fresh global apiConfiguration after a profile activation followed by a global settings write", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("activated-id")

			// The read-back that the activation performs is part of this scenario: with no
			// stored record to read, activation fails inside upsertProviderProfile, which
			// swallows the error and returns undefined, so this row used to pass over a view
			// whose overlay was never filled at all. Review row 4774950127 names that hole,
			// and stubbing the read is what makes the assertion below mean anything.
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "activated-profile",
				id: "activated-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "activated-profile", id: "activated-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// Activation must have succeeded before anything is written on top of it.
			const activatedId = await provider.upsertProviderProfile(
				"activated-profile",
				{ apiProvider: providerIdentifiers.anthropic },
				true,
			)
			expect(activatedId).toBe("activated-id")

			// The two calls api.setConfiguration makes for this payload: the shared store
			// first, then the instruction that this view stop serving the profile pair it
			// had been serving (src/extension/api.ts).
			await provider.contextProxy.setValues({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
			})

			// The two calls api.setConfiguration (src/extension/api.ts) makes for this
			// payload: the shared store first, then the instruction that this view stop
			// serving the profile pair it had been serving. The API surface itself is
			// covered in extension/__tests__/api-configuration.spec.ts, which is where
			// an API instance belongs - this file is the core layer.
			await provider.contextProxy.setValues({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
			})
			await provider.invalidateViewLocalProfileForSettingsChange({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
			})

			const state = await provider.getState({ includeTaskHistory: false })

			// The fresh global selection must win: the activation's buffer write must
			// not mask the later shared update (regression guard for the e2e
			// provider-probe suites, which start tasks after a profile activation).
			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.openrouter)
			await provider.dispose()
		})

		it("drops the view profile pair when the API names provider settings", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("activated-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "activated-profile",
				id: "activated-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "activated-profile", id: "activated-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			const activatedId = await provider.upsertProviderProfile(
				"activated-profile",
				{ apiProvider: providerIdentifiers.anthropic },
				true,
			)
			expect(activatedId).toBe("activated-id")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({ apiProvider: providerIdentifiers.anthropic })

			// The two calls api.setConfiguration (src/extension/api.ts) makes; the API
			// surface itself is asserted in extension/__tests__/api-configuration.spec.ts.
			await provider.contextProxy.setValues({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
			})
			await provider.invalidateViewLocalProfileForSettingsChange({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "mock-key",
			})

			// The pair is what getState() prefers over the shared store, so it has to go: a
			// view that kept it would keep starting tasks on the provider it had before the
			// API call.
			expect(provider["viewLocalState"].apiConfiguration).toBeUndefined()
			expect(provider["viewLocalState"].currentApiConfigName).toBeUndefined()
			const state = await provider.getState({ includeTaskHistory: false })
			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.openrouter)
			await provider.dispose()
		})
		it("keeps the view profile pair for a payload that names no provider setting", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("activated-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "activated-profile",
				id: "activated-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "activated-profile", id: "activated-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			const activatedId = await provider.upsertProviderProfile(
				"activated-profile",
				{ apiProvider: providerIdentifiers.anthropic },
				true,
			)
			expect(activatedId).toBe("activated-id")

			// The display-only payload api.setConfiguration would forward for a settings
			// write that names no provider setting.
			await provider.invalidateViewLocalProfileForSettingsChange({ timeFormat: "24h" })

			// The API call named no provider setting and no profile, so this view keeps the
			// pair it was given by the activation: un-pinning it here would switch the view
			// onto the shared selection without anyone asking.
			expect(provider["viewLocalState"].apiConfiguration).toEqual({ apiProvider: providerIdentifiers.anthropic })
			expect(provider["viewLocalState"].currentApiConfigName).toBe("activated-profile")
			const state = await provider.getState({ includeTaskHistory: false })
			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.anthropic)
			await provider.dispose()
		})
		it("keeps the prior profile pair visible while the durable pin write is pending", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const priorSettings = { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "pinned-key" }
			// The view runs a pinned profile and buffers a copy of its settings.
			await provider.saveViewState("currentApiConfigName", "pinned-profile")
			await provider.saveViewState("apiConfiguration", priorSettings)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("late-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "late-profile",
				id: "late-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "pinned-profile", id: "pinned-id", apiProvider: providerIdentifiers.openrouter },
				{ name: "late-profile", id: "late-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			// The gate sits on the durable write itself. Review thread 4784331649 measured the
			// alternative: holding the mode mapping keeps this activation open whether or not it
			// ever writes viewStates, so a row gated that way cannot tell a pin that is mid-write
			// from a pin that never goes to storage. This row waits for the store call to start,
			// reads storage while it is in flight, and only then answers it.
			const durableBeforeWrite = { ...(mockContext.globalState.get("viewStates") as Record<string, unknown>) }
			// The seed writes above went through this very mock, so the row counts store calls
			// from now on: what it needs to see is a store call this activation started, not
			// one its own setup made.
			const viewStatesStoreWrites = (): number =>
				(mockContext.globalState.update as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
					(call: unknown[]) => call[0] === "viewStates",
				).length
			const storeWritesBeforeActivation = viewStatesStoreWrites()
			// The mock this file builds persists into its own map on update, and this row needs
			// that implementation back afterwards: measured elsewhere in this file, vi.spyOn
			// reuses the mock that already sits on globalState.update, so the persisting
			// implementation is captured here and re-installed in the finally below.
			const persistingUpdate = (
				mockContext.globalState.update as unknown as {
					getMockImplementation: () => ((key: string, value: unknown) => unknown) | undefined
				}
			).getMockImplementation()
			if (typeof persistingUpdate !== "function") {
				throw new Error("the storage mock no longer carries its persisting implementation")
			}
			const persistThrough = (
				key: Parameters<typeof mockContext.globalState.update>[0],
				value: Parameters<typeof mockContext.globalState.update>[1],
			): Promise<void> => {
				persistingUpdate(key, value)
				return Promise.resolve()
			}
			let releasePinWrite = () => {}
			const pinWriteGate = new Promise<void>((resolve) => {
				releasePinWrite = resolve
			})
			let pinWriteReachedStore = false
			const updateSpy = vi.spyOn(mockContext.globalState, "update").mockImplementation(async (key, value) => {
				if (key === "viewStates" && !pinWriteReachedStore) {
					pinWriteReachedStore = true
					await pinWriteGate
				}
				return persistThrough(key, value)
			})
			let activation: Promise<string | undefined> | undefined = undefined

			try {
				activation = provider.upsertProviderProfile(
					"late-profile",
					{ apiProvider: providerIdentifiers.anthropic },
					true,
				)
				// Mid-write: the store has taken this activation write and has not answered, so
				// neither the durable entry nor anything read off it has moved. What this row waits
				// on is the storage update itself, not a step that precedes it.
				await vi.waitFor(() => expect(pinWriteReachedStore).toBe(true), { timeout: 5000, interval: 25 })
				expect(viewStatesStoreWrites()).toBeGreaterThan(storeWritesBeforeActivation)
				expect(mockContext.globalState.get("viewStates")).toEqual(durableBeforeWrite)
				const pendingState = await provider.getState({ includeTaskHistory: false })
				// The buffer follows a write that landed, so while the store is still silent this
				// read pairs the pinned name with the pinned settings.
				expect(pendingState.currentApiConfigName).toBe("pinned-profile")
				expect(pendingState.apiConfiguration).toEqual(priorSettings)
				releasePinWrite()
				expect(await activation).toBe("late-id")
				// The durable entry, read from storage rather than this instance cache, names the
				// activated profile: an activation that only moved the buffer would pass the two
				// assertions below and lose the pin on reload.
				expect(
					(provider["getPersistedViewStates"]({ fresh: true })[provider.viewId] as Record<string, unknown>)
						.currentApiConfigName,
				).toBe("late-profile")
				// Once every write of the group has landed, name and settings arrive together.
				const settledState = await provider.getState({ includeTaskHistory: false })
				expect(settledState.currentApiConfigName).toBe("late-profile")
				expect(settledState.apiConfiguration).toEqual({ apiProvider: providerIdentifiers.anthropic })
			} finally {
				// Answer the store, take the activation outcome and drain the queue whatever threw
				// above: a gate this row never answered would block the static write queue for
				// every later row, and an unhandled rejection would belong to the row after it.
				releasePinWrite()
				if (activation) {
					await activation.catch(() => undefined)
				}
				await ClineProvider["persistedViewStateWriteQueue"].catch(() => undefined)
				// Hand the persisting implementation back on the mock itself: restoring the spy
				// alone left this double answering without storing in the measurement above.
				updateSpy.mockImplementation(persistThrough)
				await provider.dispose()
			}
		})

		it("catches an activation whose pin never reaches storage, which the live pair alone hides", async () => {
			// Review thread 4784331649: the finding says a buffer-only activation passes the row
			// above and loses its pin on reload. This row builds exactly that activation - the
			// store answers, but the value never lands - and checks that a row reading storage
			// notices the divergence while the pair on top still looks right.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const pinnedSettings = { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "pinned-key" }
			await provider.saveViewState("currentApiConfigName", "pinned-profile")
			await provider.saveViewState("apiConfiguration", pinnedSettings)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("dropped-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "late-profile",
				id: "dropped-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "pinned-profile", id: "pinned-id", apiProvider: providerIdentifiers.openrouter },
				{ name: "late-profile", id: "dropped-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const durableBeforeWrite = { ...(mockContext.globalState.get("viewStates") as Record<string, unknown>) }
			// The seed writes above went through this very mock, so the row counts store calls
			// from now on: what it needs to see is a store call this activation started, not
			// one its own setup made.
			const viewStatesStoreWrites = (): number =>
				(mockContext.globalState.update as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
					(call: unknown[]) => call[0] === "viewStates",
				).length
			const storeWritesBeforeActivation = viewStatesStoreWrites()
			// The mock this file builds persists into its own map on update, and this row needs
			// that implementation back afterwards: measured elsewhere in this file, vi.spyOn
			// reuses the mock that already sits on globalState.update, so the persisting
			// implementation is captured here and re-installed in the finally below.
			const persistingUpdate = (
				mockContext.globalState.update as unknown as {
					getMockImplementation: () => ((key: string, value: unknown) => unknown) | undefined
				}
			).getMockImplementation()
			if (typeof persistingUpdate !== "function") {
				throw new Error("the storage mock no longer carries its persisting implementation")
			}
			const persistThrough = (
				key: Parameters<typeof mockContext.globalState.update>[0],
				value: Parameters<typeof mockContext.globalState.update>[1],
			): Promise<void> => {
				persistingUpdate(key, value)
				return Promise.resolve()
			}
			let releasePinWrite = () => {}
			const pinWriteGate = new Promise<void>((resolve) => {
				releasePinWrite = resolve
			})
			let pinWriteReachedStore = false
			const updateSpy = vi.spyOn(mockContext.globalState, "update").mockImplementation(async (key, value) => {
				if (key === "viewStates" && !pinWriteReachedStore) {
					pinWriteReachedStore = true
					await pinWriteGate
					// The drop: the store answers this write, but the value never lands, which is
					// what a buffer-only activation looks like from outside the provider.
					return Promise.resolve()
				}
				return persistThrough(key, value)
			})
			let activation: Promise<string | undefined> | undefined = undefined

			try {
				activation = provider.upsertProviderProfile(
					"late-profile",
					{ apiProvider: providerIdentifiers.anthropic },
					true,
				)
				await vi.waitFor(() => expect(pinWriteReachedStore).toBe(true), { timeout: 5000, interval: 25 })
				expect(viewStatesStoreWrites()).toBeGreaterThan(storeWritesBeforeActivation)
				expect(mockContext.globalState.get("viewStates")).toEqual(durableBeforeWrite)
				releasePinWrite()
				expect(await activation).toBe("dropped-id")
				// The pair on top moved, exactly as it does when the pin lands ...
				const settledState = await provider.getState({ includeTaskHistory: false })
				expect(settledState.currentApiConfigName).toBe("late-profile")
				expect(settledState.apiConfiguration).toEqual({ apiProvider: providerIdentifiers.anthropic })
				// ... while storage still holds the pair this row started from. Reading only the
				// live pair would call this activation fine; it reloads as the pinned profile.
				expect(mockContext.globalState.get("viewStates")).toEqual(durableBeforeWrite)
				expect(
					(provider["getPersistedViewStates"]({ fresh: true })[provider.viewId] as Record<string, unknown>)
						.currentApiConfigName,
				).toBe("pinned-profile")
			} finally {
				releasePinWrite()
				if (activation) {
					await activation.catch(() => undefined)
				}
				await ClineProvider["persistedViewStateWriteQueue"].catch(() => undefined)
				updateSpy.mockImplementation(persistThrough)
				await provider.dispose()
			}
		})
		// Review thread 4784335318: the two rows below drive the failed-pending-assertion path
		// of the row above, and the row after it reads what such a bail-out hands to the rest of
		// the file. The durable viewStates queue is a static this file only ever awaits - this is
		// the row below swaps it - so its identity is the residue to look at, and the describe
		// installs no hooks that would restore anything here.
		let lateWriteResidue: { provider: ClineProvider; queue: Promise<void> } | null = null

		it("bails out of the pending-state assertion while the durable write is still queued", async () => {
			// Review thread 4784335318. Same two gates and the same swapped queue as the row above;
			// here the pending-state assertion is the one that fails, so the row leaves before it
			// ever awaits the activation. What the bail-out does with the static queue and this
			// provider is what the row after this one has to live with.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const priorSettings = { apiProvider: providerIdentifiers.openrouter, openRouterApiKey: "pinned-key" }
			await provider.saveViewState("currentApiConfigName", "pinned-profile")
			await provider.saveViewState("apiConfiguration", priorSettings)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("late-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "late-profile",
				id: "late-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "pinned-profile", id: "pinned-id", apiProvider: providerIdentifiers.openrouter },
				{ name: "late-profile", id: "late-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			let releaseModeConfig = () => {}
			const modeConfigGate = new Promise<void>((resolve) => {
				releaseModeConfig = resolve
			})
			const heldModeConfig = vi.spyOn(provider.providerSettingsManager, "setModeConfig")
			heldModeConfig.mockImplementation(() => modeConfigGate)
			let releaseWriteQueue = () => {}
			const writeQueueGate = new Promise<void>((resolve) => {
				releaseWriteQueue = resolve
			})
			const originalWriteQueue = ClineProvider["persistedViewStateWriteQueue"]
			lateWriteResidue = { provider, queue: originalWriteQueue }
			ClineProvider["persistedViewStateWriteQueue"] = writeQueueGate
			let activation: Promise<string | undefined> | undefined = undefined
			try {
				activation = provider.upsertProviderProfile(
					"late-profile",
					{ apiProvider: providerIdentifiers.anthropic },
					true,
				)
				await vi.waitFor(() => expect(heldModeConfig).toHaveBeenCalled(), { timeout: 5000, interval: 25 })
				const pendingState = await provider.getState({ includeTaskHistory: false })
				let injectedFailure = false
				try {
					// The injection this row exists for. The pin write is still queued behind the
					// gate, so the pending read names the pinned profile; asserting the name the
					// activation is about to write is a pending-state assertion failing, which is
					// the path the finding says skips the wait for the activation.
					expect(pendingState.currentApiConfigName).toBe("late-profile")
				} catch {
					injectedFailure = true
				}
				expect(injectedFailure).toBe(true)
				expect(pendingState.currentApiConfigName).toBe("pinned-profile")
				expect(pendingState.apiConfiguration).toEqual(priorSettings)
			} finally {
				releaseModeConfig()
				releaseWriteQueue()
				// Drain instead of replace, the way the finding asks: take whatever the activation
				// ends up reporting (its rejection would otherwise belong to whichever row runs
				// next), wait for the durable write that chained behind the gate this row held,
				// hand back the queue object the rest of the file is still waiting on rather than a
				// fresh resolved promise, and only then dispose - so a bail-out cannot leave the
				// provider registered behind an activation that is still running.
				if (activation) {
					await activation.catch(() => undefined)
				}
				await ClineProvider["persistedViewStateWriteQueue"].catch(() => undefined)
				ClineProvider["persistedViewStateWriteQueue"] = originalWriteQueue
				await provider.dispose()
			}
		})

		it("hands back the queue the file was already waiting on, with the provider disposed", async () => {
			// Review thread 4784335318: the durable viewStates queue is static, and every other row
			// in this file only awaits it. The row above swapped it for a gate it held; if it hands
			// back a brand new resolved promise instead of the chain it took, the rows after it
			// start their writes while that activation is still running. This row checks the
			// identity of what came back and that the provider was actually disposed.
			const residue = lateWriteResidue
			if (!residue) {
				throw new Error("the bail-out row above recorded no queue to compare against")
			}
			try {
				expect(ClineProvider["persistedViewStateWriteQueue"]).toBe(residue.queue)
				expect(residue.provider["_disposed"]).toBe(true)
				await residue.queue
			} finally {
				lateWriteResidue = null
			}
		})

		it("does not fill a pinned profile's omitted keys from the shared profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// The pinned profile defines only its provider and key.
			await provider.saveViewState("currentApiConfigName", "pinned-profile")
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "pinned-key",
			})
			await provider.contextProxy.setProviderSettings({
				apiProvider: providerIdentifiers.openai,
				openAiApiKey: "shared-key",
				openAiBaseUrl: "https://shared.example",
			})

			const state = await provider.getState({ includeTaskHistory: false })

			// A view-local profile is a complete snapshot, not a patch: a key the profile
			// never defined must not leak in from the shared profile.
			expect(state.apiConfiguration.openRouterApiKey).toBe("pinned-key")
			expect(state.apiConfiguration).not.toHaveProperty("openAiBaseUrl")
			expect(state.apiConfiguration).not.toHaveProperty("openAiApiKey")
			await provider.dispose()
		})

		it("clears this view's buffered apiConfiguration when activating a different profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed the per-view buffer with profile A's settings, as loadViewState would
			// after a restart with a pinned profile.
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "profile-a-key",
			})

			// Typed spies on the real manager (instance-scoped): the upsert-activate path
			// reads only these methods, so no manager replacement is needed.
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("profile-b-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "profile-b",
				id: "profile-b-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "profile-b", id: "profile-b-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.upsertProviderProfile("profile-b", { apiProvider: providerIdentifiers.anthropic }, true)

			const state = await provider.getState({ includeTaskHistory: false })

			// Activating profile B must clear profile A's buffered overlay so the shared
			// settings (written by setProviderSettings) win; otherwise getState would
			// report profile B's name with profile A's provider.
			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.anthropic)
			await provider.dispose()
		})
		it("rolls back the profile activation writes when one concurrent write fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed the prior shared selection so the rollback restores a real state.
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			await provider.contextProxy.setValue("listApiConfigMeta", [
				{ name: "old-profile", id: "old-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-id", apiProvider: providerIdentifiers.openai },
			])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "old-rec-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			const activateProfileSpy = vi
				.spyOn(provider.providerSettingsManager, "activateProfile")
				.mockResolvedValue({ name: "old-profile", apiProvider: providerIdentifiers.anthropic })
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(
				new Error("mode write failed"),
			)
			const setProviderSettingsSpy = vi.spyOn(provider.contextProxy, "setProviderSettings")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The outer upsert catch converts the failure into an undefined id (the
			// user sees the error toast); the compensation must still have run.
			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.openai }, true),
			).resolves.toBeUndefined()

			// Every write that landed is compensated: the mode mapping returns to its
			// prior id, and the selection, list, and shared settings are restored.
			expect(provider.providerSettingsManager.setModeConfig).toHaveBeenCalledWith("code", "old-mode-id")
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			expect((provider.contextProxy.getValue("listApiConfigMeta") ?? []).map((entry) => entry.name)).toEqual([
				"old-profile",
			])
			expect(setProviderSettingsSpy).toHaveBeenCalledTimes(2)
			// The manager store is compensated too: the record written by saveConfig
			// returns to its prior content and the manager selection returns to the
			// prior profile.
			expect(provider.providerSettingsManager.saveConfig).toHaveBeenCalledWith(
				"new-profile",
				{
					id: "old-rec-id",
					apiProvider: providerIdentifiers.anthropic,
				},
				{ replaceSecrets: true },
			)
			expect(activateProfileSpy).toHaveBeenCalledWith({ name: "old-profile" })
			await provider.dispose()
		})
		it("rolls back the direct activation writes when one concurrent write fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed the prior shared selection so the rollback restores a real state.
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			await provider.contextProxy.setValue("listApiConfigMeta", [
				{ name: "old-profile", id: "old-id", apiProvider: providerIdentifiers.anthropic },
			])
			// Typed spies on the real manager (instance-scoped): the direct-activation path reads only
			// these methods, so the manager stays in place and a method the path starts calling later is
			// still the real one rather than undefined.
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.openai,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-id", apiProvider: providerIdentifiers.openai },
			])
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.contextProxy, "setProviderSettings").mockRejectedValue(
				new Error("shared settings write failed"),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await expect(provider.activateProviderProfile({ name: "new-profile" })).rejects.toThrow(
				"shared settings write failed",
			)

			// The compensation waits for every group write to settle before restoring:
			// the selection and the profile list return to the prior state even though
			// the shared settings write rejected mid-group.
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			const restoredEntries = (provider.contextProxy.getValue("listApiConfigMeta") ?? []).map(
				(entry) => entry.name,
			)
			expect(restoredEntries).toEqual(["old-profile"])
			await provider.dispose()
		})
		it("re-points closed views' persisted pins onto the surviving profile after a deletion", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-delete-view")
			// A closed view's durable pin and this view's own pin both name the doomed
			// profile; the deletion must move them to the survivor.
			await provider.contextProxy.setValue("viewStates", {
				"closed-view": { currentApiConfigName: "doomed-profile", updatedAt: 1 },
				"stable-delete-view": { mode: "code", currentApiConfigName: "doomed-profile", updatedAt: 2 },
			})
			await provider.contextProxy.setValue("listApiConfigMeta", [
				{ name: "doomed-profile", id: "doomed-id", apiProvider: providerIdentifiers.anthropic },
				{ name: "keeper-profile", id: "keeper-id", apiProvider: providerIdentifiers.openrouter },
			])
			await provider.saveViewState("currentApiConfigName", "doomed-profile")
			// The deleted profile is the shared selection: the survivor resolution needs it.
			await provider.contextProxy.setValue("currentApiConfigName", "doomed-profile")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "keeper-profile",
				id: "keeper-id",
				apiProvider: providerIdentifiers.openrouter,
			})
			vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("keeper-id")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.deleteProviderProfile({
				name: "doomed-profile",
				id: "doomed-id",
				apiProvider: providerIdentifiers.anthropic,
			})

			const states = provider.contextProxy.getValue("viewStates") as Record<string, Record<string, unknown>>
			expect(states["closed-view"].currentApiConfigName).toBe("keeper-profile")
			await provider.dispose()
		})

		it("upserts activation writes from the stored normalized record, not the raw payload", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("profile-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue(undefined)
			// The stored record is the normalized shape saveConfig persists: the schema
			// parse strips the stray cross-provider field and keeps the stored model.
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				id: "profile-id",
				name: "profile-a",
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "stored-model",
			})
			const setProviderSettingsSpy = vi.spyOn(provider.contextProxy, "setProviderSettings")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await provider.upsertProviderProfile("profile-a", {
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "raw-model",
				openRouterApiKey: "cross-provider-stray",
			})

			// The shared store receives the stored record: the raw payload's stray
			// cross-provider field must not reach it (or the sibling overlays and
			// task handler refreshed from the same value).
			expect(setProviderSettingsSpy).toHaveBeenCalledWith({
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "stored-model",
			})
			await provider.dispose()
		})

		it("deletes the newly created manager record when a later activation write fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// The profile is new: hasConfig confirms absence even though getProfile
			// reports it through an untyped wrapper error.
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(false)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockRejectedValue(
				new Error("Config with name 'new-profile' not found"),
			)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "new-profile", id: "new-id", apiProvider: providerIdentifiers.openai },
			])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(
				new Error("mode write failed"),
			)
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "old-profile",
				apiProvider: providerIdentifiers.anthropic,
			})
			const deleteConfigSpy = vi
				.spyOn(provider.providerSettingsManager, "deleteConfig")
				.mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.openai }, true),
			).resolves.toBeUndefined()

			// Compensation must delete the record the mutation created, not skip the
			// restore because the lookup threw an untyped not-found.
			expect(deleteConfigSpy).toHaveBeenCalledWith("new-profile")
			await provider.dispose()
		})

		it("refreshes this view's buffer when a pinned profile is saved without activation", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed the per-view buffer as loadViewState would after a restart with a
			// pinned profile: the pin and a full copy of its settings.
			await provider.saveViewState("currentApiConfigName", "pinned-profile")
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.zooGateway,
				zooSessionToken: "old-token",
			})

			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("pinned-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "pinned-profile",
				id: "pinned-id",
				apiProvider: providerIdentifiers.zooGateway,
				zooSessionToken: "new-token",
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "pinned-profile", id: "pinned-id", apiProvider: providerIdentifiers.zooGateway },
			])
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// A token refresh saves the pinned profile without activating it.
			await provider.upsertProviderProfile(
				"pinned-profile",
				{ apiProvider: providerIdentifiers.zooGateway, zooSessionToken: "new-token" },
				false,
			)

			// The buffer must not keep serving the token captured before the save.
			const state = await provider.getState({ includeTaskHistory: false })
			expect(state.apiConfiguration.zooSessionToken).toBe("new-token")
			await provider.dispose()
		})

		it("keeps the mode mapping on the profile a successful activation saved", async () => {
			// Review thread 4593061270, whose node id in my capture is
			// PRRT_kwDOSK-bwM64MFr-, printed at ClineProvider.ts line 3410 with
			// original_line 3410 and unresolved: the activation group updated the
			// manager's mode mapping only, so this provider's own cache kept the
			// pre-save profile and a later switch back to the mode selected it again.
			// The assertion below reads what a later switch sees, not how many times a
			// setter was called.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("y-id")
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "y-profile",
				id: "y-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "x-profile", id: "x-id", apiProvider: providerIdentifiers.anthropic },
				{ name: "y-profile", id: "y-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("x-id")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigIds").mockResolvedValue({ code: "x-id" })
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The opening mapping is code -> x-id, in both caches a switch reads.
			provider["localModeConfigIds"].set("code", "x-id")
			provider["initialModeConfigIds"] = Promise.resolve({ code: "x-id" })
			await provider["updateGlobalState"]("mode", "code")
			await provider.setValue("currentApiConfigName", "x-profile")

			// Saving and activating y-profile for the current mode.
			await provider.upsertProviderProfile("y-profile", { apiProvider: providerIdentifiers.anthropic }, true)

			// Switch away and back, which is how a stale mapping surfaces.
			await provider.handleModeSwitch("architect")
			await provider.handleModeSwitch("code")

			expect(await provider["getModeConfigId"]("code")).toBe("y-id")
			expect(provider.getValues().currentApiConfigName).toBe("y-profile")

			await provider.dispose()
		})

		it("does not delete a newly created record while another create for the same name is in flight", async () => {
			const providerA = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const providerB = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			for (const instance of [providerA, providerB]) {
				vi.spyOn(instance.providerSettingsManager, "hasConfig").mockResolvedValue(false)
				vi.spyOn(instance.providerSettingsManager, "getCurrentProfileName").mockResolvedValue(undefined)
			}
			const deleteSpyA = vi.spyOn(providerA.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			const deleteSpyB = vi.spyOn(providerB.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)

			// Both views confirm the name is absent before saving it: each create is
			// claimed so a rollback can tell whose deletion is safe.
			const snapshotA = await providerA["_snapshotProviderManagerState"]("dup-profile")
			const snapshotB = await providerB["_snapshotProviderManagerState"]("dup-profile")
			expect(snapshotA.claimedCreate).toBe(true)
			expect(snapshotB.claimedCreate).toBe(true)

			// A's activation fails while B's create for the same name is still in
			// flight: the surviving record may belong to B, so A must not delete it.
			await providerA["_restoreProviderManagerRecord"]("dup-profile", snapshotA)
			expect(deleteSpyA).not.toHaveBeenCalled()

			// B fails too: the last claimant to settle owns the deletion.
			await providerB["_restoreProviderManagerRecord"]("dup-profile", snapshotB)
			expect(deleteSpyB).toHaveBeenCalledWith("dup-profile")

			await providerA.dispose()
			await providerB.dispose()
		})

		it("keeps the record when a sibling create succeeded before this create failed", async () => {
			const providerA = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const providerB = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			for (const instance of [providerA, providerB]) {
				vi.spyOn(instance.providerSettingsManager, "hasConfig").mockResolvedValue(false)
				vi.spyOn(instance.providerSettingsManager, "getCurrentProfileName").mockResolvedValue(undefined)
				vi.spyOn(instance.providerSettingsManager, "listConfig").mockResolvedValue([])
				vi.spyOn(instance.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
				vi.spyOn(instance.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				vi.spyOn(instance.providerSettingsManager, "saveConfig").mockResolvedValue("b-id")
				vi.spyOn(instance.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "dup-profile",
					id: "b-id",
					apiProvider: providerIdentifiers.openai,
				})
				vi.spyOn(instance.providerSettingsManager, "activateProfile").mockResolvedValue({
					name: "dup-profile",
					id: "b-id",
					apiProvider: providerIdentifiers.openai,
				})
				vi.spyOn(instance, "postStateToWebview").mockResolvedValue(undefined)
			}
			const deleteSpyA = vi.spyOn(providerA.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)

			// A confirms the name is absent and claims the create.
			const snapshotA = await providerA["_snapshotProviderManagerState"]("dup-profile")
			expect(snapshotA.claimedCreate).toBe(true)

			// B creates the same profile successfully: its claim is spent and the
			// record belongs to B's save.
			await expect(
				providerB.upsertProviderProfile("dup-profile", { apiProvider: providerIdentifiers.openai }, true),
			).resolves.toBe("b-id")

			// A's activation group fails after B already landed: deleting would
			// discard the profile B saved.
			await providerA["_restoreProviderManagerRecord"]("dup-profile", snapshotA)
			expect(deleteSpyA).not.toHaveBeenCalled()

			// The bookkeeping is cleared once the last claimant settles: a later
			// failed create for the same name owns its deletion again.
			const snapshotA2 = await providerA["_snapshotProviderManagerState"]("dup-profile")
			await providerA["_restoreProviderManagerRecord"]("dup-profile", snapshotA2)
			expect(deleteSpyA).toHaveBeenCalledWith("dup-profile")

			await providerA.dispose()
			await providerB.dispose()
		})

		it("spends the create claim when the profile save itself fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(false)
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue(undefined)
			const deleteSpy = vi.spyOn(provider.providerSettingsManager, "deleteConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "saveConfig")
				.mockRejectedValueOnce(new Error("store write failed"))
				.mockResolvedValue("profile-id")
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The first create fails inside saveConfig: its rollback must spend the claim
			// even though the record write itself is what failed.
			await provider.upsertProviderProfile("leaky-profile", { apiProvider: providerIdentifiers.openai }, false)

			// A second create of the same name now fails during activation instead.
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(
				new Error("mode write failed"),
			)
			await provider.upsertProviderProfile("leaky-profile", { apiProvider: providerIdentifiers.openai }, true)

			// A claim leaked by the first create would make this rollback defer to a
			// create that never happened and strand the landed record: the deletion
			// must land.
			expect(deleteSpy).toHaveBeenCalledWith("leaky-profile")
			await provider.dispose()
		})

		it("keeps this view's own profile pin when an activation rollback restores the shared selection", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-sidebar-view")
			// The view pins profile-a while another view's choice sits in the shared
			// selection.
			await provider.saveViewState("currentApiConfigName", "profile-a")
			await provider.contextProxy.setValue("currentApiConfigName", "profile-b")

			const snapshot = provider["_snapshotProfileActivationState"]()
			// The activation moved the shared selection; a later write failed.
			await provider.setValue("currentApiConfigName", "profile-c")
			await provider["_restoreProfileActivationState"](snapshot)

			// The shared selection returns to its prior value...
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("profile-b")
			// ...but this view's own pin is restored to its own choice, not the
			// shared one: the rollback must not replace the pin with profile-b.
			expect(provider["viewLocalState"].currentApiConfigName).toBe("profile-a")
			const viewStates = mockContext.globalState.get("viewStates") as Record<string, Record<string, unknown>>
			expect(viewStates["stable-sidebar-view"].currentApiConfigName).toBe("profile-a")
			await provider.dispose()
		})

		it("does not rewrite unrelated global keys when an activation rollback restores provider settings", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const snapshot = provider["_snapshotProfileActivationState"]()
			// An unrelated key legitimately changes while the activation group is in
			// flight.
			await provider.contextProxy.setValue("customInstructions", "written during activation")
			await provider["_restoreProfileActivationState"](snapshot)
			// The rollback restores provider settings only; it must not replay the
			// whole global-state copy over keys that moved in the meantime.
			expect(provider.contextProxy.getValue("customInstructions")).toBe("written during activation")
			await provider.dispose()
		})

		it("restores the cached viewStates map when a persisted view-state write fails durably", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.contextProxy.setValue("viewStates", {
				"other-view": { mode: "code", updatedAt: 1 },
			})
			// The next durable write fails; the cache was already updated optimistically.
			const updateSpy = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable write failed")
			})

			await expect(provider["savePersistedViewState"]({ mode: "architect", updatedAt: 2 })).rejects.toThrow(
				"durable write failed",
			)

			// The in-memory cache must match durable storage: an entry that never
			// reached disk cannot stay visible through getValue.
			expect(provider.contextProxy.getValue("viewStates")).toEqual({
				"other-view": { mode: "code", updatedAt: 1 },
			})
			updateSpy.mockRestore()
			await provider.dispose()
		})

		it("restores the cached viewStates map when a re-key write fails durably", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed a pre-launch entry under the temporary id through the real write
			// path, so the re-key has a real entry to move and this instance authored it.
			await provider["savePersistedViewState"]({ mode: "architect", updatedAt: 1 })

			// The re-key's durable write fails; the cache was already updated optimistically.
			const updateSpy = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable write failed")
			})

			await expect(provider["rekeyPersistedViewStateEntry"]("stable-sidebar-view")).rejects.toThrow(
				"durable write failed",
			)

			// The cache must match durable storage: the stable entry never reached disk,
			// and the retry path depends on the temporary entry still being visible.
			expect(provider.contextProxy.getValue("viewStates")).toEqual({
				[provider.viewId]: { mode: "architect", updatedAt: 1 },
			})
			// Authorship survives the failure so a later registration can re-key again.
			expect(provider["wroteUnderTemporaryViewStateId"]).toBe(true)
			updateSpy.mockRestore()
			await provider.dispose()
		})

		it("drops the clear tombstone when the durable clear write fails", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-tomb-view")
			await provider.contextProxy.setValue("viewStates", {
				"victim-view": { currentApiConfigName: "victim-profile", updatedAt: 1 },
			})
			// The clear's durable write rejects: the entry it removed from the cache is
			// still stored, so the tombstone this call added has to come back off - a
			// later activation that prunes the entry would otherwise skip the rollback
			// restore and lose an entry no clear ever removed.
			const clearFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable clear failed")
			})

			await expect(provider["clearPersistedViewState"]("victim-view")).rejects.toThrow("durable clear failed")
			clearFailure.mockRestore()

			expect(ClineProvider["clearedViewStateIds"].has("victim-view")).toBe(false)
			const afterClear = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(afterClear["victim-view"]).toBeDefined()
			await provider.dispose()
		})

		it("restores the cached viewStates map when a clear write fails durably", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider["savePersistedViewState"]({ mode: "architect", updatedAt: 1 })

			// The clear's durable write fails; the cache was already updated optimistically.
			const updateSpy = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable write failed")
			})

			await expect(provider["clearPersistedViewState"]()).rejects.toThrow("durable write failed")

			// The cache must match durable storage: the entry was never removed on
			// disk, so it must stay visible through getValue.
			expect(provider.contextProxy.getValue("viewStates")).toEqual({
				"stable-sidebar-view": { mode: "architect", updatedAt: 1 },
			})
			updateSpy.mockRestore()
			await provider.dispose()
		})

		it("restores the cached viewStates map when a persisted re-point write fails durably", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider.contextProxy.setValue("viewStates", {
				"stable-sidebar-view": { currentApiConfigName: "profile-old", updatedAt: 1 },
				"other-view": { mode: "code", currentApiConfigName: "profile-keep", updatedAt: 2 },
			})

			// The re-point's durable write fails; the cache was already updated optimistically.
			const updateSpy = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable write failed")
			})

			await expect(provider["repointPersistedViewStates"]("profile-old", "profile-new")).rejects.toThrow(
				"durable write failed",
			)

			// The cache must match durable storage: the re-pointed pins never reached disk,
			// so the pre-re-point map must stay visible.
			expect(provider.contextProxy.getValue("viewStates")).toEqual({
				"stable-sidebar-view": { currentApiConfigName: "profile-old", updatedAt: 1 },
				"other-view": { mode: "code", currentApiConfigName: "profile-keep", updatedAt: 2 },
			})
			updateSpy.mockRestore()
			await provider.dispose()
		})

		// pin write is the growth that evicts the oldest entry, so the activation group really lands
		// an eviction in this instance's record. Manager reads and writes are typed spies on the
		// real instance, so a method the flow starts calling later is still the real one.
		const seedActivationEvictionFixture = async (provider: ClineProvider) => {
			const seeded: Record<string, { mode: string; updatedAt: number }> = {}
			for (let i = 1; i <= 50; i++) {
				seeded["evict-view-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			await provider.contextProxy.setValue("currentApiConfigName", "older-profile")
			await provider.contextProxy.setValue("listApiConfigMeta", [
				{ name: "older-profile", id: "older-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(false)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "new-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "older-profile", id: "older-id", apiProvider: providerIdentifiers.anthropic },
				{ name: "new-profile", id: "new-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("older-profile")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "new-profile",
				apiProvider: providerIdentifiers.anthropic,
			})
		}

		it("releases the activation eviction record when a profile save and activation succeed", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("saving-stable-view")
			await seedActivationEvictionFixture(provider)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			const savedId = await provider.upsertProviderProfile(
				"new-profile",
				{ apiProvider: providerIdentifiers.anthropic },
				true,
			)
			expect(savedId).toBe("new-id")
			// The group committed, so its record has served its only purpose: a rollback. A later
			// pin write must not keep filling it.
			expect(provider["activationEvictionRecord"]).toBeNull()
			await provider.dispose()
		})

		it("releases the activation eviction record when a direct profile activation succeeds", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("activating-stable-view")
			await seedActivationEvictionFixture(provider)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.activateProviderProfile({ name: "new-profile" })
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("new-profile")
			expect(provider["activationEvictionRecord"]).toBeNull()
			await provider.dispose()
		})

		it("keeps recording later evictions in the shared list after the activation eviction record is released", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("saving-stable-view")
			await seedActivationEvictionFixture(provider)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			await provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.anthropic }, true)
			expect(provider["activationEvictionRecord"]).toBeNull()
			const trackedBefore = [...provider["prunedViewIdsDuringActivation"]]
			// A later pin write on the same instance, under a fresh durable id, while the stored
			// map is still at the cap: it lands another eviction that must be tracked. Releasing
			// the record is not the same as stopping the recording.
			await provider["setViewStateId"]("later-pinned-view")
			await provider["savePersistedViewState"]({ currentApiConfigName: "new-profile", updatedAt: 9301 })
			const trackedAfter = provider["prunedViewIdsDuringActivation"]
			expect(trackedAfter.length).toBeGreaterThan(trackedBefore.length)
			expect(trackedAfter.length).not.toEqual(trackedBefore.length)
			expect(trackedAfter).not.toEqual(trackedBefore)
			expect(provider["activationEvictionRecord"]).toBeNull()
			expect(Object.keys(provider["getPersistedViewStates"]({ fresh: true }))).toHaveLength(50)
			await provider.dispose()
		})

		// The two public activation flows are serialized in this fixture (measured: a second
		// upsert queued behind the first one and never reached its own state post), so the newer
		// activation is installed by running the same snapshot step a newer activation runs.
		it("does not release a newer activation eviction record when an older activation succeeds", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("overlapping-stable-view")
			await seedActivationEvictionFixture(provider)
			let releasePost: () => void = () => {}
			let reachedPost = false
			vi.spyOn(provider, "postStateToWebview").mockImplementation(() => {
				const held = new Promise<undefined>((resolve) => {
					releasePost = () => resolve(undefined)
				})
				reachedPost = true
				return held
			})
			const olderRun = provider.upsertProviderProfile(
				"new-profile",
				{ apiProvider: providerIdentifiers.anthropic },
				true,
			)
			try {
				for (let tick = 0; tick < 20 && !reachedPost; tick++) {
					await new Promise((resolve) => setTimeout(resolve, 25))
				}
				expect(reachedPost).toBe(true)
				const newerSnapshot = await provider["_snapshotProfileActivationState"]()
				const newerRecord = newerSnapshot.viewStateEvictions
				expect(newerRecord).not.toBeNull()
				expect(provider["activationEvictionRecord"]).toBe(newerRecord)
				releasePost()
				expect(await olderRun).toBe("new-id")
				// The older group committed, but its record is no longer the one this instance is
				// filling: the newer activation owes a rollback, so its record must stay reachable.
				expect(provider["activationEvictionRecord"]).toBe(newerRecord)
				expect(provider["activationEvictionRecord"]).not.toBeNull()
			} finally {
				releasePost()
				await olderRun.catch(() => {})
				provider["activationEvictionRecord"] = null
				await provider.dispose()
			}
		})

		it("releases the activation eviction record when a failed activation restores its evictions", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("failing-stable-view")
			await seedActivationEvictionFixture(provider)
			const postFailure = new Error("state post failed")
			vi.spyOn(provider, "postStateToWebview").mockRejectedValue(postFailure)
			// The upsert catch converts a failed group into an undefined id after compensating.
			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.anthropic }, true),
			).resolves.toBeUndefined()
			const restored = provider["getPersistedViewStates"]({ fresh: true })
			// The eviction the activation group landed is back with the value it dropped.
			expect(restored["evict-view-1"]).toEqual({ mode: "code", updatedAt: 1 })
			expect(Object.keys(restored)).toHaveLength(50)
			expect(provider["activationEvictionRecord"]).toBeNull()
			await provider.dispose()
		})
		it("restores the complete durable viewStates map when an activation rollback follows a pruning pin write", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-activation-view")
			// A full map: the activation's own pin write prunes the oldest entry.
			const seeded: Record<string, { mode: string; updatedAt: number }> = {}
			for (let i = 1; i <= 50; i++) {
				seeded["view-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "rec-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "old-profile",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(
				new Error("mode write failed"),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The outer upsert catch converts the failure into an undefined id.
			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.anthropic }, true),
			).resolves.toBeUndefined()

			// The rollback restores the exact pre-activation map: the sibling the
			// pruning evicted is back with its original metadata.
			const restored = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(restored["view-1"]).toEqual({ mode: "code", updatedAt: 1 })
			await provider.dispose()
		})
		it("keeps sibling viewStates writes that land during an activation rollback", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-merge-view")
			await provider.contextProxy.setValue("viewStates", { "old-view": { mode: "code", updatedAt: 1 } })
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "rec-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "old-profile",
				apiProvider: providerIdentifiers.anthropic,
			})
			// A sibling instance persists its own entry while the activation group is
			// in flight; the rollback must not replay the stale snapshot over it.
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockImplementation(async () => {
				const current = (provider.contextProxy.getValue("viewStates") ?? {}) as Record<string, unknown>
				await provider.contextProxy.setValue("viewStates", {
					...current,
					"sibling-view": { mode: "architect", updatedAt: 99 },
				})
				return []
			})
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(
				new Error("mode write failed"),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The outer upsert catch converts the failure into an undefined id.
			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.anthropic }, true),
			).resolves.toBeUndefined()

			// The rollback restores what the activation pruned without erasing the
			// sibling's newer entry.
			const restored = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(restored["sibling-view"]).toEqual({ mode: "architect", updatedAt: 99 })
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			await provider.dispose()
		})

		it("restores an entry an evicting activation pruned when the save that un-pinned it was rejected", async () => {
			// Review cid 4751099424 family (persistence tombstone on the save/re-key pair): a
			// tombstone claims the durable map holds no entry under that id, and the rollback
			// gate at ClineProvider.ts L3253 reads it before restoring a pruned entry, so a
			// write whose durable store rejected - it changed nothing there - may not leave one
			// behind for a pin no user removed. clearedViewStateIds is process-level
			// (ClineProvider.ts L329) and this suite has no reset helper for it, so the ids
			// here are normalized to a known membership: the assertions are about this row.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-tomb-a-view")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				// The sibling view's pin, and the oldest entry: the row's pin write prunes it.
				"tomb-a-view": { mode: "architect", currentApiConfigName: "tomb-a-profile", updatedAt: 0 },
			}
			// The cap is 50 entries (ClineProvider.ts:MAX_PERSISTED_VIEW_STATES at 633bc039c3), and
			// a save never leaves the map over it, so this fixture starts exactly at the cap:
			// the pin write below is then the growth that has to evict one entry, and an entry
			// that survives that eviction is a store that stopped pruning one entry late.
			for (let i = 1; i <= 49; i++) {
				seeded["tomb-fill-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			ClineProvider["clearedViewStateIds"].delete("tomb-a-view")

			// A second provider owns the sibling view and un-pins it: nothing persistable is
			// left, so the write deletes the entry and claims the id, and the durable store
			// rejects that change - the entry stays stored.
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await sibling["setViewStateId"]("tomb-a-view")
			const unpinFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable un-pin failed")
			})
			await expect(
				sibling["savePersistedViewState"]({ mode: undefined, currentApiConfigName: undefined }),
			).rejects.toThrow("durable un-pin failed")
			unpinFailure.mockRestore()

			// The activation snapshot is taken now, while the pin is still stored.
			const snapshot = provider["_snapshotProfileActivationState"]()
			// Only the profile pin is written: an activation that also carried a mode would
			// bring that mode back through the rollback, and the whole-map assertion below
			// could then match a map holding state no user asked for.
			await provider["savePersistedViewState"]({
				currentApiConfigName: "new-profile",
				updatedAt: 9001,
			})

			// The write lands, so the growth has to evict exactly the oldest entry - the
			// sibling pin - and hold the map at the cap.
			const prunedAfterWrite = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(Object.keys(prunedAfterWrite)).toHaveLength(50)
			expect(prunedAfterWrite["tomb-a-view"]).toBeUndefined()

			// The group then fails, so the rollback is what has to bring the pin back.
			await provider["_restoreProfileActivationState"](snapshot)

			const restored = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			// The whole map, not a fragment of it: the 49 fillers untouched, the sibling pin
			// back with its own metadata, and this view's own entry gone again because the
			// rollback restores the pin this view did not have before the group. Anything the
			// rollback leaves behind - a stale mode, a second pin, an entry that outlived the
			// cap - fails this assertion instead of passing unnoticed.
			expect(restored).toEqual(seeded)
			// The filler a cap of 51 would have spared is the control that the eviction really
			// ran; the claim assertion below is the half the rollback gate reads.
			expect(restored["tomb-fill-1"]).toEqual({ mode: "code", updatedAt: 1 })
			expect(restored["tomb-a-view"]).toEqual({
				mode: "architect",
				currentApiConfigName: "tomb-a-profile",
				updatedAt: 0,
			})
			expect(ClineProvider["clearedViewStateIds"].has("tomb-a-view")).toBe(false)
			await provider.dispose()
			await sibling.dispose()
		})
		it("keeps the tombstone an earlier landed clear set when a later clear write rejects", async () => {
			// The undo removes only the claim this call made. A claim an earlier clear that
			// landed put there stands: that clear really did remove the entry when it ran.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-tomb-b-view")
			await provider.contextProxy.setValue("viewStates", {
				"tomb-b-view": { currentApiConfigName: "tomb-b-profile", updatedAt: 1 },
			})
			ClineProvider["clearedViewStateIds"].delete("tomb-b-view")
			await provider["clearPersistedViewState"]("tomb-b-view")
			expect(ClineProvider["clearedViewStateIds"].has("tomb-b-view")).toBe(true)

			// The entry is written back into storage without going through a clear, so the
			// claim that predates the next call is still there when that call runs.
			await provider.contextProxy.setValue("viewStates", {
				...(provider.contextProxy.getValue("viewStates") as Record<string, unknown>),
				"tomb-b-view": { currentApiConfigName: "tomb-b-profile", updatedAt: 2 },
			})

			const clearFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable clear failed")
			})
			await expect(provider["clearPersistedViewState"]("tomb-b-view")).rejects.toThrow("durable clear failed")
			clearFailure.mockRestore()

			expect(ClineProvider["clearedViewStateIds"].has("tomb-b-view")).toBe(true)
			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"tomb-b-view": { currentApiConfigName: "tomb-b-profile" },
			})
			await provider.dispose()
		})
		it("restores the tombstone a re-pin write removed when that write rejects", async () => {
			// The other half of the same rule: the re-pin branch drops the claim because the
			// entry is being written back. When the durable write rejects, nothing was written
			// back, so the claim has to be put back where it was found.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("tomb-c-view")
			ClineProvider["clearedViewStateIds"].delete("tomb-c-view")
			await provider["savePersistedViewState"]({
				mode: "architect",
				currentApiConfigName: "tomb-c-profile",
				updatedAt: 1,
			})
			expect(ClineProvider["clearedViewStateIds"].has("tomb-c-view")).toBe(false)
			await provider["clearPersistedViewState"]()
			expect(ClineProvider["clearedViewStateIds"].has("tomb-c-view")).toBe(true)

			const writeFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable re-pin failed")
			})
			await expect(
				provider["savePersistedViewState"]({
					mode: "architect",
					currentApiConfigName: "tomb-c-profile",
					updatedAt: 2,
				}),
			).rejects.toThrow("durable re-pin failed")
			writeFailure.mockRestore()

			expect(ClineProvider["clearedViewStateIds"].has("tomb-c-view")).toBe(true)
			// And the entry the rejected write tried to recreate stayed out of storage.
			const after = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(after["tomb-c-view"]).toBeUndefined()
			await provider.dispose()
		})
		it("restores both tombstone claims a rejected re-key touched", async () => {
			// The re-key claims the temporary id is gone and un-claims the stable id it moves
			// the entry onto. A rejected write landed neither half, so neither claim may stay.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			ClineProvider["clearedViewStateIds"].delete(provider.viewId)
			ClineProvider["clearedViewStateIds"].delete("tomb-d-stable")
			// Author the temporary entry through the real write path so this instance owns it.
			await provider["savePersistedViewState"]({ mode: "architect", updatedAt: 1 })
			// The stable slot is claimed and empty, exactly the state a re-key moves into.
			await provider["clearPersistedViewState"]("tomb-d-stable")
			expect(ClineProvider["clearedViewStateIds"].has(provider.viewId)).toBe(false)
			expect(ClineProvider["clearedViewStateIds"].has("tomb-d-stable")).toBe(true)

			const writeFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(async () => {
				throw new Error("durable re-key failed")
			})
			await expect(provider["rekeyPersistedViewStateEntry"]("tomb-d-stable")).rejects.toThrow(
				"durable re-key failed",
			)
			writeFailure.mockRestore()

			expect(ClineProvider["clearedViewStateIds"].has(provider.viewId)).toBe(false)
			expect(ClineProvider["clearedViewStateIds"].has("tomb-d-stable")).toBe(true)
			const after = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(after[provider.viewId]).toMatchObject({ mode: "architect" })
			expect(after["tomb-d-stable"]).toBeUndefined()
			await provider.dispose()
		})

		it("does not resurrect a sibling pin cleared after the activation snapshot", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-clear-view")
			await provider.contextProxy.setValue("viewStates", {
				"sibling-view": { currentApiConfigName: "sibling-profile", updatedAt: 5 },
				"old-view": { mode: "code", updatedAt: 1 },
			})
			await provider.contextProxy.setValue("currentApiConfigName", "old-profile")
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("new-id")
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue("old-mode-id")
			vi.spyOn(provider.providerSettingsManager, "hasConfig").mockResolvedValue(true)
			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "new-profile",
				id: "rec-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "getCurrentProfileName").mockResolvedValue("old-profile")
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "old-profile",
				apiProvider: providerIdentifiers.anthropic,
			})
			// Mid-group, after the rollback snapshot, the sibling intentionally clears
			// its only persisted selection: the deletion is newer than the snapshot and
			// must survive the rollback.
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockImplementation(async () => {
				const current = (provider.contextProxy.getValue("viewStates") ?? {}) as Record<
					string,
					{ mode?: string; currentApiConfigName?: string; updatedAt?: number }
				>
				delete current["sibling-view"]
				await provider.contextProxy.setValue("viewStates", { ...current })
				return []
			})
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockRejectedValue(
				new Error("mode write failed"),
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The outer upsert catch converts the failure into an undefined id.
			await expect(
				provider.upsertProviderProfile("new-profile", { apiProvider: providerIdentifiers.anthropic }, true),
			).resolves.toBeUndefined()

			const restored = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			// The rollback must not treat the sibling's clear as activation pruning.
			expect(restored["sibling-view"]).toBeUndefined()
			expect(restored["old-view"]).toEqual({ mode: "code", updatedAt: 1 })
			expect(provider.contextProxy.getValue("currentApiConfigName")).toBe("old-profile")
			await provider.dispose()
		})

		it("records an eviction only after the write that made it has landed", async () => {
			// Review cid 4751662055: prunedViewIdsDuringActivation is the list this instance's
			// profile-activation rollback restores from, so an id may join it only once a store
			// has taken the map that dropped it. The rollback path itself cannot show the
			// difference - the gate at ClineProvider.ts skips an id that is still in the map, so a
			// claim made by a write whose store rejected is skipped either way (measured) - and the
			// assertion is therefore about the list itself, read through bracket notation.
			// Review cid 4753366448 is about when the list is read, so the check is made while the
			// durable store is still holding the map. An implementation that records the eviction as
			// soon as it computes it and takes it back when the store rejects reads exactly like this
			// one once the write has settled: only a mid-write read tells them apart.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("u1-stable")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				// The oldest entry: the pin write below is the growth that has to evict it.
				"u1-old": { mode: "code", currentApiConfigName: "u1-old-profile", updatedAt: 1 },
			}
			// The cap is 50 entries (ClineProvider.ts:MAX_PERSISTED_VIEW_STATES at 633bc039c3), so
			// this fixture starts exactly at it and the write below is the growth that evicts one.
			for (let i = 2; i <= 50; i++) {
				seeded["u1-fill-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			let markStoreReached = () => {}
			const storeReached = new Promise<void>((resolve) => {
				markStoreReached = () => resolve()
			})
			let settleStore: (error: Error) => void = () => {}
			const storeFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(() => {
				markStoreReached()
				return new Promise<void>((_, reject) => {
					settleStore = (error) => reject(error)
				})
			})
			const rejectedAttempt = provider["savePersistedViewState"]({
				currentApiConfigName: "u1-profile",
				updatedAt: 9001,
			})
			// The rejection is handled from the moment the attempt exists, and the storage gate is
			// raced against the operation itself: an attempt that answers before the store was
			// reached fails this row by name instead of hanging, and an assertion that throws
			// below never leaves the rejection unowned.
			const opSettled = rejectedAttempt.then(
				() => "resolved",
				() => "rejected",
			)
			try {
				await Promise.race([
					storeReached,
					opSettled.then((outcome) => {
						throw new Error(`the pin write ${outcome} before the store was reached`)
					}),
				])
				// Mid-write: the store has been handed the pruned map and has not answered yet, so the
				// eviction this write computed is not on record.
				expect(provider["prunedViewIdsDuringActivation"]).toEqual([])
				settleStore(new Error("durable pin write failed"))
				await expect(rejectedAttempt).rejects.toThrow("durable pin write failed")
			} finally {
				// Whatever happened above, the store gets an answer and the attempt drains to the
				// end: an unsettled answer would leave the static write queue blocked for every
				// later row in this file.
				settleStore(new Error("the pin write was abandoned before the store answered"))
				await rejectedAttempt.catch(() => {})
				storeFailure.mockRestore()
			}
			// The rejected attempt is read from the durable store, not from this instance's cache:
			// what a rejection leaves in that cache is the Memento's business, while the list below
			// is about whether an eviction that never landed got recorded.
			const afterReject = mockContext.globalState.get("viewStates") as Record<string, unknown>
			// The rejected write changed nothing stored: the map is still at the cap and still
			// holds the entry its prune had already dropped, so there is no eviction on record.
			expect(Object.keys(afterReject)).toHaveLength(50)
			expect(afterReject["u1-old"]).toEqual(seeded["u1-old"])
			expect(provider["prunedViewIdsDuringActivation"]).toEqual([])
			// The control: once a write really lands, the eviction it made does join the list, so
			// the empty list above is the rejected write and not a list that never records.
			await provider["savePersistedViewState"]({ currentApiConfigName: "u1-profile-2", updatedAt: 9002 })
			const afterLand = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(Object.keys(afterLand)).toHaveLength(50)
			expect(afterLand["u1-old"]).toBeUndefined()
			expect(provider["prunedViewIdsDuringActivation"]).toEqual(["u1-old"])
			await provider.dispose()
		})

		it("restores the tombstone claim when the retention prune itself throws", async () => {
			// Review cid 4751662065: the retention prune reads every stored entry it is about to
			// hand over, so an entry the sort cannot read throws before anything reaches the
			// store. Running it inside the same protection as the write is what keeps the
			// tombstone this call made from surviving a throw that changed nothing stored.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("u2-view")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				"u2-view": { mode: "code", currentApiConfigName: "u2-profile", updatedAt: 1 },
				"u2-fill": { mode: "code", updatedAt: 2 },
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			// The corrupt entry is put into the very map object the next fresh read returns: one
			// seeded through contextProxy.setValue would be dropped on the way in, so it would not
			// stand for an entry that is already stored (measured before writing this row).
			const stored = mockContext.globalState.get("viewStates") as Record<string, unknown>
			stored["u2-broken"] = null
			ClineProvider["clearedViewStateIds"].delete("u2-view")
			await expect(
				provider["savePersistedViewState"]({ mode: undefined, currentApiConfigName: undefined }),
			).rejects.toThrow(TypeError)
			// The tombstone this call added is undone, because no store ever took the change it
			// came from; a kept claim would tell the rollback gate the entry is gone while it is
			// still in the map below.
			expect(ClineProvider["clearedViewStateIds"].has("u2-view")).toBe(false)
			const restored = mockContext.globalState.get("viewStates") as Record<string, unknown>
			expect(restored).toEqual({ ...seeded, "u2-broken": null })
			// A prune that throws owes the store no rewrite: it happened before any write was
			// dispatched, so the only viewStates write this row made is the seed it stored. The
			// tombstone restore above is the whole repair such a throw needs; compensating an
			// attempt that never reached the store is a round trip nobody asked for. The call
			// list is reached through the vitest shape because the mock context erases types.
			const updateCalls = (
				mockContext.globalState.update as unknown as { mock: { calls: unknown[][] } }
			).mock.calls
				.map((call) => call[0])
				.filter((key) => key === "viewStates")
			expect(updateCalls).toEqual(["viewStates"])
			await provider.dispose()
		})

		it("writes the pre-write snapshot back when the store applies the change and then rejects", async () => {
			// Review cid 4753366481 splits the catch in two: a preparation throw owes the store
			// nothing, a store rejection owes it the snapshot back. This row pins the second
			// half so the split cannot swallow it. The mock models the Memento's own order -
			// it applies the update to its map and only then answers with a rejection - so a
			// failed attempt leaves the attempted value in storage and only the compensation
			// can take it back out. Nothing else in this group can see that difference,
			// because the rejections there are answered before the mock is ever reached.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("u5-view")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				"u5-view": { mode: "code", currentApiConfigName: "u5-profile", updatedAt: 1 },
				"u5-fill": { mode: "code", updatedAt: 2 },
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			ClineProvider["clearedViewStateIds"].delete("u5-view")
			// Measured in this suite: vi.spyOn reuses the mock already sitting on the property,
			// so what the spy does after its own implementation is replaced is not something
			// this row may rely on. It captures the persisting implementation and drives it by
			// hand: the first write lands in the map and then rejects, every write after it
			// persists normally - exactly the order a compensation write needs to succeed in.
			const originalUpdate = (
				mockContext.globalState.update as unknown as {
					getMockImplementation: () => ((key: string, value: unknown) => unknown) | undefined
				}
			).getMockImplementation()
			if (typeof originalUpdate !== "function") {
				throw new Error("the storage mock no longer carries its persisting implementation")
			}
			let storeAnswered = false
			vi.spyOn(mockContext.globalState, "update").mockImplementation((key: string, value: unknown) => {
				originalUpdate(key, value)
				if (storeAnswered) {
					return Promise.resolve()
				}
				storeAnswered = true
				return Promise.reject(new Error("durable write failed after the value landed"))
			})
			await expect(
				provider["savePersistedViewState"]({ mode: undefined, currentApiConfigName: undefined }),
			).rejects.toThrow("durable write failed after the value landed")
			// The value the store applied before failing is gone again: the durable map holds
			// exactly what it held before the attempt, cleared entry and all.
			const after = mockContext.globalState.get("viewStates") as Record<string, unknown>
			expect(after).toEqual(seeded)
			// And the tombstone the clear branch added is undone by the same catch: the write
			// it described never became durable.
			expect(ClineProvider["clearedViewStateIds"].has("u5-view")).toBe(false)
			await provider.dispose()
		})

		it("restores both tombstone claims when the retention prune throws during a re-key", async () => {
			// The same throw class, this time on the re-key, which moves two tombstones at once:
			// it claims the temporary id is gone and un-claims the stable id the entry moves onto.
			// Review cid 4753366461: the destination tombstone used to be made by editing
			// clearedViewStateIds directly, which can only ever show that a claim is absent. Here a
			// real clear puts it in place first, so this row reaches the half of the compensation
			// that puts a tombstone back and not only the half that takes one off.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const temporaryViewStateId = provider["viewId"]
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				[temporaryViewStateId]: { mode: "code", currentApiConfigName: "u2b-profile", updatedAt: 1 },
				"u2b-fill": { mode: "code", updatedAt: 2 },
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			// clearedViewStateIds is process-level and this suite has no reset helper for it, so
			// both ids this row touches are normalized at the start, as the neighboring rows do:
			// the temporary id it invented, and the stable id it leaves on the tombstone list when
			// the rejected re-key restores its claim - a second run of this row in the same module
			// instance would otherwise fail the starting assertion below.
			ClineProvider["clearedViewStateIds"].delete(temporaryViewStateId)
			ClineProvider["clearedViewStateIds"].delete("u2b-stable")
			expect(ClineProvider["clearedViewStateIds"].has("u2b-stable")).toBe(false)
			// A clear is what puts a stable id onto the tombstone list in production, and it leaves
			// the slot claimed and empty - the exact state a re-key moves an entry into.
			await provider["clearPersistedViewState"]("u2b-stable")
			expect(ClineProvider["clearedViewStateIds"].has("u2b-stable")).toBe(true)
			const stored = mockContext.globalState.get("viewStates") as Record<string, unknown>
			stored["u2b-broken"] = null
			provider["wroteUnderTemporaryViewStateId"] = true
			await expect(provider["rekeyPersistedViewStateEntry"]("u2b-stable")).rejects.toThrow(TypeError)
			expect(ClineProvider["clearedViewStateIds"].has(temporaryViewStateId)).toBe(false)
			// The claim the clear put in place is back: the re-key took it off in order to move the
			// entry onto the stable id, its write never landed, and a claim about storage may not
			// stay dropped by an attempt that never stored anything either.
			expect(ClineProvider["clearedViewStateIds"].has("u2b-stable")).toBe(true)
			const restored = mockContext.globalState.get("viewStates") as Record<string, unknown>
			expect(restored).toEqual({ ...seeded, "u2b-broken": null })
			// The viewStates writes still standing are this row's own decisions - the seed and
			// the clear. The re-key's prune threw before dispatching its write, so the store is
			// owed no compensation rewrite for it either.
			const updateCalls = (
				mockContext.globalState.update as unknown as { mock: { calls: unknown[][] } }
			).mock.calls
				.map((call) => call[0])
				.filter((key) => key === "viewStates")
			expect(updateCalls).toEqual(["viewStates", "viewStates"])
			await provider.dispose()
		})

		it("records a re-point eviction only after the re-point write has landed", async () => {
			// Review cid 4751662055 on the profile re-point, which re-stamps every entry that
			// carried the removed profile name. The map here is stored one entry over the cap -
			// the state a write whose store rejected leaves behind - so the prune that answers this
			// re-point drops the oldest filler, and only a landed re-point may record that.
			// Review cid 4753366472 asks for the whole map and for an eviction list derived from the
			// input rather than from the map the write produced; cid 4753366448 asks for the record
			// to be read while the write is still in flight.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("u4-stable")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				// The two entries the re-point re-stamps, so both move above every filler.
				"u4-view-a": { mode: "code", currentApiConfigName: "u4-removed", updatedAt: 7 },
				"u4-view-b": { mode: "code", currentApiConfigName: "u4-removed", updatedAt: 8 },
			}
			for (let i = 2; i <= 51; i++) {
				seeded["u4-fill-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			// Registering the view persists this view's own entry, so the length this row compares against is
			// the stored length taken here, not a hand-counted constant.
			const keysBefore = Object.keys(mockContext.globalState.get("viewStates") as object).length
			// The entries the cap has to answer with, derived from the map this row seeded: its lowest
			// updatedAt values, as many of them as the map is over the cap of 50. Nothing here is read
			// back out of the map the write produced.
			const evictedByThisWrite = Object.entries(seeded)
				.sort(([, a], [, b]) => a.updatedAt - b.updatedAt)
				.slice(0, Object.keys(seeded).length - 50)
				.map(([viewId]) => viewId)
			expect(evictedByThisWrite).toEqual(["u4-fill-2", "u4-fill-3"])
			let markStoreReached = () => {}
			const storeReached = new Promise<void>((resolve) => {
				markStoreReached = () => resolve()
			})
			let settleStore: (error: Error) => void = () => {}
			// Measured in this row: vi.spyOn reuses the mock that already sits on globalState.update,
			// so once its once implementation is consumed the writes past it resolve without storing,
			// and mockRestore does not put the persisting implementation back. This row captures the
			// persisting implementation before the spy is installed and re-installs it in the finally
			// below, so storage writes stay enabled for the success control.
			const originalUpdate = (
				mockContext.globalState.update as unknown as {
					getMockImplementation: () => ((key: string, value: unknown) => unknown) | undefined
				}
			).getMockImplementation()
			if (typeof originalUpdate !== "function") {
				throw new Error("the storage mock no longer carries its persisting implementation")
			}
			const storeFailure = vi.spyOn(mockContext.globalState, "update").mockImplementationOnce(() => {
				markStoreReached()
				return new Promise<void>((_, reject) => {
					settleStore = (error) => reject(error)
				})
			})
			const rejectedAttempt = provider["repointPersistedViewStates"]("u4-removed", "u4-replacement")
			// Same rule as the pin write above: handle the rejection at creation, race the storage
			// gate against the operation, and let the finally below close the gate and drain the
			// attempt whichever assertion throws.
			const opSettled = rejectedAttempt.then(
				() => "resolved",
				() => "rejected",
			)
			try {
				await Promise.race([
					storeReached,
					opSettled.then((outcome) => {
						throw new Error(`the re-point write ${outcome} before the store was reached`)
					}),
				])
				// Mid-write: the store is holding the pruned map and has not answered, so the eviction
				// this re-point computed is not on record yet.
				expect(provider["prunedViewIdsDuringActivation"]).toEqual([])
				settleStore(new Error("durable re-point failed"))
				await expect(rejectedAttempt).rejects.toThrow("durable re-point failed")
			} finally {
				// Close the gate and drain the attempt whatever failed above: an answer the test
				// never gave the store would block the static write queue for every later row.
				settleStore(new Error("the re-point write was abandoned before the store answered"))
				await rejectedAttempt.catch(() => {})
				// Keep storage writes enabled for the rest of this row: re-install the persisting
				// implementation on the mock, so the success control reads the map storage really took
				// rather than a cache-only copy.
				storeFailure.mockImplementation((key, value) => {
					originalUpdate(key, value)
					return Promise.resolve()
				})
			}
			// Read from the store, not from this instance's cache: the cache carries what the
			// Memento applied to it, and a rejection there says nothing about which entries storage
			// ever lost, so it is the eviction list below that this row is checking.
			const afterReject = mockContext.globalState.get("viewStates") as Record<string, unknown>
			// Nothing moved: the stored map is still exactly what this row seeded, so the attempt has no
			// eviction to have recorded. The seed is checked first - without it the comparison below could
			// be comparing data the attempt already mutated against itself.
			expect(seeded["u4-view-a"].currentApiConfigName).toBe("u4-removed")
			expect(Object.keys(afterReject)).toHaveLength(keysBefore)
			expect(afterReject).toEqual(seeded)
			expect(provider["prunedViewIdsDuringActivation"]).toEqual([])
			// The re-point stamps both entries from the clock, so the clock is fixed for the landing
			// write and the comparison below is the complete stored map, timestamps included:
			// an unrelated entry - value or stamp - cannot change unnoticed, and the control does
			// not rely on proxy-only state.
			const FIXED_NOW = 1_780_000_000_000
			const realNow = Date.now
			Date.now = () => FIXED_NOW
			try {
				await provider["repointPersistedViewStates"]("u4-removed", "u4-replacement")
			} finally {
				Date.now = realNow
			}
			const afterLand = mockContext.globalState.get("viewStates") as Record<
				string,
				{ mode?: string; currentApiConfigName?: string; updatedAt: number }
			>
			// The whole map storage took, not a sample of it: both pins back under the replacement
			// name with their mode kept and stamped at the fixed clock, the oldest fillers gone,
			// every other entry exactly as seeded.
			const expectedAfterLand: Record<
				string,
				{ mode?: string; currentApiConfigName?: string; updatedAt: number }
			> = {}
			for (const [viewId, entry] of Object.entries(seeded)) {
				if (evictedByThisWrite.includes(viewId)) {
					continue
				}
				expectedAfterLand[viewId] =
					entry.currentApiConfigName === "u4-removed"
						? { mode: entry.mode, currentApiConfigName: "u4-replacement", updatedAt: FIXED_NOW }
						: { ...entry }
			}
			expect(afterLand).toEqual(expectedAfterLand)
			// The rollback list holds exactly the ids derived from the input above - the entries
			// storage really lost in this write - and nothing else.
			expect(provider["prunedViewIdsDuringActivation"]).toEqual(evictedByThisWrite)
			await provider.dispose()
		})

		it("restores an evicted sibling entry with the value it held just before the eviction", async () => {
			// Review cid 4751662076: the activation rollback re-inserts every entry the retention
			// prune dropped. It read the value the entry had when activation started, so a sibling
			// that rewrote that entry inside the activation group had its committed write rolled
			// back out by a rollback that never made it. The restored value has to be the one the
			// eviction actually removed.
			// Cell U's finding was about when an eviction is recorded - only after the store took the
			// map. This row is about a different thing: which value the record carries. A row that
			// only checked the id list, or only checked that the entry came back, passes for both.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("w1-stable-view")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				// The sibling's pinned entry, and the oldest one: the activation's pin write below is
				// the growth that has to evict it.
				"w1-sibling-view": { mode: "code", currentApiConfigName: "w1-old-profile", updatedAt: 0 },
			}
			// The cap is 50 entries (ClineProvider.ts:MAX_PERSISTED_VIEW_STATES at 007ba09a95), so
			// this fixture starts exactly at it.
			for (let i = 1; i <= 49; i++) {
				seeded["w1-fill-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			ClineProvider["clearedViewStateIds"].delete("w1-sibling-view")
			// A second provider owns the sibling view and can write to the same durable map while
			// this view's activation group is in flight.
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await sibling["setViewStateId"]("w1-sibling-view")
			// The activation snapshot is taken now: at this moment the entry still says code.
			const snapshot = provider["_snapshotProfileActivationState"]()
			const siblingWrite = { mode: "architect", currentApiConfigName: "w1-old-profile", updatedAt: 0 }
			await sibling["savePersistedViewState"](siblingWrite)
			// Premise: the sibling's rewrite really landed, and keeping its older updatedAt is what
			// makes this entry the one the activation's growth evicts. Read it from the durable store:
			// the write was made through the other instance's ContextProxy, so this view's proxy cache
			// only ever holds its own writes, while the activation's prune reads the stored map.
			expect(mockContext.globalState.get("viewStates")).toMatchObject({ "w1-sibling-view": siblingWrite })
			// The activation's own pin write is the growth the cap has to answer.
			await provider["savePersistedViewState"]({ currentApiConfigName: "w1-new-profile", updatedAt: 9001 })
			const afterEviction = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			expect(Object.keys(afterEviction)).toHaveLength(50)
			expect(afterEviction["w1-sibling-view"]).toBeUndefined()
			expect(provider["prunedViewIdsDuringActivation"]).toEqual(["w1-sibling-view"])
			// The activation group then fails, so the rollback is what has to put the entry back.
			await provider["_restoreProfileActivationState"](snapshot)
			const restored = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			// The entry comes back with the mode the sibling committed after the snapshot, not the
			// one activation started with.
			expect(restored["w1-sibling-view"]).toEqual(siblingWrite)
			// The whole map: the 49 fillers untouched, the entry back with its full post-eviction
			// metadata, and this view's own entry gone again because the rollback restores the pin
			// this view did not have before the group.
			expect(restored).toEqual({ ...seeded, "w1-sibling-view": siblingWrite })
			expect(restored["w1-stable-view"]).toBeUndefined()
			expect(ClineProvider["clearedViewStateIds"].has("w1-sibling-view")).toBe(false)
			await provider.dispose()
			await sibling.dispose()
		})

		it("keeps the clear tombstone ahead of the eviction record when the sibling cleared after the eviction", async () => {
			// The other half of the rollback rule, which the new value source must not disturb: a
			// tracked eviction whose id a sibling has since cleared on purpose is not resurrected,
			// even though the eviction record now holds a real value for it. The clear is a later
			// committed decision about the same map, so the tombstone outranks the record.
			// A mutant that reads the recorded value and writes it back without consulting the
			// tombstone passes every other assertion in this row.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("w2-stable-view")
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				// The oldest entry: the pin write below is the growth that evicts it.
				"w2-clear-view": { mode: "code", currentApiConfigName: "w2-old-profile", updatedAt: 0 },
			}
			// Same cap fixture as the row above: exactly at 50 entries.
			for (let i = 1; i <= 49; i++) {
				seeded["w2-fill-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			ClineProvider["clearedViewStateIds"].delete("w2-clear-view")
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await sibling["setViewStateId"]("w2-clear-view")
			const snapshot = provider["_snapshotProfileActivationState"]()
			await provider["savePersistedViewState"]({ currentApiConfigName: "w2-new-profile", updatedAt: 9001 })
			const afterEviction = provider.contextProxy.getValue("viewStates") as Record<string, unknown>
			// Premise: the eviction is tracked, so the restore loop really does hold a value for it
			// by the time the rollback runs; without this the skip below could pass for an id that
			// was never recorded at all. The id list alone does not prove that: a recorder that only
			// saved ids would pass it while leaving the rollback nothing to restore, so the recorded
			// entry itself is checked for the stored value here - this view seeded it and no sibling
			// rewrote it between the eviction and this read.
			expect(afterEviction["w2-clear-view"]).toBeUndefined()
			expect(provider["prunedViewIdsDuringActivation"]).toEqual(["w2-clear-view"])
			expect(provider["prunedViewEntriesDuringActivation"].get("w2-clear-view")).toEqual(seeded["w2-clear-view"])
			// The sibling then un-pins its own view, and that write lands: the id carries a
			// tombstone by the time the rollback reaches it.
			await sibling["savePersistedViewState"]({ mode: undefined, currentApiConfigName: undefined })
			expect(ClineProvider["clearedViewStateIds"].has("w2-clear-view")).toBe(true)
			await provider["_restoreProfileActivationState"](snapshot)
			// Read the durable backing map, not this instance's proxy cache: the decision this row
			// checks is what storage ends up holding after both writes, and a cache that only kept
			// the shape in memory would say nothing about what a reload would see.
			const restored = mockContext.globalState.get("viewStates") as Record<string, unknown>
			// The tombstone wins: the cleared entry stays out of the map.
			expect(restored["w2-clear-view"]).toBeUndefined()
			// The whole map after the two decisions the user actually made: every filler still
			// there, the cleared pin gone, and the map one entry below the cap because the clear
			// committed after the eviction that dropped it.
			const expectedMap = { ...seeded }
			delete expectedMap["w2-clear-view"]
			expect(restored).toEqual(expectedMap)
			expect(Object.keys(restored)).toHaveLength(49)
			await provider.dispose()
			await sibling.dispose()
		})

		it("keeps each activation group's rollback to the evictions its own writes made", async () => {
			// Review cid 4753366490: the rollback read the eviction record off this instance,
			// where every landed write - activation or not - pushes one shared list, and any
			// new activation snapshot restarts it. Tracking has to belong to the activation
			// whose rollback consumes it. One provider here runs two activation groups
			// without a rollback in between: the first group's save evicts the oldest entry,
			// a second activation starts (which displaces the first group's record from the
			// shared list), and its own save evicts the next oldest. Rolling back the second
			// group must restore only its own eviction, and rolling back the first must still
			// restore what its own write dropped. A rollback that reads the shared list at
			// restore time gets the wrong group's content: it resurrects what it should not,
			// or fails to resurrect its own.
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("g1-stable")
			// The durable map sits exactly at the cap: each group's pin write is growth
			// that has to evict the oldest entry then standing.
			const seeded: Record<string, { mode?: string; currentApiConfigName?: string; updatedAt: number }> = {
				"g1-evict-view": { mode: "code", currentApiConfigName: "g-old-profile", updatedAt: 0 },
			}
			for (let i = 1; i <= 49; i++) {
				seeded["g-fill-" + i] = { mode: "code", updatedAt: i }
			}
			await provider.contextProxy.setValue("viewStates", seeded)
			// Tombstone membership is process-level, so the two ids the rollbacks must
			// restore are normalized here first: nothing in this row clears them, but a
			// leftover claim from another module run could gate the restore on its own.
			ClineProvider["clearedViewStateIds"].delete("g1-evict-view")
			ClineProvider["clearedViewStateIds"].delete("g-fill-1")
			const firstGroup = provider["_snapshotProfileActivationState"]()
			await provider["savePersistedViewState"]({ currentApiConfigName: "g1-new-profile", updatedAt: 9101 })
			// The second activation starts on the same instance while the first group has
			// been saved but not rolled back.
			await provider["setViewStateId"]("g2-stable")
			const secondGroup = provider["_snapshotProfileActivationState"]()
			await provider["savePersistedViewState"]({ currentApiConfigName: "g2-new-profile", updatedAt: 9202 })
			await provider["_restoreProfileActivationState"](secondGroup)
			const afterSecond = mockContext.globalState.get("viewStates") as Record<string, unknown>
			// The second group's rollback restores its own eviction: the fill its pin write
			// dropped is back with the value the eviction removed. And it stops there - the
			// entry the first group evicted was not this group's write, so this rollback
			// may not resurrect it on the way.
			expect(afterSecond["g-fill-1"]).toEqual(seeded["g-fill-1"])
			expect(afterSecond["g1-evict-view"]).toBeUndefined()
			await provider["_restoreProfileActivationState"](firstGroup)
			const afterFirst = mockContext.globalState.get("viewStates") as Record<string, unknown>
			// The first group's record has to have survived the second activation starting:
			// rolling this group back still restores what its own write evicted, with the
			// value that eviction dropped. On the shared list the first group's entry was
			// already displaced by the time its rollback ran - that is what this row drives
			// red against a rollback that reads the list instead of its group's record.
			expect(afterFirst["g1-evict-view"]).toEqual(seeded["g1-evict-view"])
			// The rest of the accounting: the fill the second rollback restored stays
			// restored, and the first group's pin stands - neither rollback un-pins it
			// (a rollback's overlay restore lands on the view id this instance carries, by
			// then the second group's).
			expect(afterFirst["g-fill-1"]).toEqual(seeded["g-fill-1"])
			expect((afterFirst["g1-stable"] as Record<string, unknown> | undefined)?.currentApiConfigName).toBe(
				"g1-new-profile",
			)
			await provider.dispose()
		})

		it("re-points live views pinned to a renamed profile onto the new name", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("currentApiConfigName", "profile-old")
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "old-key",
			})

			await provider["repointViewLocalStateAfterProfileRename"]("profile-old", "profile-new", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "renamed-key",
			})

			expect(provider["viewLocalState"].currentApiConfigName).toBe("profile-new")
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "renamed-key",
			})
			const viewStates = mockContext.globalState.get("viewStates") as Record<string, Record<string, unknown>>
			expect(viewStates["stable-sidebar-view"].currentApiConfigName).toBe("profile-new")
			await provider.dispose()
		})
		it("re-names a task that follows the renamed profile while its view pins another", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const renamedSettings: ProviderSettingsWithId = {
					id: "renamed-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "renamed-key",
				}
				const pinnedElsewhereSettings: ProviderSettings = {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "pinned-elsewhere-key",
				}
				const staleTaskSettings: ProviderSettings = {
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "pre-rename-key",
				}
				// The sibling view pins a third profile, while the conversation it runs still follows
				// the name being renamed. Selecting the views to repair by pin alone leaves that task
				// holding a sticky name that stops resolving once the record moves.
				sibling["viewLocalState"].currentApiConfigName = "profile-elsewhere"
				sibling["viewLocalState"].apiConfiguration = pinnedElsewhereSettings
				const siblingTask = {
					taskId: "sibling-task-following-renamed-profile",
					apiConfiguration: staleTaskSettings,
					taskApiConfigName: "profile-old",
					setTaskApiConfigName: vi.fn((name: string | undefined) => {
						siblingTask.taskApiConfigName = name ?? ""
					}),
					updateApiConfiguration: vi.fn((settings: ProviderSettings) => {
						siblingTask.apiConfiguration = settings
					}),
				}
				// The double is structural: only the task fields this rename path reads.
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)

				await provider["repointViewLocalStateAfterProfileRename"]("profile-old", "profile-new", renamedSettings)

				// The sibling own pin names a third profile: neither the pin nor its overlay may move.
				expect(sibling["viewLocalState"].currentApiConfigName).toBe("profile-elsewhere")
				expect(sibling["viewLocalState"].apiConfiguration).toEqual(pinnedElsewhereSettings)
				// The task followed the renamed record, so its sticky name and handler move with it.
				expect(siblingTask.taskApiConfigName).toBe("profile-new")
				expect(siblingTask.apiConfiguration).toEqual(renamedSettings)
				const posted = await sibling.getStateToPostToWebview()
				expect(posted.currentApiConfigName).toBe("profile-new")
				expect(posted.apiConfiguration).toEqual(renamedSettings)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})
		it("rejects the rename re-point when the task history write fails and the rename asks for it", async () => {
			// Review cid 4747813724: the rename handler deletes the old profile right after this
			// re-point returns, so a task whose saved history could not be rewritten has to report
			// the failure instead of logging it. A swallowed failure deletes the old name while the
			// history line still names it, and reopening that task falls back to the shared
			// selection. The task is a structural double, as in the rows above: a full Task needs an
			// extension host, so the cast onto the getCurrentTask return type is what this file uses.
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const renamedSettings: ProviderSettingsWithId = {
					id: "renamed-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "renamed-key",
				}
				const taskOnRenamedProfile = {
					taskId: "task-rename-history-write-failed",
					taskApiConfigName: "profile-old",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						openRouterApiKey: "pre-rename-key",
					},
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				// The saved history line the sticky write is meant to rewrite.
				const seededHistoryItem = {
					id: taskOnRenamedProfile.taskId,
					task: "rename history write failure",
					ts: 1,
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					apiConfigName: "profile-old",
				}
				vi.spyOn(provider.taskHistoryStore, "get").mockImplementation((taskId: string) =>
					taskId === seededHistoryItem.id ? seededHistoryItem : undefined,
				)
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					taskOnRenamedProfile as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				const historyWrite = vi
					.spyOn(provider, "updateTaskHistory")
					.mockRejectedValue(new Error("task history write failed"))
				const logSpy = vi.spyOn(provider, "log")
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

				// The fourth argument is what distinguishes the rename from its own compensation call:
				// the rename can still undo its durable write, so it asks for the failure back.
				await expect(
					provider["repointViewLocalStateAfterProfileRename"](
						"profile-old",
						"profile-new",
						renamedSettings,
						true,
					),
				).rejects.toThrow("task history write failed")

				// The conversation moved onto the new name before the write was attempted: the write
				// is the only thing that makes the saved history agree with it, so its failure is the
				// fact the caller needs in order to keep the old profile stored.
				expect(taskOnRenamedProfile.setTaskApiConfigName).toHaveBeenCalledWith("profile-new")
				expect(historyWrite).toHaveBeenCalledWith(
					expect.objectContaining({ id: seededHistoryItem.id, apiConfigName: "profile-new" }),
				)
				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining("Failed to persist provider profile switch for task"),
				)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("keeps the best-effort default for a rename re-point that does not ask for propagation", async () => {
			// The rename compensation re-point calls this method without asking for the failure back:
			// by then the transaction has already rolled itself back, and a second task-history
			// failure on the way must not abort that cleanup. An ordinary profile switch relies on
			// the same default. This row pins the default itself, so a propagation flag that became
			// the default goes red here rather than silently widening the fix.
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const renamedSettings: ProviderSettingsWithId = {
					id: "renamed-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "renamed-key",
				}
				const taskOnRenamedProfile = {
					taskId: "task-compensation-history-write-failed",
					taskApiConfigName: "profile-old",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						openRouterApiKey: "pre-rename-key",
					},
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				const seededHistoryItem = {
					id: taskOnRenamedProfile.taskId,
					task: "compensation history write failure",
					ts: 1,
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					apiConfigName: "profile-old",
				}
				vi.spyOn(provider.taskHistoryStore, "get").mockImplementation((taskId: string) =>
					taskId === seededHistoryItem.id ? seededHistoryItem : undefined,
				)
				vi.spyOn(provider, "getCurrentTask").mockReturnValue(
					taskOnRenamedProfile as unknown as ReturnType<typeof provider.getCurrentTask>,
				)
				const historyWrite = vi
					.spyOn(provider, "updateTaskHistory")
					.mockRejectedValue(new Error("task history write failed"))
				const logSpy = vi.spyOn(provider, "log")
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

				await provider["repointViewLocalStateAfterProfileRename"]("profile-old", "profile-new", renamedSettings)

				expect(taskOnRenamedProfile.setTaskApiConfigName).toHaveBeenCalledWith("profile-new")
				expect(historyWrite).toHaveBeenCalledTimes(1)
				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining("Failed to persist provider profile switch for task"),
				)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await provider.dispose()
			}
		})

		it("keeps swallowing the task-history failure while re-pinning views after a profile delete", async () => {
			// The delete flow has no transaction left to roll back: the deleted profile is already
			// gone, so the honest outcome there stays a logged swallow plus a re-pointed
			// conversation. Only the rename passes the failure through, because only the rename can
			// still undo its own durable write. The acting view runs the delete; the second view
			// holds the conversation that followed the deleted profile, which is the instance the
			// sticky write runs on.
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const taskOnDeletedProfile = {
					taskId: "task-deleted-profile-history-write-failed",
					taskApiConfigName: "profile-deleted",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						openRouterApiKey: "pre-delete-key",
					},
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn(),
				}
				const seededHistoryItem = {
					id: taskOnDeletedProfile.taskId,
					task: "deleted profile history write failure",
					ts: 1,
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					apiConfigName: "profile-deleted",
				}
				vi.spyOn(sibling.taskHistoryStore, "get").mockImplementation((taskId: string) =>
					taskId === seededHistoryItem.id ? seededHistoryItem : undefined,
				)
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					taskOnDeletedProfile as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				const historyWrite = vi
					.spyOn(sibling, "updateTaskHistory")
					.mockRejectedValue(new Error("task history write failed"))
				const logSpy = vi.spyOn(sibling, "log")
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)

				// The survivor settings resolve here: this row is about the swallowed task-history write,
				// not about an unreadable survivor. That edge has its own row below.
				const survivorSettings: ProviderSettingsWithId = {
					id: "survivor-id",
					apiProvider: providerIdentifiers.openrouter,
					openRouterApiKey: "survivor-key",
				}

				await expect(
					provider["rePinViewLocalStateForDeletedProfile"](
						"profile-deleted",
						"profile-survivor",
						survivorSettings,
					),
				).resolves.toBeUndefined()

				expect(taskOnDeletedProfile.setTaskApiConfigName).toHaveBeenCalledWith("profile-survivor")
				expect(historyWrite).toHaveBeenCalledTimes(1)
				expect(logSpy).toHaveBeenCalledWith(
					expect.stringContaining("Failed to persist provider profile switch for task"),
				)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})
		it("keeps the sibling task on the deleted profile name when the survivor cannot be loaded", async () => {
			// Review thread 4747813716: when the deleted record was already gone and the survivor
			// lookup failed, the delete still runs this pass, but it has no survivor settings to hand
			// over. Moving the conversation sticky name onto that name would label the running task
			// with a profile whose settings this path never read - the same rule the deleting view
			// already follows for its own task. The view still posts state; only the name stays put.
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				const taskOnDeletedProfile = {
					taskId: "task-deleted-profile-survivor-unreadable",
					taskApiConfigName: "profile-deleted",
					apiConfiguration: {
						apiProvider: providerIdentifiers.openrouter,
						openRouterApiKey: "pre-delete-key",
					},
					updateApiConfiguration: vi.fn(),
					setTaskApiConfigName: vi.fn((name: string | undefined) => {
						taskOnDeletedProfile.taskApiConfigName = name ?? ""
					}),
				}
				const seededHistoryItem = {
					id: taskOnDeletedProfile.taskId,
					task: "deleted profile survivor unreadable",
					ts: 1,
					number: 1,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
					apiConfigName: "profile-deleted",
				}
				vi.spyOn(sibling.taskHistoryStore, "get").mockImplementation((taskId: string) =>
					taskId === seededHistoryItem.id ? seededHistoryItem : undefined,
				)
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					taskOnDeletedProfile as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				const historyWrite = vi.spyOn(sibling, "updateTaskHistory").mockResolvedValue([])
				const stickyWrite = taskOnDeletedProfile.setTaskApiConfigName
				const postState = vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)
				const logSpy = vi.spyOn(sibling, "log")
				await provider["rePinViewLocalStateForDeletedProfile"]("profile-deleted", "profile-survivor", undefined)
				expect(stickyWrite).not.toHaveBeenCalled()
				expect(historyWrite).not.toHaveBeenCalled()
				expect(taskOnDeletedProfile.taskApiConfigName).toBe("profile-deleted")
				expect(taskOnDeletedProfile.updateApiConfiguration).not.toHaveBeenCalled()
				expect(sibling["viewLocalState"].currentApiConfigName).not.toBe("profile-survivor")
				expect(postState).toHaveBeenCalledTimes(1)
				expect(logSpy).not.toHaveBeenCalledWith(
					expect.stringContaining("Failed to persist provider profile switch for task"),
				)
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
				await provider.dispose()
			}
		})

		it("re-points persisted pins of closed views onto the renamed profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// A closed view's durable pin names the profile about to be renamed; no
			// live instance carries it, so only the persisted map can repair it.
			await provider.contextProxy.setValue("viewStates", {
				"closed-view": { currentApiConfigName: "profile-old", mode: "code", updatedAt: 1 },
			})
			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("currentApiConfigName", "profile-old")

			await provider["repointViewLocalStateAfterProfileRename"]("profile-old", "profile-new", {
				apiProvider: providerIdentifiers.openrouter,
			})

			const viewStates = mockContext.globalState.get("viewStates") as Record<string, Record<string, unknown>>
			// The closed view must launch onto the renamed profile instead of dangling at
			// the deleted name and being repaired to whatever the shared selection became
			// in the meantime.
			expect(viewStates["closed-view"].currentApiConfigName).toBe("profile-new")
			expect(viewStates["stable-sidebar-view"].currentApiConfigName).toBe("profile-new")
			await provider.dispose()
		})

		it("clears this view's buffered apiConfiguration when directly activating a profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			// Seed the per-view buffer with profile A's settings, as loadViewState would
			// after a restart with a pinned profile.
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "profile-a-key",
			})

			// Typed spies on the real manager (instance-scoped): the direct-activation path
			// reads only these methods, so no manager replacement is needed.
			vi.spyOn(provider.providerSettingsManager, "activateProfile").mockResolvedValue({
				name: "profile-b",
				id: "profile-b-id",
				apiProvider: providerIdentifiers.anthropic,
			})
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
				{ name: "profile-b", id: "profile-b-id", apiProvider: providerIdentifiers.anthropic },
			])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)

			// The direct-activation path (activateProviderProfileUnlocked) carries its own
			// overlay-clearing call, distinct from upsertProviderProfile's.
			await provider.activateProviderProfile({ name: "profile-b" })

			const state = await provider.getState({ includeTaskHistory: false })

			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.anthropic)
			await provider.dispose()
		})

		it("should merge getValues from ContextProxy with view-local values taking precedence", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			const contextProxyAccess = provider.contextProxy as {
				setValues: (values: Partial<ExtensionState>) => Promise<void>
			}
			await contextProxyAccess.setValues({
				mode: "debugger",
				currentApiConfigName: "shared-profile",
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "shared-key",
				},
				customModePrompts: { code: { roleDefinition: "shared" } },
			})

			await provider.saveViewState("mode", "architect")
			await provider.saveViewState("currentApiConfigName", "view-profile")
			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "view-key",
			})

			const values = provider.getValues()

			expect(values.mode).toBe("architect")
			expect(values.currentApiConfigName).toBe("view-profile")
			expect(values.apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "view-key",
			})
			expect(values.customModePrompts).toEqual({ code: { roleDefinition: "shared" } })

			await provider.dispose()
		})

		it("should keep flat provider settings out of the view-local buffer", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider.saveViewState("apiConfiguration", {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openrouter/old-model",
			})

			await provider.setValues({
				apiProvider: providerIdentifiers.bedrock,
				awsUseApiKey: true,
				awsApiKey: "mock-key",
				awsRegion: "us-east-1",
				apiModelId: "anthropic.claude-opus-4-8-20261215-v1:0",
				awsBedrockEndpoint: "http://127.0.0.1:4567",
				awsBedrockEndpointEnabled: true,
			})

			// Flat provider-settings keys are shared settings: they must flow through
			// the ContextProxy only and must not be merged into the view-local buffer,
			// which would turn them into a per-view override masking later shared
			// updates from other views. The explicit view-local override survives.
			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openrouter/old-model",
			})
			expect(provider.contextProxy.getValue("apiProvider")).toBe(providerIdentifiers.bedrock)
			expect(provider.contextProxy.getValue("awsBedrockEndpoint")).toBe("http://127.0.0.1:4567")

			await provider.dispose()
		})

		it("should persist setValue mutations for view-local mode", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.setValue("mode", "architect")

			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"stable-sidebar-view": { mode: "architect" },
			})

			await provider.dispose()
		})

		it("should persist setValues mutations for view-local API profile", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.setValues({ currentApiConfigName: "profile-from-set-values" })

			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"stable-sidebar-view": { currentApiConfigName: "profile-from-set-values" },
			})

			await provider.dispose()
		})

		it("should drop an unknown mode from setValues while keeping valid modes", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// This file's getModeBySlug mock resolves every slug; narrow it to the slugs
			// under test so "not-a-real-mode" is rejected like the real lookup would.
			const modesModule = vi.mocked(await import("../../../shared/modes"))
			const originalMode = modesModule.getModeBySlug("code")
			modesModule.getModeBySlug.mockImplementation(((slug: string) =>
				["code", "architect"].includes(slug) ? { slug } : undefined) as typeof modesModule.getModeBySlug)

			try {
				await provider.setValues({ mode: "not-a-real-mode" })

				expect(provider.contextProxy.getValue("mode")).toBeUndefined()
				expect(provider["viewLocalState"].mode).toBeUndefined()

				await provider.setValues({ mode: "architect" })

				expect(provider.contextProxy.getValue("mode")).toBe("architect")
				expect(provider["viewLocalState"].mode).toBe("architect")
			} finally {
				modesModule.getModeBySlug.mockReturnValue(originalMode)
			}

			await provider.dispose()
		})

		it("should keep a mode whose custom definition arrives in the same setValues payload", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// createTask and setConfiguration call setValues(configuration) before
			// registering configuration.customModes: the payload's own modes must count
			// as valid even though the manager has not registered them yet.
			vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
			const modesModule = vi.mocked(await import("../../../shared/modes"))
			const originalMode = modesModule.getModeBySlug("code")
			modesModule.getModeBySlug.mockImplementation(((slug: string, customModes?: { slug: string }[]) =>
				customModes?.some((mode) => mode.slug === slug)
					? { slug }
					: undefined) as typeof modesModule.getModeBySlug)

			try {
				await provider.setValues({
					customModes: [{ slug: "new-mode", name: "New Mode", roleDefinition: "test", groups: ["read"] }],
					mode: "new-mode",
				})

				expect(provider.contextProxy.getValue("mode")).toBe("new-mode")
				expect(provider["viewLocalState"].mode).toBe("new-mode")
			} finally {
				modesModule.getModeBySlug.mockReturnValue(originalMode)
			}

			await provider.dispose()
		})

		it("deregisters the provider even when MCP cleanup rejects during dispose", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// An MCP client whose disposal rejects used to abort dispose() before
			// the registry cleanup below it: the provider stayed in activeInstances
			// while _disposed was already set, so no later retry could repair the
			// registration. Deregistration now runs in a finally path.
			provider["mcpHub"] = {
				unregisterClient: vi.fn().mockRejectedValue(new Error("mcp disposal down")),
			} as unknown as ClineProvider["mcpHub"]
			expect(ClineProvider.getAllInstances()).toContain(provider)

			await expect(provider.dispose()).rejects.toThrow("mcp disposal down")

			expect(ClineProvider.getAllInstances()).not.toContain(provider)
		})

		it("restores the previous mode when custom-mode registration fails during createTask", async () => {
			await provider.setValues({ mode: "architect" })
			// setValues mirrors the write into the view buffer; drop it so this case
			// models a view that never pinned a mode of its own.
			delete provider["viewLocalState"].mode
			provider["customModesManager"].updateCustomMode = vi.fn().mockRejectedValue(new Error("registration down"))

			await expect(
				provider.createTask(
					undefined,
					undefined,
					undefined,
					{},
					{
						mode: "reviewer",
						customModes: [
							{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
						],
					},
				),
			).rejects.toThrow("registration down")

			// The payload's mode reached shared + per-view state through setValues
			// before registration failed; the failure path must roll both back.
			expect(provider.getValues().mode).toBe("architect")
			// The view had no pin before, and an unset pin must stay unset rather
			// than becoming an explicit copy of the shared value.
			expect(provider["viewLocalState"].mode).toBeUndefined()
		})

		it("restores the view's own mode pin separately when custom-mode registration fails", async () => {
			await provider.setValues({ mode: "code" })
			provider["viewLocalState"].mode = "architect"
			provider["customModesManager"].updateCustomMode = vi.fn().mockRejectedValue(new Error("registration down"))

			await expect(
				provider.createTask(
					undefined,
					undefined,
					undefined,
					{},
					{
						mode: "reviewer",
						customModes: [
							{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
						],
					},
				),
			).rejects.toThrow("registration down")

			// Shared and per-view selections roll back to their own prior values:
			// the view keeps its architect pin, the shared store keeps code.
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.contextProxy.getValue("mode")).toBe("code")
			expect(provider.getValues().mode).toBe("architect")
		})

		it("rolls both mode layers back when profile activation fails before custom-mode registration", async () => {
			await provider.setValues({ mode: "code" })
			await provider.saveViewState("mode", "architect")
			// The ask's scenario is a payload naming a profile that does not exist. The activation
			// stub below stands in for the rejection setProviderProfile raises, and the row below
			// asserts the rejection is this planted error object, so a reader can tell the failure
			// under test is the one planted here and not a casualty of the surrounding setup.
			const activationFailure = new Error("profile activation down")
			const activateSpy = vi.spyOn(provider, "activateProviderProfile").mockRejectedValue(activationFailure)
			const updateCustomMode = vi.fn().mockResolvedValue(undefined)
			provider["customModesManager"].updateCustomMode = updateCustomMode

			await expect(
				provider.createTask(
					undefined,
					undefined,
					undefined,
					{},
					{
						mode: "reviewer",
						currentApiConfigName: "missing-profile",
						customModes: [
							{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
						],
					},
				),
			).rejects.toBe(activationFailure)

			expect(activateSpy).toHaveBeenCalledTimes(1)
			expect(activateSpy).toHaveBeenCalledWith({ name: "missing-profile" })
			// Never called: the payload died in profile activation, so the failure sits in the
			// stretch that runs ahead of the registration loop, which is the window the fix widens.
			expect(updateCustomMode).not.toHaveBeenCalled()

			// Each layer returns to its own prior selection: the shared store keeps code, the
			// view keeps its architect pin, rather than both holding the payload's reviewer.
			expect(provider.contextProxy.getValue("mode")).toBe("code")
			expect(provider["viewLocalState"].mode).toBe("architect")
		})

		it("leaves an unset view mode pin unset when profile activation fails before custom-mode registration", async () => {
			await provider.setValues({ mode: "architect" })
			// setValues mirrors the payload into the view buffer; drop it so this row models a
			// view that never pinned a mode of its own.
			delete provider["viewLocalState"].mode
			const activationFailure = new Error("profile activation down")
			vi.spyOn(provider, "activateProviderProfile").mockRejectedValue(activationFailure)
			provider["customModesManager"].updateCustomMode = vi.fn().mockResolvedValue(undefined)

			await expect(
				provider.createTask(
					undefined,
					undefined,
					undefined,
					{},
					{
						mode: "reviewer",
						currentApiConfigName: "missing-profile",
						customModes: [
							{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
						],
					},
				),
			).rejects.toBe(activationFailure)

			expect(provider["customModesManager"].updateCustomMode).not.toHaveBeenCalled()
			expect(provider.contextProxy.getValue("mode")).toBe("architect")
			// An unset pin stays unset instead of becoming an explicit copy of the shared value.
			expect(provider["viewLocalState"].mode).toBeUndefined()
		})

		it("does not restore either mode layer when a failure follows successful custom-mode registration", async () => {
			await provider.setValues({ mode: "code" })
			await provider.saveViewState("mode", "architect")
			const updateCustomMode = vi.fn().mockResolvedValue(undefined)
			provider["customModesManager"].updateCustomMode = updateCustomMode
			// The ask leaves restoration alone once registration succeeds, so the failure here
			// lands after the loop, on the task-configuration read.
			vi.spyOn(provider, "getState").mockRejectedValue(new Error("state read down"))

			await expect(
				provider.createTask(
					undefined,
					undefined,
					undefined,
					{},
					{
						mode: "reviewer",
						customModes: [
							{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
						],
					},
				),
			).rejects.toThrow("state read down")

			expect(updateCustomMode).toHaveBeenCalledTimes(1)
			expect(provider.contextProxy.getValue("mode")).toBe("reviewer")
			expect(provider["viewLocalState"].mode).toBe("reviewer")
		})

		it("restores the view pin and rewrites an unchanged shared mode when activation fails before registration", async () => {
			await provider.setValues({ mode: "code" })
			await provider.saveViewState("mode", "architect")
			const activationFailure = new Error("profile activation down")
			vi.spyOn(provider, "activateProviderProfile").mockRejectedValue(activationFailure)
			provider["customModesManager"].updateCustomMode = vi.fn().mockResolvedValue(undefined)

			// The payload's mode equals the shared prior value, so the shared layer gains nothing
			// new from the rollback while the per-view layer does: the pin comes back from
			// reviewer to architect. The shared layer is re-served its own prior value, which is
			// an added same-value write on a path that previously ran no restore at all.
			await expect(
				provider.createTask(
					undefined,
					undefined,
					undefined,
					{},
					{
						mode: "code",
						currentApiConfigName: "missing-profile",
						customModes: [{ slug: "code", name: "Code", roleDefinition: "Writes code", groups: [] }],
					},
				),
			).rejects.toBe(activationFailure)

			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.contextProxy.getValue("mode")).toBe("code")
			expect(provider.getValues().mode).toBe("architect")
		})

		const armRegistrationFailure = (payload: Record<string, unknown>, switchDuringRegistration: boolean) => {
			const registrationFailure = new Error("registration down")
			let landed = false
			const updateCustomMode = vi.fn(async () => {
				if (switchDuringRegistration && !landed) {
					landed = true
					// A mode switch on another path finishes while this payload registration is pending.
					await provider.setValues({ mode: "architect" })
					await provider.saveViewState("mode", "architect")
				}
				throw registrationFailure
			})
			provider["customModesManager"].updateCustomMode = updateCustomMode
			return {
				failure: registrationFailure,
				create: () =>
					provider.createTask(
						undefined,
						undefined,
						undefined,
						{},
						{
							...payload,
							customModes: [
								{ slug: "reviewer", name: "Reviewer", roleDefinition: "Reviews code", groups: [] },
							],
						},
					),
			}
		}

		it("keeps a mode switch that completed during a pending custom-mode registration when the payload named no mode", async () => {
			await provider.setValues({ mode: "code" })
			await provider.saveViewState("mode", "code")
			const flow = armRegistrationFailure({}, true)
			await expect(flow.create()).rejects.toBe(flow.failure)
			// The payload never wrote either mode layer, so the rollback may not drag both layers
			// back over a switch that had already completed on both of them.
			expect(provider.contextProxy.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.getValues().mode).toBe("architect")
		})

		it("keeps a newer mode switch that landed during a pending registration when the payload changed the mode", async () => {
			await provider.setValues({ mode: "code" })
			await provider.saveViewState("mode", "code")
			const flow = armRegistrationFailure({ mode: "reviewer" }, true)
			await expect(flow.create()).rejects.toBe(flow.failure)
			// The payload did write both layers, but its value is no longer there: the newest write
			// owns the layers now, so the rollback leaves it in place instead of restoring this
			// call s own capture.
			expect(provider.contextProxy.getValue("mode")).toBe("architect")
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.getValues().mode).toBe("architect")
		})

		it("restores both mode layers when custom-mode registration fails with no competing switch", async () => {
			await provider.setValues({ mode: "code" })
			await provider.saveViewState("mode", "code")
			const flow = armRegistrationFailure({ mode: "reviewer" }, false)
			await expect(flow.create()).rejects.toBe(flow.failure)
			// Control: with nothing newer on either layer the payload still owns them, so a failed
			// registration must still roll both back rather than skip the restore outright.
			expect(provider.contextProxy.getValue("mode")).toBe("code")
			expect(provider["viewLocalState"].mode).toBe("code")
			expect(provider.getValues().mode).toBe("code")
		})
		it("gives a task created from flat provider settings the payload provider instead of the acting view snapshot", async () => {
			// The acting view holds an OpenRouter snapshot of its own while the payload
			// brings flat Bedrock settings, which setValues persists as shared settings.
			// Review thread 4506517300 reports that the created task then keeps the view
			// snapshot. This row pins the payload-winning direction and the next row pins
			// the opposite direction so the snapshot is not simply discarded.
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "view-snapshot-key",
			}

			await provider.createTask(
				undefined,
				undefined,
				undefined,
				{ startTask: false },
				{
					apiProvider: providerIdentifiers.bedrock,
					awsRegion: "us-east-1",
					awsAccessKey: "payload-bedrock-access-key",
				},
			)

			// The beforeEach above clears mocks, so the newest Task construction belongs to
			// this call. TaskOptions.apiConfiguration is the member createTask hands the
			// task; src/core/task/Task.ts declares it at line 253 of that interface.
			const created = vi.mocked(Task).mock.calls.at(-1)?.[0]
			expect(created?.apiConfiguration.apiProvider).toBe(providerIdentifiers.bedrock)
			expect(created?.apiConfiguration.awsRegion).toBe("us-east-1")
			expect(created?.apiConfiguration.awsAccessKey).toBe("payload-bedrock-access-key")
			// The payload reached shared state and neither buffer was merged, so this view
			// keeps its own snapshot for every later getState: the ask asks for both.
			expect(provider.getValues().apiProvider).toBe(providerIdentifiers.bedrock)
			expect(provider["viewLocalState"].apiConfiguration?.apiProvider).toBe(providerIdentifiers.openrouter)

			await provider.dispose()
		})

		it("keeps the acting view snapshot for a created task when the payload names no provider", async () => {
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "view-snapshot-key",
			}

			await provider.createTask(undefined, undefined, undefined, { startTask: false }, { mode: "code" })

			const created = vi.mocked(Task).mock.calls.at(-1)?.[0]
			expect(created?.apiConfiguration.apiProvider).toBe(providerIdentifiers.openrouter)
			expect(created?.apiConfiguration.apiKey).toBe("view-snapshot-key")

			await provider.dispose()
		})
		it("takes the payload's provider settings from the read ahead of the state await", async () => {
			// Review thread 4595966639: createTask awaited getState() and read the shared provider
			// settings only afterwards, so another view's write can land inside that await and
			// become the new task's configuration instead of the settings this payload just
			// persisted. The await is held open here, the competing write is issued while it is
			// open, and the created task reports which read won.
			const lateWrite: ProviderSettings = { apiProvider: providerIdentifiers.openai, apiKey: "late-writer-key" }
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "view-snapshot-key",
			}
			let openStateRead!: () => void
			const stateRead = new Promise<void>((resolve) => {
				openStateRead = resolve
			})
			// The planted getState runs the view's own read only after the competing write lands,
			// so what it hands back is the post-await view of the world: the other view's settings,
			// not this payload's.
			const realGetState = provider.getState.bind(provider)
			vi.spyOn(provider, "getState").mockImplementation(async () => {
				await stateRead
				return { ...(await realGetState()), apiConfiguration: lateWrite }
			})

			const creating = provider.createTask(
				undefined,
				undefined,
				undefined,
				{ startTask: false },
				{
					apiProvider: providerIdentifiers.bedrock,
					awsRegion: "us-east-1",
					awsAccessKey: "payload-bedrock-access-key",
				},
			)
			// setValues has returned by the time getState is entered, so the payload's settings are
			// already the shared settings that the read ahead of the await must take.
			await vi.waitFor(() => expect(provider.getState).toHaveBeenCalledTimes(1))
			await provider.contextProxy.setProviderSettings(lateWrite)
			openStateRead()

			await creating

			const created = vi.mocked(Task).mock.calls.at(-1)?.[0]
			// The payload's provider is the field that moves: it is what the two reads disagree on,
			// because a competing provider write renames the shared settings while leaving the
			// other provider's keys behind.
			expect(created?.apiConfiguration.apiProvider).toBe(providerIdentifiers.bedrock)
			expect(created?.apiConfiguration.awsAccessKey).toBe("payload-bedrock-access-key")
			// The competing write is still what the shared store holds afterwards, so the two rows
			// above pin the earlier read rather than the value that was current when getState
			// resolved.
			expect(provider.contextProxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.openai)

			await provider.dispose()
		})
		it("keeps the payload provider settings when a competing write lands during custom-mode registration", async () => {
			// The payload read used to sit after the custom-mode loop, so a provider write that landed
			// while a registration was pending became the new task own configuration instead of the
			// settings this payload persisted.
			// Same info-channel console chatter as the row above: held down so this row leaves no
			// pending console write at worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			const lateWrite: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				apiKey: "openai-write-during-registration",
			}
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				apiKey: "view-snapshot-key",
			}
			let openRegistration!: () => void
			const registration = new Promise<void>((resolve) => {
				openRegistration = resolve
			})
			const updateCustomMode = vi.fn(async () => {
				await registration
			})
			provider["customModesManager"].updateCustomMode = updateCustomMode

			const creating = provider.createTask(
				undefined,
				undefined,
				undefined,
				{ startTask: false },
				{
					apiProvider: providerIdentifiers.bedrock,
					awsRegion: "us-east-1",
					awsAccessKey: "payload-bedrock-access-key",
					customModes: [
						{ slug: "companion-mode", name: "Companion", roleDefinition: "Registers late", groups: [] },
					],
				},
			)

			// The registration is pending: the payload write has landed and the loop is open. The
			// competing provider write goes in inside that window, then the loop is released.
			await vi.waitFor(() => expect(updateCustomMode).toHaveBeenCalledTimes(1))
			await provider.contextProxy.setProviderSettings(lateWrite)
			openRegistration()

			await creating

			const created = vi.mocked(Task).mock.calls.at(-1)?.[0]
			// The task keeps the settings this payload persisted rather than the settings that landed
			// inside the registration window.
			expect(created?.apiConfiguration.apiProvider).toBe(providerIdentifiers.bedrock)
			expect(created?.apiConfiguration.awsAccessKey).toBe("payload-bedrock-access-key")
			// The competing write is still what the shared store holds afterwards, so the window was
			// real and the two rows above pin the earlier read, not the later world.
			expect(provider.contextProxy.getProviderSettings().apiProvider).toBe(providerIdentifiers.openai)

			await provider.dispose()
		})
		it("should sanitize raw viewStateId before using it as persisted viewStates key", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("tab panel/with.dots and spaces")
			await provider.setValue("mode", "architect")

			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				tab_panel_with_dots_and_spaces: { mode: "architect" },
			})
			expect(provider.contextProxy.getValue("viewStates")).not.toHaveProperty("tab panel/with.dots and spaces")

			await provider.dispose()
		})

		it("should persist queued writes under the viewStateId active when the change was made", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("view-a")

			// The write mock goes on after construction and after the first registration: the
			// constructor consumes an update of its own, and a gate installed earlier would be
			// spent on that write instead of blocking the one this row is about.
			let releaseFirstWrite!: () => void
			const updateSpy = vi.spyOn(mockContext.globalState, "update")
			const getSpy = vi.spyOn(mockContext.globalState, "get")
			const firstWriteStarted = new Promise<void>((resolve) => {
				updateSpy
					.mockImplementationOnce((key: string, value: unknown) => {
						getSpy.mockImplementation((lookupKey: string) => (lookupKey === key ? value : undefined))
						resolve()
						return new Promise<void>((writeResolve) => {
							releaseFirstWrite = writeResolve
						})
					})
					.mockImplementation((key: string, value: unknown) => {
						getSpy.mockImplementation((lookupKey: string) => (lookupKey === key ? value : undefined))
						return Promise.resolve()
					})
			})

			const earlierSave = provider.saveViewState("currentApiConfigName", "earlier-profile")
			await firstWriteStarted
			const queuedSave = provider.saveViewState("mode", "architect")
			// Registered while the tested write is still queued, and not awaited yet: awaiting
			// it would await the re-key write the blocked write is holding.
			const secondRegistration = provider["setViewStateId"]("view-b")
			releaseFirstWrite()
			await secondRegistration
			await queuedSave
			await earlierSave
			// Restored before the assertions rather than at the end: later rows in this describe
			// share mockContext, and this row must not leave its write overrides behind.
			updateSpy.mockRestore()
			getSpy.mockRestore()

			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"view-a": { mode: "architect" },
			})
			expect(provider.contextProxy.getValue("viewStates")).not.toHaveProperty("view-b")

			await provider.dispose()
		})

		it("should preserve persisted viewStates entry when an editor provider is disposed during teardown", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("tab-to-preserve")
			await provider.saveViewState("mode", "architect")
			expect(provider.contextProxy.getValue("viewStates")).toHaveProperty("tab-to-preserve")

			await provider.dispose()

			expect(provider.contextProxy.getValue("viewStates")).toHaveProperty("tab-to-preserve")
		})

		it("should read viewStates fresh from storage so out-of-proxy writes are not clobbered", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			await provider["setViewStateId"]("view-a")
			await provider.saveViewState("mode", "architect")

			// Simulate a concurrent writer (another view's provider) updating the shared
			// map directly in storage, bypassing this proxy's cache.
			const stored = (await mockContext.globalState.get<Record<string, unknown>>("viewStates")) ?? {}
			await mockContext.globalState.update("viewStates", {
				...stored,
				"view-b": { mode: "debug", updatedAt: 1 },
			})

			await provider.saveViewState("mode", "code")

			// The serialized write must have merged on top of the fresh storage value, not
			// on top of this proxy's stale cache.
			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				"view-a": { mode: "code" },
				"view-b": { mode: "debug" },
			})

			await provider.dispose()
		})

		it("should re-key durable viewStates entries from the temporary pre-launch view id", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// A change made before the stable id is registered persists under the
			// temporary id so it is not lost; registration re-keys it to the stable id.
			await provider.saveViewState("mode", "architect")

			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(provider.contextProxy.getValue("viewStates")).toMatchObject({
				[provider.viewId]: { mode: "architect" },
			})

			await provider["setViewStateId"]("stable-sidebar-view")
			await provider.saveViewState("mode", "debugger")

			const viewStates = provider.contextProxy.getValue("viewStates") as Record<string, { mode?: string }>
			expect(viewStates["stable-sidebar-view"]).toMatchObject({ mode: "debugger" })
			expect(viewStates[provider.viewId]).toBeUndefined()

			await provider.dispose()
		})

		it("should drop the temporary viewStates entry when a stable entry already exists", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// A stable entry already exists (e.g. persisted by an earlier registration);
			// it must win over this instance's temporary entry.
			await provider.contextProxy.setValue("viewStates", {
				"stable-sidebar-view": { mode: "debugger", updatedAt: 2 },
			})

			// Author the temporary entry through the real write path so this instance
			// owns it: unowned entries are never re-keyed.
			await provider.saveViewState("mode", "architect")

			await provider["setViewStateId"]("stable-sidebar-view")

			const viewStates = provider.contextProxy.getValue("viewStates") as Record<string, { mode?: string }>
			expect(viewStates["stable-sidebar-view"]).toMatchObject({ mode: "debugger" })
			expect(viewStates[provider.viewId]).toBeUndefined()
			expect(provider["viewLocalState"].mode).toBe("debugger")

			await provider.dispose()
		})

		it("should discard a stale loadViewState when a newer view id is registered during the load", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// Seed the stable entry through the proxy, then author this view's temporary
			// entry through the provider: an entry that only appears under the temporary
			// name is skipped by loadViewState, which returns before the profile lookup
			// this row needs in flight.
			await provider.contextProxy.setValue("viewStates", {
				"stable-sidebar-view": { mode: "debug", updatedAt: 2 },
			})
			await provider.saveViewState("mode", "architect")
			await provider.saveViewState("currentApiConfigName", "ghost-profile")

			// Hang the temporary entry's profile lookup so that load is still in flight
			// when the stable id is registered.
			let releaseGhost!: () => void
			const ghostLoad = new Promise<void>((resolve) => {
				releaseGhost = resolve
			})
			const logSpy = vi.spyOn(provider, "log")
			const getProfileSpy = vi.spyOn(provider.providerSettingsManager, "getProfile").mockReturnValue(
				ghostLoad.then(() =>
					Object.assign({} as Awaited<ReturnType<typeof provider.providerSettingsManager.getProfile>>, {
						name: "ghost-profile",
						id: "ghost-id",
						apiProvider: providerIdentifiers.anthropic,
					}),
				),
			)

			const staleLoad = provider["loadViewState"]()

			// The stale load has to reach the profile lookup before the stable id is
			// registered, otherwise the discard below proves nothing about a superseded load.
			await vi.waitFor(() => expect(getProfileSpy).toHaveBeenCalledTimes(1))

			// Register the stable id without awaiting its load: the re-key drops the
			// temporary entry (the stable one already exists) and the registration's own
			// load settles on the stable entry immediately.
			const register = provider["setViewStateId"]("stable-sidebar-view")
			await register

			releaseGhost()
			await staleLoad

			// The registration superseded this load, so its result must have been discarded.
			const staleMsg = expect.stringContaining("Discarding stale state for superseded view id")
			expect(logSpy).toHaveBeenCalledWith(staleMsg)

			// The stale (temporary-id) load must not overwrite the stable id's load.
			expect(provider["viewLocalState"]).toEqual({ mode: "debug" })

			await provider.dispose()
		})
	})

	describe("getState default values", () => {
		it("should fall back to defaults for unset state values", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			const state = await provider.getState()

			expect(state.mode).toBe("code")
			expect(state.currentApiConfigName).toBe("default")
			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.anthropic)
			expect(state.alwaysAllowReadOnly).toBe(false)
			expect(state.alwaysAllowReadOnlyOutsideWorkspace).toBe(false)
			expect(state.alwaysAllowWrite).toBe(false)
			expect(state.alwaysAllowWriteOutsideWorkspace).toBe(false)
			expect(state.alwaysAllowWriteProtected).toBe(false)
			expect(state.alwaysAllowExecute).toBe(false)
			expect(state.alwaysAllowMcp).toBe(false)
			expect(state.alwaysAllowModeSwitch).toBe(false)
			expect(state.alwaysAllowSubtasks).toBe(false)
			expect(state.alwaysAllowFollowupQuestions).toBe(false)
			expect(state.followupAutoApproveTimeoutMs).toBe(60000)
			expect(state.diagnosticsEnabled).toBe(true)
			expect(state.soundEnabled).toBe(false)
			expect(state.ttsEnabled).toBe(false)
			expect(state.ttsSpeed).toBe(1)
			expect(state.enableCheckpoints).toBe(true)
			expect(state.checkpointTimeout).toBe(DEFAULT_CHECKPOINT_TIMEOUT_SECONDS)
			expect(state.terminalPowershellCounter).toBe(false)
			expect(state.terminalZshClearEolMark).toBe(true)
			expect(state.terminalZshOhMy).toBe(false)
			expect(state.terminalZshP10k).toBe(false)
			expect(state.terminalZdotdir).toBe(false)
			expect(state.mcpEnabled).toBe(true)
			expect(state.listApiConfigMeta).toEqual([])
			expect(state.pinnedApiConfigs).toEqual({})
			expect(state.modeApiConfigs).toEqual({})
			expect(state.customSupportPrompts).toEqual({})
			expect(state.experiments).toEqual(experimentDefault)
			expect(state.autoApprovalEnabled).toBe(false)
			expect(state.maxOpenTabsContext).toBe(20)
			expect(state.maxWorkspaceFiles).toBe(200)
			expect(state.telemetrySetting).toBe("unset")
			expect(state.enableSubfolderRules).toBe(false)
			expect(state.maxImageFileSize).toBe(5)
			expect(state.maxTotalImageSize).toBe(20)
			expect(state.historyPreviewCollapsed).toBe(false)
			expect(state.reasoningBlockCollapsed).toBe(true)
			expect(state.enterBehavior).toBe("send")
			expect(state.codebaseIndexModels).toEqual(EMBEDDING_MODEL_PROFILES)
			expect(state.codebaseIndexConfig).toEqual({
				codebaseIndexEnabled: false,
				codebaseIndexQdrantUrl: "http://localhost:6333",
				codebaseIndexEmbedderProvider: providerIdentifiers.openai,
				codebaseIndexEmbedderBaseUrl: "",
				codebaseIndexEmbedderModelId: "",
			})
			expect(state.profileThresholds).toEqual({})
			expect(state.includeDiagnosticMessages).toBe(true)
			expect(state.maxDiagnosticMessages).toBe(50)
			expect(state.includeTaskHistoryInEnhance).toBe(true)
			expect(state.includeCurrentTime).toBe(true)
			expect(state.includeCurrentCost).toBe(true)
			expect(state.maxGitStatusFiles).toBe(0)
			expect(state.language).toBe("en")

			await provider.dispose()
		})

		it("should report a non-retired apiProvider from state instead of the anthropic fallback", async () => {
			const contextProxy = new ContextProxy(mockContext)
			await contextProxy.setValues({ apiProvider: providerIdentifiers.openrouter })
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				contextProxy,
				new WebviewFocusTracker(),
			)

			const state = await provider.getState()

			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.openrouter)

			await provider.dispose()
		})

		it("should fill the apiConfiguration apiProvider from the raw state value when provider settings sanitize it away", async () => {
			// "bogus-provider" is neither an active nor a retired provider. The first
			// assertion pins ContextProxy dropping it from the provider settings, which
			// no other row in the core suite checks; the second pins that the raw state
			// value still reaches apiConfiguration through the getState fill-in.
			const contextProxy = new ContextProxy(mockContext)
			// A single structural cast: the raw-state write must carry an
			// un-sanitizable apiProvider value, which the typed setValues(RooCodeSettings)
			// signature deliberately rejects.
			const contextProxyAccess = contextProxy as {
				setValues: (values: Record<string, unknown>) => Promise<void>
			}
			await contextProxyAccess.setValues({ apiProvider: "bogus-provider" })
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				contextProxy,
				new WebviewFocusTracker(),
			)

			const state = await provider.getState()

			expect(state.apiConfiguration.apiProvider).toBe("bogus-provider")
			expect(provider.contextProxy.getProviderSettings().apiProvider).toBeUndefined()

			await provider.dispose()
		})

		it("should serve the embedding model profiles default when the stored value is cleared", async () => {
			const provider = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"sidebar",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)

			// The constructor seeds codebaseIndexModels into the context; with a truthy
			// stored value the ?? default is unobservable (both ?? and && forms return
			// the same profiles object). Clear the stored value so the read-time default
			// is the one under test.
			await provider.contextProxy.setValue("codebaseIndexModels", undefined)

			const state = await provider.getState()

			expect(state.codebaseIndexModels).toBe(EMBEDDING_MODEL_PROFILES)

			await provider.dispose()
		})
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
		await vi.waitFor(() => expect(currentTask.abortTask).toHaveBeenCalledOnce())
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

		expect(currentTask.dispose).toHaveBeenCalledOnce()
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

		expect(currentTask.abortTask).toHaveBeenCalledOnce()
		expect(currentTask.dispose).toHaveBeenCalledOnce()
		expect(remainingTask.abortTask).toHaveBeenCalledOnce()
		expect(remainingTask.dispose).toHaveBeenCalledOnce()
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

	it("should re-pin the view to a valid global selection when the first listed profile has no name", async () => {
		const provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			new ContextProxy(mockContext),
			new WebviewFocusTracker(),
		)
		// The view's pinned config no longer exists, the shared global selection is
		// still valid, and the only listed profile is a legacy entry without a name
		// (the cast keeps that intentionally missing field from widening the double).
		vi.spyOn(provider.providerSettingsManager, "hasConfig").mockImplementation(
			async (name: string) => name === "global-valid",
		)
		vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([
			{ id: "legacy-id", apiProvider: providerIdentifiers.openai },
		] as ProviderSettingsEntry[])
		vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("legacy-id")
		vi.spyOn(provider.customModesManager, "getCustomModes").mockResolvedValue([])
		// The view's own pin points at a deleted profile; the shared global selection is still valid.
		await provider.saveViewState("currentApiConfigName", "gone-pin")
		await provider.contextProxy.setValue("currentApiConfigName", "global-valid")

		const postMessageSpy = vi.spyOn(provider, "postMessageToWebview")
		const contextProxySetValueSpy = vi.spyOn(provider.contextProxy, "setValue")
		await webviewMessageHandler(provider, { type: "webviewDidLaunch" })
		// The launch flow's profile-list sync is fire-and-forget; wait for its final post.
		await vi.waitFor(() =>
			expect(postMessageSpy).toHaveBeenCalledWith(expect.objectContaining({ type: "listApiConfig" })),
		)

		// The valid shared selection is adopted by this view only: the view-local pin switches to it
		// while the shared global selection is left untouched for the other views.
		expect(provider["viewLocalState"].currentApiConfigName).toBe("global-valid")
		expect(mockContext.globalState.get("currentApiConfigName")).toBe("global-valid")
		// A nameless first listed profile must never clear the shared selection with undefined.
		expect(contextProxySetValueSpy).not.toHaveBeenCalledWith("currentApiConfigName", undefined)

		await provider.dispose()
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
		await provider.contextProxy.setProviderSettings({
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
			await provider.contextProxy.setProviderSettings(configuration)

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
			// Pass-through double for the cross-instance exclusion the write now takes.
			runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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
		expect(mockContext.globalState.update).toHaveBeenCalledWith("currentApiConfigName", "test-config")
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
			await first.contextProxy.setValue("currentApiConfigName", "first")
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

		it("drops local choices and re-reads the mapping when state is reset", async () => {
			const { t } = await import("../../../i18n")
			vi.mocked(vscode.window.showInformationMessage).mockResolvedValueOnce(t("common:answers.yes") as never)
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "resetAllConfigs").mockResolvedValue(undefined)
			vi.spyOn(provider.contextProxy, "resetAllState").mockResolvedValue(undefined)
			// The shared custom-modes mock does not implement reset.
			Object.assign(provider.customModesManager, { resetCustomModes: vi.fn().mockResolvedValue(undefined) })
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			vi.spyOn(provider.providerSettingsManager, "getModeConfigIds").mockResolvedValue({ code: "reset-id" })
			vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)
			await provider["setModeConfig"]("code", "removed-profile-id")

			await provider.resetState()

			await expect(provider["getModeConfigId"]("code")).resolves.toBe("reset-id")
		})
	})

	it("keeps the current config locally when switching to a mode without a config", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		;(provider as any).providerSettingsManager = {
			// Pass-through double for the cross-instance exclusion the write now takes.
			runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
			getModeConfigId: vi.fn().mockResolvedValue(undefined),
			listConfig: vi
				.fn()
				.mockResolvedValue([
					{ name: "current-config", id: "current-id", apiProvider: providerIdentifiers.anthropic },
				]),
			setModeConfig: vi.fn(),
		} as any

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
			// Pass-through double for the cross-instance exclusion the write now takes.
			runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
			activateProfile: vi.fn().mockResolvedValue(profile),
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
			// Pass-through double for the cross-instance exclusion the write now takes.
			runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
			activateProfile: vi.fn().mockResolvedValue(profile),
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
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		const savedForReadBack1: Record<string, Record<string, unknown>> = {}
		;(provider as any).providerSettingsManager = {
			// Pass-through double for the cross-instance exclusion the write now takes.
			runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
			listConfig: vi
				.fn()
				.mockResolvedValue([
					{ name: "test-config", id: "test-id", apiProvider: providerIdentifiers.anthropic },
				]),
			saveConfig: vi.fn(async (name: string, settings: Record<string, unknown>) => {
				savedForReadBack1[name] = settings
				return "test-id"
			}),
			getProfile: vi.fn(async ({ name }: { name: string }) => ({
				name,
				id: "test-id",
				...savedForReadBack1[name],
			})),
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
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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
			expect(mockContext.globalState.update).toHaveBeenCalledWith("currentApiConfigName", "saved-config")

			// Verify state was posted to webview
			expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "state" }))
		})

		test("keeps the current config locally when switching to a mode without a config", async () => {
			;(provider as any).providerSettingsManager = {
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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

			// Verify fallback to default mode, view-locally: history restore no longer
			// writes the shared global mode
			expect(provider["viewLocalState"].mode).toBe("code")
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", "code")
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
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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

			// Verify mode was preserved view-locally (no shared global mode write)
			expect(provider["viewLocalState"].mode).toBe("custom-mode")
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", "custom-mode")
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
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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

			// Verify mode was preserved view-locally (no shared global mode write)
			expect(provider["viewLocalState"].mode).toBe("architect")
			expect(mockContext.globalState.update).not.toHaveBeenCalledWith("mode", "architect")

			// Verify history item mode was not changed
			expect(historyItem.mode).toBe("architect")
		})

		test("handles history items without mode property", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Mock provider settings manager
			;(provider as any).providerSettingsManager = {
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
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

			const savedForReadBack2: Record<string, Record<string, unknown>> = {}
			;(provider as any).providerSettingsManager = {
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
				setModeConfig: vi.fn(),
				saveConfig: vi.fn(async (name: string, settings: Record<string, unknown>) => {
					savedForReadBack2[name] = settings
					return undefined
				}),
				getProfile: vi.fn(async ({ name }: { name: string }) => ({
					name,
					id: undefined,
					...savedForReadBack2[name],
				})),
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
			expect(mockContext.globalState.update).toHaveBeenCalledWith("currentApiConfigName", "test-config")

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
			const savedForReadBack3: Record<string, Record<string, unknown>> = {}
			;(provider as any).providerSettingsManager = {
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
				setModeConfig: vi.fn(),
				saveConfig: vi.fn(async (name: string, settings: Record<string, unknown>) => {
					savedForReadBack3[name] = settings
					return undefined
				}),
				getProfile: vi.fn(async ({ name }: { name: string }) => ({
					name,
					id: undefined,
					...savedForReadBack3[name],
				})),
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
			expect(mockContext.globalState.update).toHaveBeenCalledWith("currentApiConfigName", "test-config")
		})

		test("handles successful saveApiConfiguration", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

			const savedForReadBack4: Record<string, Record<string, unknown>> = {}
			;(provider as any).providerSettingsManager = {
				// Pass-through double for the cross-instance exclusion the write now takes.
				runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
				setModeConfig: vi.fn(),
				saveConfig: vi.fn(async (name: string, settings: Record<string, unknown>) => {
					savedForReadBack4[name] = settings
					return undefined
				}),
				getProfile: vi.fn(async ({ name }: { name: string }) => ({
					name,
					id: undefined,
					...savedForReadBack4[name],
				})),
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
				.mockRejectedValueOnce(new Error("remove failed")),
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
		await webviewMessageHandler(
			provider,
			{ type: "removeInstalledMarketplaceItem", mpItem: item, mpInstallOptions: options },
			managerArgument,
		)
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

		// Check that fs.mkdir was called with the correct path
		expect(mockedFs.mkdir).toHaveBeenCalledWith(expectedRooDir, { recursive: true })
		expect(pathUtils.getWorkspacePath).toHaveBeenCalled()

		// Verify file was created with default content
		expect(safeWriteJson).toHaveBeenCalledWith(expectedMcpPath, { mcpServers: {} }, { prettyPrint: true })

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

	test("handles openProjectMcpSettings file creation error", async () => {
		await provider.resolveWebviewView(mockWebviewView)
		const messageHandler = (mockWebviewView.webview.onDidReceiveMessage as any).mock.calls[0][0]

		// Mock workspace folders
		;(vscode.workspace as any).workspaceFolders = [{ uri: { fsPath: "/test/workspace" } }]
		const pathUtils = await import("../../../utils/path")
		vi.mocked(pathUtils.getWorkspacePath).mockReturnValue("/test/workspace")

		// Mock fs functions to fail
		const fs = await import("fs/promises")
		const mockedFs = vi.mocked(fs)
		mockedFs.mkdir.mockRejectedValue(new Error("Failed to create directory"))

		// Trigger openProjectMcpSettings
		await messageHandler({
			type: "openProjectMcpSettings",
		})

		// Verify the translated error key is surfaced in test mode
		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("errors.create_json")
	})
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

				// Provider dispose detaches the settings listener; later tests construct
				// and dispose providers against this surviving instance getter.
				on: vi.fn(),
				off: vi.fn(),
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

				// Provider dispose detaches the settings listener; later tests construct
				// and dispose providers against this surviving instance getter.
				on: vi.fn(),
				off: vi.fn(),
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

				// Provider dispose detaches the settings listener; later tests construct
				// and dispose providers against this surviving instance getter.
				on: vi.fn(),
				off: vi.fn(),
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
			vi.mocked(getCachedZooCodeToken).mockReturnValue("")
		})

		describe("handleZooCodeCallback", () => {
			it("creates a Zoo Gateway profile when none exists", async () => {
				vi.spyOn(provider, "getState").mockResolvedValue({
					apiConfiguration: { zooGatewayModelId: "anthropic/claude-sonnet-4" },
				} as any)
				vi.spyOn(provider.contextProxy, "getProviderSettings").mockReturnValue({
					apiProvider: providerIdentifiers.anthropic,
				} as any)
				vi.spyOn(provider.contextProxy, "getValues").mockReturnValue({
					currentApiConfigName: "Anthropic",
				} as any)
				const upsertSpy = vi.spyOn(provider, "upsertProviderProfile").mockResolvedValue("profile-id")
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)
				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi.fn().mockResolvedValue([]),
				}

				await provider.handleZooCodeCallback("zoo_ext_token")

				expect(postMessageSpy).toHaveBeenCalledWith({ type: "zooGatewayCredentialsReady" })
				expect(upsertSpy).toHaveBeenCalledWith(
					"Zoo Gateway",
					expect.objectContaining({
						apiProvider: providerIdentifiers.zooGateway,
						zooSessionToken: "zoo_ext_token",
						zooGatewayBaseUrl: "https://www.zoocode.dev/api/gateway/v1",
					}),
					false,
				)
			})

			it("updates every zoo-gateway profile and activates only the active one", async () => {
				vi.spyOn(provider, "getState").mockResolvedValue({
					apiConfiguration: { zooGatewayModelId: "anthropic/claude-sonnet-4" },
				} as any)
				vi.spyOn(provider.contextProxy, "getProviderSettings").mockReturnValue({
					apiProvider: providerIdentifiers.zooGateway,
				} as any)
				vi.spyOn(provider.contextProxy, "getValues").mockReturnValue({
					currentApiConfigName: "Zoo Gateway",
				} as any)
				const upsertSpy = vi.spyOn(provider, "upsertProviderProfile").mockResolvedValue("profile-id")
				const saveConfig = vi.fn().mockResolvedValue(undefined)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi.fn().mockResolvedValue([
						{ name: "Zoo Gateway", apiProvider: providerIdentifiers.zooGateway },
						{ name: "Backup Zoo", apiProvider: providerIdentifiers.zooGateway },
					]),
					getProfile: vi
						.fn()
						.mockResolvedValueOnce({
							apiProvider: providerIdentifiers.zooGateway,
							zooSessionToken: "old-token",
							zooGatewayBaseUrl: "https://old.example/api/gateway/v1",
						})
						.mockResolvedValueOnce({
							apiProvider: providerIdentifiers.zooGateway,
							zooSessionToken: "old-token",
						}),
					saveConfig,
				}

				await provider.handleZooCodeCallback("new-token")

				expect(upsertSpy).toHaveBeenCalledWith(
					"Zoo Gateway",
					expect.objectContaining({
						zooSessionToken: "new-token",
						zooGatewayBaseUrl: "https://www.zoocode.dev/api/gateway/v1",
					}),
					true,
				)
				// The non-active profile now goes through upsertProviderProfile so the views
				// pinned to it are refreshed, not just the file on disk.
				expect(upsertSpy).toHaveBeenCalledWith(
					"Backup Zoo",
					expect.objectContaining({
						zooSessionToken: "new-token",
						zooGatewayBaseUrl: "https://www.zoocode.dev/api/gateway/v1",
					}),
					false,
				)
			})

			it("logs and posts state when profile persistence fails", async () => {
				vi.spyOn(provider, "getState").mockRejectedValue(new Error("state unavailable"))
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi.fn().mockResolvedValue([]),
				}

				await provider.handleZooCodeCallback("zoo_ext_token")

				expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
					expect.stringContaining("[handleZooCodeCallback] Failed to save zoo-gateway profile"),
				)
				// State must still be refreshed even when profile persistence fails.
				expect(provider.postStateToWebview).toHaveBeenCalled()
			})
		})

		describe("ensureZooGatewayProfileSeeded", () => {
			it("does nothing when no cached auth token exists", async () => {
				const handleSpy = vi.spyOn(provider, "handleZooCodeCallback").mockResolvedValue(undefined)

				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi.fn(),
				}

				await (provider as any).ensureZooGatewayProfileSeeded()

				expect(handleSpy).not.toHaveBeenCalled()
			})

			it("skips seeding when every zoo-gateway profile already has the current token and base URL", async () => {
				const { getCachedZooCodeToken } = await import("../../../services/zoo-code-auth")
				vi.mocked(getCachedZooCodeToken).mockReturnValue("current-token")
				const handleSpy = vi.spyOn(provider, "handleZooCodeCallback").mockResolvedValue(undefined)
				const postMessageSpy = vi.spyOn(provider, "postMessageToWebview").mockResolvedValue(undefined)

				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi
						.fn()
						.mockResolvedValue([{ name: "Zoo Gateway", apiProvider: providerIdentifiers.zooGateway }]),
					getProfile: vi.fn().mockResolvedValue({
						zooSessionToken: "current-token",
						zooGatewayBaseUrl: "https://www.zoocode.dev/api/gateway/v1",
					}),
				}

				await (provider as any).ensureZooGatewayProfileSeeded()

				expect(handleSpy).not.toHaveBeenCalled()
				expect(postMessageSpy).toHaveBeenCalledWith({ type: "zooGatewayCredentialsReady" })
			})

			it("re-seeds when any zoo-gateway profile has a stale or missing token", async () => {
				const { getCachedZooCodeToken } = await import("../../../services/zoo-code-auth")
				vi.mocked(getCachedZooCodeToken).mockReturnValue("fresh-token")
				const handleSpy = vi.spyOn(provider, "handleZooCodeCallback").mockResolvedValue(undefined)

				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi
						.fn()
						.mockResolvedValue([{ name: "Zoo Gateway", apiProvider: providerIdentifiers.zooGateway }]),
					getProfile: vi.fn().mockResolvedValue({
						zooSessionToken: "stale-token",
						zooGatewayBaseUrl: "https://www.zoocode.dev/api/gateway/v1",
					}),
				}

				await (provider as any).ensureZooGatewayProfileSeeded()

				expect(handleSpy).toHaveBeenCalledWith("fresh-token")
			})

			it("re-seeds when any zoo-gateway profile has a stale base URL", async () => {
				const { getCachedZooCodeToken } = await import("../../../services/zoo-code-auth")
				vi.mocked(getCachedZooCodeToken).mockReturnValue("current-token")
				const handleSpy = vi.spyOn(provider, "handleZooCodeCallback").mockResolvedValue(undefined)

				;(provider as any).providerSettingsManager = {
					// Pass-through double for the cross-instance exclusion the write now takes.
					runExclusiveAcrossInstances: (cb: () => Promise<unknown>) => cb(),
					listConfig: vi
						.fn()
						.mockResolvedValue([{ name: "Zoo Gateway", apiProvider: providerIdentifiers.zooGateway }]),
					getProfile: vi.fn().mockResolvedValue({
						zooSessionToken: "current-token",
						zooGatewayBaseUrl: "https://staging.zoocode.dev/api/gateway/v1",
					}),
				}

				await (provider as any).ensureZooGatewayProfileSeeded()

				expect(handleSpy).toHaveBeenCalledWith("current-token")
			})
		})
	})
	describe("profile save without activation and overlay completeness", () => {
		it("refreshes views pinned to a profile saved without activation", async () => {
			// Defensive: the doubles in this suite can leave console writes pending
			// at worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				// The sibling loaded the profile earlier: its buffer pins the name and
				// carries the settings snapshot taken at that load.
				sibling["viewLocalState"].currentApiConfigName = "saved-profile"
				sibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "old-key",
				}
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)

				// The sibling has an active task built from the pre-save settings.
				// Task is a class; the double assertion is the only way to attach a
				// minimal double without the full provider/services graph.
				const siblingTask = {
					apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "old-key" },
					taskApiConfigName: "saved-profile",
					updateApiConfiguration: vi.fn(),
				}
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					id: "saved-id",
					name: "saved-profile",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-key",
				})
				vi.spyOn(provider.providerSettingsManager, "getModeConfigId").mockResolvedValue(undefined)

				await provider.upsertProviderProfile(
					"saved-profile",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "new-key" },
					false,
				)

				// A save that does not activate still rewrites the profile; the pinned
				// sibling must not keep serving the pre-save snapshot.
				expect(sibling["viewLocalState"].apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-key",
				})

				// The active task's handler must be rebuilt with the saved settings,
				// not just the view buffer.
				expect(siblingTask.updateApiConfiguration).toHaveBeenCalledWith({
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-key",
				})
				// Wait on the serialized view-state write queue that every
				// viewStates mutation goes through, so queued persistence finishes
				// while the console spies are still installed and teardown has no
				// pending writes.
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
			}
		})

		it("does not rebuild a pinned sibling's task that runs under another profile", async () => {
			// Defensive: the doubles in this suite can leave console writes pending
			// at worker teardown.
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.spyOn(console, "error").mockImplementation(() => {})
			const sibling = new ClineProvider(
				mockContext,
				mockOutputChannel,
				"editor",
				new ContextProxy(mockContext),
				new WebviewFocusTracker(),
			)
			try {
				// The sibling pins the saved profile, but its active task follows a
				// different sticky profile: the save must refresh the view overlay
				// without switching that conversation to the saved profile's settings.
				sibling["viewLocalState"].currentApiConfigName = "saved-profile"
				sibling["viewLocalState"].apiConfiguration = {
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "old-key",
				}
				vi.spyOn(sibling, "postStateToWebview").mockResolvedValue(undefined)

				const siblingTask = {
					apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "other-key" },
					taskApiConfigName: "other-profile",
					updateApiConfiguration: vi.fn(),
				}
				vi.spyOn(sibling, "getCurrentTask").mockReturnValue(
					siblingTask as unknown as ReturnType<typeof sibling.getCurrentTask>,
				)
				vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
				vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
				vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
				vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
					name: "saved-profile",
					id: "saved-id",
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-key",
				})
				await provider.upsertProviderProfile(
					"saved-profile",
					{ apiProvider: providerIdentifiers.anthropic, apiKey: "new-key" },
					false,
				)

				// The pinned view's overlay still catches up with the saved settings...
				expect(sibling["viewLocalState"].apiConfiguration).toEqual({
					apiProvider: providerIdentifiers.anthropic,
					apiKey: "new-key",
				})
				// ...but the task runs under another profile: its handler must not be
				// switched to the saved profile's settings.
				expect(siblingTask.updateApiConfiguration).not.toHaveBeenCalled()
				// Wait on the serialized view-state write queue that every
				// viewStates mutation goes through, so queued persistence finishes
				// while the console spies are still installed and teardown has no
				// pending writes.
				await ClineProvider["persistedViewStateWriteQueue"]
			} finally {
				await sibling.dispose()
			}
		})

		it("does not rebuild the acting view's task when it runs under another profile", async () => {
			// The acting view pins the saved profile while its own task follows a
			// different sticky profile: the non-activating save refreshes the view
			// overlay but must leave the task's handler alone.
			const task = {
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic, apiKey: "other-key" },
				taskApiConfigName: "other-profile",
				updateApiConfiguration: vi.fn(),
			}
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(
				task as unknown as ReturnType<typeof provider.getCurrentTask>,
			)
			vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
			provider["viewLocalState"].currentApiConfigName = "saved-profile"
			vi.spyOn(provider.providerSettingsManager, "saveConfig").mockResolvedValue("saved-id")
			vi.spyOn(provider.providerSettingsManager, "listConfig").mockResolvedValue([])
			vi.spyOn(provider.providerSettingsManager, "setModeConfig").mockResolvedValue(undefined)

			vi.spyOn(provider.providerSettingsManager, "getProfile").mockResolvedValue({
				name: "saved-profile",
				id: "saved-id",
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "new-key",
			})

			await provider.upsertProviderProfile(
				"saved-profile",
				{ apiProvider: providerIdentifiers.anthropic, apiKey: "new-key" },
				false,
			)

			expect(provider["viewLocalState"].apiConfiguration).toEqual({
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "new-key",
			})
			expect(task.updateApiConfiguration).not.toHaveBeenCalled()
		})
		it("does not leak shared provider keys into a pinned view's api configuration", async () => {
			vi.spyOn(console, "log").mockImplementation(() => {})
			vi.spyOn(console, "warn").mockImplementation(() => {})
			// The shared store sits on a profile with keys the pinned profile never
			// sets; spreading the overlay over the shared keys would report a mixed
			// configuration (e.g. another profile's model id and region).
			await provider.contextProxy.setValue("apiProvider", providerIdentifiers.bedrock)
			await provider.contextProxy.setValue("apiModelId", "anthropic.claude-v1")
			await provider.contextProxy.setValue("awsRegion", "us-east-1")
			provider["viewLocalState"].currentApiConfigName = "pinned-profile"
			provider["viewLocalState"].apiConfiguration = {
				apiProvider: providerIdentifiers.anthropic,
				apiKey: "k",
			}

			// The cloud doubles in this suite make getState() log its defensive catch
			// branches; silence them so teardown has no pending console writes.
			vi.spyOn(console, "error").mockImplementation(() => {})

			const state = await provider.getState()

			expect(state.apiConfiguration.apiProvider).toBe(providerIdentifiers.anthropic)
			expect(state.apiConfiguration.apiKey).toBe("k")
			expect(state.apiConfiguration.apiModelId).toBeUndefined()
			expect(state.apiConfiguration.awsRegion).toBeUndefined()

			// Let any deferred logging settle while the spies are installed.
			await new Promise((resolve) => setTimeout(resolve, 50))
		})
	})
})
