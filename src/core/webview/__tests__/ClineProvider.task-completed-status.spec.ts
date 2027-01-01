import { RooCodeEventName } from "@roo-code/types"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"

import { ClineProvider } from "../ClineProvider"
import { Task } from "../../task/Task"
import { ContextProxy } from "../../config/ContextProxy"
import type { ProviderSettings, HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

// Mock dependencies
vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	return {
		workspace: {
			getConfiguration: vi.fn(() => ({
				get: vi.fn().mockReturnValue([]),
				update: vi.fn().mockResolvedValue(undefined),
			})),
			workspaceFolders: [],
			onDidChangeConfiguration: vi.fn(() => mockDisposable),
		},
		env: {
			uriScheme: "vscode",
			language: "en",
		},
		EventEmitter: vi.fn().mockImplementation(function () {
			return {
				event: vi.fn(),
				fire: vi.fn(),
			}
		}),
		Disposable: {
			from: vi.fn(),
		},
		window: {
			showErrorMessage: vi.fn(),
			createTextEditorDecorationType: vi.fn().mockReturnValue({
				dispose: vi.fn(),
			}),
			onDidChangeActiveTextEditor: vi.fn(() => mockDisposable),
		},
		Uri: {
			file: vi.fn().mockReturnValue({ toString: () => "file://test" }),
		},
	}
})

vi.mock("../../task/Task", () => ({
	Task: vi.fn().mockImplementation(function () {
		return {
			taskId: "mock-task-id",
			instanceId: "mock-instance-id",
			abortTask: vi.fn().mockResolvedValue(undefined),
			emit: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
		}
	}),
}))
vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn().mockResolvedValue({
			registerClient: vi.fn(),
			unregisterClient: vi.fn(),
		}),
		unregisterProvider: vi.fn(),
	},
}))
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: vi.fn().mockImplementation(function () {
		return {
			initializeFilePaths: vi.fn(),
			dispose: vi.fn(),
		}
	}),
}))
vi.mock("../../../utils/path", () => ({
	getWorkspacePath: vi.fn().mockReturnValue("/test/workspace"),
}))

// Mock TelemetryService
vi.mock("@roo-code/telemetry", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@roo-code/telemetry")>()
	return {
		// Keep the real hashDistinctId: getStateToPostToWebview hashes the machine ID
		// before posting it to the webview (issue #830).
		...actual,
		TelemetryService: {
			instance: {
				setProvider: vi.fn(),
				captureTaskCreated: vi.fn(),
			},
		},
	}
})

// Mock CloudService
vi.mock("@roo-code/cloud", () => ({
	CloudService: {
		hasInstance: vi.fn().mockReturnValue(false),
		instance: {
			isAuthenticated: vi.fn().mockReturnValue(false),
		},
	},
	getRooCodeApiUrl: vi.fn().mockReturnValue("https://api.roo-code.com"),
}))

vi.mock("../../../shared/embeddingModels", () => ({
	EMBEDDING_MODEL_PROFILES: [],
}))

vi.mock("../../../shared/modes", () => ({
	modes: [{ slug: "code", name: "Code Mode", roleDefinition: "You are a code assistant", groups: ["read", "edit"] }],
	getModeBySlug: vi.fn().mockReturnValue({
		slug: "code",
		name: "Code Mode",
		roleDefinition: "You are a code assistant",
		groups: ["read", "edit"],
	}),
	getGroupName: vi.fn().mockReturnValue("General Tools"),
	defaultModeSlug: "code",
}))

vi.mock("p-wait-for", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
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

vi.mock("axios", () => ({
	default: { get: vi.fn().mockResolvedValue({ data: { data: [] } }), post: vi.fn() },
	get: vi.fn().mockResolvedValue({ data: { data: [] } }),
	post: vi.fn(),
}))

vi.mock("delay", () => {
	const delayFn = (_ms: number) => Promise.resolve()
	delayFn.createDelay = () => delayFn
	delayFn.reject = () => Promise.reject(new Error("Delay rejected"))
	delayFn.range = () => Promise.resolve()
	return { default: delayFn }
})

vi.mock("../../../utils/storage", () => ({
	getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => defaultPath),
}))

vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../../../utils/tts", () => ({
	setTtsEnabled: vi.fn(),
	setTtsSpeed: vi.fn(),
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({ id: "claude-3-sonnet" }),
	}),
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockImplementation(async () => "mocked system prompt"),
	codeMode: "code",
}))

vi.mock("../../prompts/sections/custom-instructions")

vi.mock("../../../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("file content"),
}))

vi.mock("../diff/strategies/multi-search-replace", () => ({
	MultiSearchReplaceDiffStrategy: vi.fn().mockImplementation(function () {
		return { getName: () => "test-strategy", applyDiff: vi.fn() }
	}),
}))

vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
	CallToolResultSchema: {},
	ListResourcesResultSchema: {},
	ListResourceTemplatesResultSchema: {},
	ListToolsResultSchema: {},
	ReadResourceResultSchema: {},
	ErrorCode: { InvalidRequest: "InvalidRequest", MethodNotFound: "MethodNotFound", InternalError: "InternalError" },
	McpError: class McpError extends Error {
		code: string
		constructor(code: string, message: string) {
			super(message)
			this.code = code
			this.name = "McpError"
		}
	},
}))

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
		return { connect: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) }
	}),
}))

vi.mock("../../../services/skills/SkillsManager", () => ({
	SkillsManager: vi.fn().mockImplementation(function () {
		return {
			initialize: vi.fn().mockResolvedValue(undefined),
			dispose: vi.fn().mockResolvedValue(undefined),
		}
	}),
}))

vi.mock("../../task-persistence", async (importOriginal) => {
	const mod = await importOriginal<typeof import("../../task-persistence")>()
	return {
		...mod,
		TaskHistoryStore: vi.fn().mockImplementation(function () {
			return {
				initialize: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
				initialized: Promise.resolve(),
				get: vi.fn().mockReturnValue(undefined),
				getAll: vi.fn().mockReturnValue([]),
				upsert: vi.fn().mockResolvedValue([]),
				delete: vi.fn().mockResolvedValue(undefined),
				deleteMany: vi.fn().mockResolvedValue(undefined),
				migrateFromGlobalState: vi.fn().mockResolvedValue(undefined),
			}
		}),
		readApiMessages: vi.fn().mockResolvedValue([]),
		saveApiMessages: vi.fn().mockResolvedValue(undefined),
		saveTaskMessages: vi.fn().mockResolvedValue(undefined),
	}
})

function makeHistoryItem(id: string, overrides: Partial<HistoryItem> = {}): HistoryItem {
	return {
		id,
		number: 1,
		ts: 1,
		task: id,
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		status: "active",
		...overrides,
	}
}

type CapturedHandlers = Map<string, (...args: unknown[]) => unknown>

function makeFakeTask(): {
	task: { taskId: string; instanceId: string; on: ReturnType<typeof vi.fn> }
	handlers: CapturedHandlers
} {
	const handlers: CapturedHandlers = new Map()
	const task = {
		taskId: "child-1",
		instanceId: "instance-1",
		on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
			handlers.set(event, handler)
		}),
	}
	return { task, handlers }
}

// Drive the constructor-installed taskCreationCallback so the real TaskCompleted
// listener under test gets registered against the fake task.
function captureTaskCompletedHandler(
	provider: ClineProvider,
	fakeTask: { taskId: string; on: ReturnType<typeof vi.fn> },
) {
	provider["taskCreationCallback"](fakeTask as unknown as Task)
	const call = fakeTask.on.mock.calls.find(([event]) => event === RooCodeEventName.TaskCompleted)
	if (!call) {
		throw new Error("TaskCompleted listener was not registered")
	}
	return call[1] as (...args: unknown[]) => unknown
}

describe("ClineProvider TaskCompleted status write", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let updateTaskHistory: ReturnType<typeof vi.fn>
	let historyGet: ReturnType<typeof vi.fn>
	let consoleLogSpy: ReturnType<typeof vi.spyOn>
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>

	beforeAll(() => {
		consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {})
		consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterAll(() => {
		consoleLogSpy.mockRestore()
		consoleErrorSpy.mockRestore()
	})

	beforeEach(() => {
		vi.clearAllMocks()

		mockContext = {
			globalState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			globalStorageUri: { fsPath: "/test/storage" },
			secrets: {
				get: vi.fn().mockResolvedValue(undefined),
				store: vi.fn().mockResolvedValue(undefined),
				delete: vi.fn().mockResolvedValue(undefined),
			},
			workspaceState: {
				get: vi.fn().mockReturnValue(undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			extensionUri: { fsPath: "/test/extension" },
		} as unknown as vscode.ExtensionContext

		mockOutputChannel = {
			appendLine: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		const mockContextProxy = {
			getValues: vi.fn().mockReturnValue({}),
			getValue: vi.fn().mockReturnValue(undefined),
			setValue: vi.fn().mockResolvedValue(undefined),
			getProviderSettings: vi
				.fn()
				.mockReturnValue({ apiProvider: providerIdentifiers.anthropic, apiKey: "test" } as ProviderSettings),
			extensionUri: mockContext.extensionUri,
			globalStorageUri: mockContext.globalStorageUri,
		}

		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			mockContextProxy as unknown as ContextProxy,
			new WebviewFocusTracker(),
		)

		// The status write under test goes through this private method; swap it so the
		// assertions observe the decision without touching the real store writer.
		updateTaskHistory = vi.fn().mockResolvedValue([])
		provider["updateTaskHistory"] = updateTaskHistory as unknown as (typeof provider)["updateTaskHistory"]

		historyGet = vi.fn()
		;(provider["taskHistoryStore"] as unknown as { get: ReturnType<typeof vi.fn> }).get = historyGet
	})

	// The constructor registers the instance in ClineProvider.activeInstances and
	// only dispose() removes it; leaking it would hand a stale provider to a later
	// test via getVisibleInstance().
	afterEach(async () => {
		await provider.dispose()
	})

	it("does not record a still-awaited child completed when its completion is accepted", async () => {
		const child = makeHistoryItem("child-1", { parentTaskId: "parent-1" })
		const parent = makeHistoryItem("parent-1", { status: "delegated", awaitingChildId: "child-1" })
		historyGet.mockImplementation((id: string) => (id === "parent-1" ? parent : child))

		const { task, handlers } = makeFakeTask()
		const handler = captureTaskCompletedHandler(provider, task)

		await handler("child-1", {}, {})

		// completeDelegatedChild is the only writer that may complete a still-awaited
		// child, and it reopens the parent in the same step (issue #2677).
		expect(updateTaskHistory).not.toHaveBeenCalled()
		expect(handlers.get(RooCodeEventName.TaskCompleted)).toBeDefined()
	})

	it("still records a child completed once its parent no longer awaits it", async () => {
		const child = makeHistoryItem("child-1", { parentTaskId: "parent-1" })
		const parent = makeHistoryItem("parent-1", { status: "active", awaitingChildId: undefined })
		historyGet.mockImplementation((id: string) => (id === "parent-1" ? parent : child))

		const { task } = makeFakeTask()
		const handler = captureTaskCompletedHandler(provider, task)

		await handler("child-1", {}, {})

		expect(updateTaskHistory).toHaveBeenCalledTimes(1)
		expect(updateTaskHistory.mock.calls[0][0]).toMatchObject({ id: "child-1", status: "completed" })
	})

	it("still records a child completed when its parent record is gone", async () => {
		const child = makeHistoryItem("child-1", { parentTaskId: "parent-1" })
		historyGet.mockImplementation((id: string) => (id === "child-1" ? child : undefined))

		const { task } = makeFakeTask()
		const handler = captureTaskCompletedHandler(provider, task)

		await handler("child-1", {}, {})

		expect(updateTaskHistory).toHaveBeenCalledTimes(1)
	})

	it("reports the messages of its own tasks with the task they belong to", () => {
		const { task, handlers } = makeFakeTask()
		captureTaskCompletedHandler(provider, task)
		const onMessage = vi.fn()
		provider.on(RooCodeEventName.Message, onMessage)

		const message = { ts: 1, type: "say", say: "text", text: "hello" }
		handlers.get(RooCodeEventName.Message)?.({ action: "created", message })

		expect(onMessage).toHaveBeenCalledExactlyOnceWith({ taskId: "child-1", action: "created", message })
	})

	it("does not report a message that the user deleted, also when its task is no longer open", () => {
		const { task, handlers } = makeFakeTask()
		const kept = { ts: 1, type: "say", say: "text", text: "kept" }
		captureTaskCompletedHandler(provider, Object.assign(task, { clineMessages: [kept] }))
		const onMessage = vi.fn()
		provider.on(RooCodeEventName.Message, onMessage)
		expect(provider.getCurrentTask()).toBeUndefined()

		const deleted = { ts: 2, type: "say", say: "text", text: "secret" }
		for (const message of [deleted, kept]) {
			handlers.get(RooCodeEventName.Message)?.({ action: "updated", message })
		}

		expect(onMessage).toHaveBeenCalledExactlyOnceWith({ taskId: "child-1", action: "updated", message: kept })
	})

	it("still records a top-level task completed", async () => {
		const taskItem = makeHistoryItem("task-1")
		historyGet.mockImplementation((id: string) => (id === "task-1" ? taskItem : undefined))

		const { task } = makeFakeTask()
		const handler = captureTaskCompletedHandler(provider, task)

		await handler("task-1", {}, {})

		expect(updateTaskHistory).toHaveBeenCalledTimes(1)
		expect(updateTaskHistory.mock.calls[0][0]).toMatchObject({ id: "task-1", status: "completed" })
	})
})
