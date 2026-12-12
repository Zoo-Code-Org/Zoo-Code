import type { ClineApiReqCancelReason } from "@roo-code/types"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import * as vscode from "vscode"

import { ClineProvider } from "../ClineProvider"
import { Task } from "../../task/Task"
import * as path from "node:path"
import { historyItemSchema } from "@roo-code/types"
import { safeWriteJson } from "../../../utils/safeWriteJson"
import { TaskRegistry } from "../../task/TaskRegistry"
import { ContextProxy } from "../../config/ContextProxy"
import type { ProviderSettings, HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

type MockTask = Omit<Partial<Task>, "abortReason"> &
	Pick<Task, "taskId" | "instanceId"> & {
		abortReason?: ClineApiReqCancelReason
		parentTaskId?: string
		rootTask?: { taskId: string }
		parentTask?: { taskId: string }
		cancelCurrentRequest?: ReturnType<typeof vi.fn>
		isStreaming?: boolean
		didFinishAbortingStream?: boolean
		isWaitingForFirstChunk?: boolean
	}

function seedRegistry(provider: ClineProvider, ...tasks: unknown[]) {
	const registry = new TaskRegistry()
	for (const value of tasks) {
		const task = value as MockTask
		task.dispose ??= vi.fn().mockResolvedValue(undefined)
		// These lifecycle test doubles intentionally implement only the Task surface used here.
		registry.push(task as unknown as Task)
	}
	provider["taskRegistry"] = registry
}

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

describe("ClineProvider flicker-free cancel", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockTask1: MockTask
	let mockTask2: MockTask
	let consoleLogSpy: ReturnType<typeof vi.spyOn>
	let consoleErrorSpy: ReturnType<typeof vi.spyOn>

	const mockApiConfig: ProviderSettings = {
		apiProvider: providerIdentifiers.anthropic,
		apiKey: "test-key",
	} as ProviderSettings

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

		// Setup mock extension context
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

		// Setup mock output channel
		mockOutputChannel = {
			appendLine: vi.fn(),
			dispose: vi.fn(),
		} as unknown as vscode.OutputChannel

		// Setup mock context proxy
		const mockContextProxy = {
			getValues: vi.fn().mockReturnValue({}),
			getValue: vi.fn().mockReturnValue(undefined),
			setValue: vi.fn().mockResolvedValue(undefined),
			getProviderSettings: vi.fn().mockReturnValue(mockApiConfig),
			extensionUri: mockContext.extensionUri,
			globalStorageUri: mockContext.globalStorageUri,
		}

		// Create provider instance
		provider = new ClineProvider(
			mockContext,
			mockOutputChannel,
			"sidebar",
			mockContextProxy as unknown as ContextProxy,
			new WebviewFocusTracker(),
		)

		// Mock provider methods
		provider.getState = vi.fn().mockResolvedValue({
			apiConfiguration: mockApiConfig,
			mode: "code",
		})

		provider.postStateToWebview = vi.fn().mockResolvedValue(undefined)
		provider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined)
		// Mock private method used by the rehydration path.
		provider["updateGlobalState"] = vi.fn().mockResolvedValue(undefined)
		provider.activateProviderProfile = vi.fn().mockResolvedValue(undefined)
		provider.performPreparationTasks = vi.fn().mockResolvedValue(undefined)
		provider.getTaskWithId = vi.fn().mockImplementation((id) =>
			Promise.resolve({
				historyItem: {
					id,
					number: 1,
					ts: Date.now(),
					task: "test task",
					tokensIn: 100,
					tokensOut: 200,
					totalCost: 0.001,
					workspace: "/test/workspace",
				},
			}),
		)

		// Setup mock tasks
		mockTask1 = {
			taskId: "task-1",
			instanceId: "instance-1",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			abandoned: false,
			abortReason: undefined as ClineApiReqCancelReason | undefined,
			setAbortReason(reason: ClineApiReqCancelReason) {
				this.abortReason ??= reason
			},
			requestAbandon() {
				this.abandoned = true
			},
			dispose: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
		}

		mockTask2 = {
			taskId: "task-1", // Same ID for rehydration scenario
			instanceId: "instance-2", // Different instance
			emit: vi.fn(),
			dispose: vi.fn().mockResolvedValue(undefined),
			on: vi.fn(),
			off: vi.fn(),
		}

		// Mock Task constructor
		vi.mocked(Task).mockImplementation(function () {
			return mockTask2 as unknown as Task
		})
	})

	afterEach(async () => {
		await provider.dispose()
	})

	it("aborts immediately and reopens the task from history once storage recovers", async () => {
		mockTask2.clineMessages = []
		const cancelCurrentRequest = vi.fn(() => {})
		mockTask1.cancelCurrentRequest = cancelCurrentRequest
		seedRegistry(provider, mockTask1)
		let rejectHistory!: (error: Error) => void
		vi.spyOn(provider, "getTaskWithId").mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					rejectHistory = reject
				}),
		)
		const rehydrate = vi.spyOn(provider, "createTaskWithHistoryItem")

		const cancellation = provider.cancelTask()
		expect(cancelCurrentRequest).toHaveBeenCalledOnce()
		expect(mockTask1.abortTask).toHaveBeenCalledOnce()
		expect(mockTask1.abandoned).toBe(true)
		rejectHistory(new Error("Task storage inaccessible"))

		await expect(cancellation).resolves.toBeUndefined()
		expect(rehydrate).not.toHaveBeenCalled()
		expect(provider.getCurrentTask()).toBe(mockTask1)

		await provider.showTaskWithId(mockTask1.taskId)

		expect(provider.getCurrentTask()).toBe(mockTask2)
		expect(provider["taskRegistry"].length).toBe(1)
	})

	it.each([
		{ name: "cached metadata and writable storage", cacheMiss: false, writeFails: false, legacy: false },
		{ name: "legacy history with no active status", cacheMiss: false, writeFails: false, legacy: true },
		{ name: "cached metadata and a failed write", cacheMiss: false, writeFails: true, legacy: false },
		{ name: "no cached metadata", cacheMiss: true, writeFails: false, legacy: false },
	])("recovers a cancelled delegated child with $name", async ({ cacheMiss, writeFails, legacy }) => {
		const lookup = vi.mocked(provider.getTaskWithId)
		const fallback = lookup.getMockImplementation()!
		const parent = {
			...(await fallback("parent-1")).historyItem,
			status: "delegated" as const,
			awaitingChildId: mockTask1.taskId,
		}
		const child = {
			...(await fallback(mockTask1.taskId)).historyItem,
			status: legacy ? undefined : ("active" as const),
			parentTaskId: parent.id,
			rootTaskId: parent.id,
		}
		const history = new Map<string, HistoryItem>([
			[child.id, child],
			[parent.id, parent],
		])
		const { TaskHistoryStore } = await vi.importActual<typeof import("../../task-persistence/TaskHistoryStore")>(
			"../../task-persistence/TaskHistoryStore",
		)
		const store = new TaskHistoryStore(provider.context.globalStorageUri.fsPath)
		Object.defineProperty(provider, "taskHistoryStore", { value: store })
		await store.upsert(parent)
		await store.upsert(child)
		let cacheAvailable = !cacheMiss
		const cachedGet = store.get.bind(store)
		vi.spyOn(store, "get").mockImplementation((id) => (cacheAvailable ? cachedGet(id) : undefined))
		const unavailable = new Error("Storage is unavailable")
		let rejectWrite = writeFails
		const update = vi.spyOn(store, "atomicUpdateExisting")
		const writeJson = vi.mocked(safeWriteJson)
		const originalWrite = writeJson.getMockImplementation()!
		const write: typeof safeWriteJson = async (file, incoming, options) => {
			if (rejectWrite) throw unavailable
			const id = path.basename(path.dirname(file))
			const value = options?.merge ? options.merge(history.get(id), incoming) : incoming
			history.set(id, historyItemSchema.parse(value))
		}
		writeJson.mockImplementation(write)
		onTestFinished(() => {
			writeJson.mockImplementation(originalWrite)
		})
		lookup.mockRejectedValueOnce(unavailable).mockImplementation(async (id) => ({
			...(await fallback(id)),
			historyItem: history.get(id)!,
		}))
		mockTask1.parentTaskId = parent.id
		mockTask1.cancelCurrentRequest = vi.fn<() => void>()
		mockTask1.isStreaming = false
		mockTask2.clineMessages = []
		seedRegistry(provider, mockTask1)

		await provider.cancelTask()

		expect(mockTask1.abandoned).toBe(true)
		if (cacheMiss) expect(update).not.toHaveBeenCalled()
		else expect(update).toHaveBeenCalledExactlyOnceWith(child.id, expect.any(Function))
		expect(Task).not.toHaveBeenCalled()
		if (writeFails) {
			await expect(provider.showTaskWithId(child.id)).rejects.toBe(unavailable)
			expect(history.get(child.id)?.status).toBe("active")
			expect(Task).not.toHaveBeenCalled()
			rejectWrite = false
		}

		cacheAvailable = true
		if (cacheMiss || writeFails) {
			const callsBeforeRecovery = update.mock.calls.length
			let releaseWrite!: () => void
			const writing = new Promise<void>((resolve) => {
				releaseWrite = resolve
			})
			const historyQueueBeforeRecovery = provider["historyTaskCreationQueue"]
			writeJson.mockImplementationOnce(async (...args) => {
				await writing
				return write(...args)
			})
			const reopening = provider.showTaskWithId(child.id)
			try {
				await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(callsBeforeRecovery + 1))
				expect(provider["historyTaskCreationQueue"]).toBe(historyQueueBeforeRecovery)
				expect(Task).not.toHaveBeenCalled()
				expect(history.get(child.id)?.status).toBe("active")
			} finally {
				releaseWrite()
				await reopening
			}
		} else {
			await provider.showTaskWithId(child.id)
		}

		expect(history.get(parent.id)).toEqual(parent)
		expect(history.get(child.id)).toEqual({ ...child, status: "interrupted" })
		expect(Task).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				historyItem: expect.objectContaining({
					id: child.id,
					parentTaskId: parent.id,
					rootTaskId: parent.id,
					status: "interrupted",
				}),
				initialStatus: "interrupted",
			}),
		)
	})

	it("does not install a second task when history navigation is queued during cancellation", async () => {
		mockTask1.cancelCurrentRequest = vi.fn<() => void>()
		mockTask1.isStreaming = false
		mockTask2.clineMessages = []
		seedRegistry(provider, mockTask1)

		let finishAbort!: () => void
		const abort = new Promise<void>((resolve) => {
			finishAbort = resolve
		})
		mockTask1.abortTask = vi.fn<NonNullable<MockTask["abortTask"]>>().mockReturnValue(abort)
		let finishHistoryRead!: () => void
		const historyRead = new Promise<void>((resolve) => {
			finishHistoryRead = resolve
		})
		const lookup = vi.mocked(provider.getTaskWithId)
		const readHistory = lookup.getMockImplementation()!
		lookup.mockImplementationOnce(readHistory).mockImplementationOnce(async (id) => {
			await historyRead
			return readHistory(id)
		})

		const cancellation = provider.cancelTask()
		const navigation = provider.showTaskWithId(mockTask1.taskId)
		try {
			await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2))
			expect(mockTask1.abandoned).toBe(true)
			expect(Task).not.toHaveBeenCalled()
			finishAbort()
			// Let cancellation enqueue behind navigation while the history read is still pending.
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(Task).not.toHaveBeenCalled()
		} finally {
			finishAbort()
			finishHistoryRead()
			await Promise.all([cancellation, navigation])
		}

		expect(Task).toHaveBeenCalledTimes(1)
		expect(provider.getCurrentTask()).toBe(mockTask2)
	})

	it("should not remove current task from stack when rehydrating same taskId", async () => {
		// Setup: Add a task to the registry first
		seedRegistry(provider, mockTask1)

		// Mock event listeners for cleanup
		provider["taskEventListeners"] = new WeakMap()
		const mockCleanupFunctions = [vi.fn(), vi.fn()]
		provider["taskEventListeners"].set(mockTask1 as unknown as Task, mockCleanupFunctions)

		// Spy on removeClineFromStack to verify it's NOT called
		const removeClineFromStackSpy = vi.spyOn(provider, "removeClineFromStack")

		// Create history item with same taskId as current task
		const historyItem: HistoryItem = {
			id: "task-1", // Same as mockTask1.taskId
			number: 1,
			task: "test task",
			ts: Date.now(),
			tokensIn: 100,
			tokensOut: 200,
			totalCost: 0.001,
			workspace: "/test/workspace",
		}

		// Act: Create task with history item (should rehydrate in-place)
		await provider.createTaskWithHistoryItem(historyItem)

		// Assert: removeClineFromStack should NOT be called
		expect(removeClineFromStackSpy).not.toHaveBeenCalled()

		// Verify the task was replaced in-place
		const registry = provider["taskRegistry"]
		expect(registry.length).toBe(1)
		expect(registry.current).toBe(mockTask2)

		// Verify old event listeners were cleaned up
		expect(mockCleanupFunctions[0]).toHaveBeenCalled()
		expect(mockCleanupFunctions[1]).toHaveBeenCalled()

		// Verify new task received focus event
		expect(mockTask2.emit).toHaveBeenCalledWith("taskFocused")
	})

	it("should remove task from stack when creating different task", async () => {
		// Setup: Add a task to the registry first
		seedRegistry(provider, mockTask1)

		// Spy on removeClineFromStack to verify it IS called
		const removeClineFromStackSpy = vi.spyOn(provider, "removeClineFromStack").mockImplementation(async () => {
			provider["taskRegistry"].pop()
		})

		// Create history item with different taskId
		const historyItem: HistoryItem = {
			id: "task-2", // Different from mockTask1.taskId
			number: 2,
			task: "different task",
			ts: Date.now(),
			tokensIn: 150,
			tokensOut: 250,
			totalCost: 0.002,
			workspace: "/test/workspace",
		}

		// Act: Create task with different history item
		await provider.createTaskWithHistoryItem(historyItem)

		// Assert: removeClineFromStack should be called
		expect(removeClineFromStackSpy).toHaveBeenCalled()
	})

	it("should handle empty stack gracefully during rehydration attempt", async () => {
		// Setup: Empty registry (default)
		seedRegistry(provider)

		// Spy on removeClineFromStack
		const removeClineFromStackSpy = vi.spyOn(provider, "removeClineFromStack").mockImplementation(async () => {
			provider["taskRegistry"].pop()
		})

		// Create history item
		const historyItem: HistoryItem = {
			id: "task-1",
			number: 1,
			task: "test task",
			ts: Date.now(),
			tokensIn: 100,
			tokensOut: 200,
			totalCost: 0.001,
			workspace: "/test/workspace",
		}

		// Act: Should not error and should call removeClineFromStack
		await provider.createTaskWithHistoryItem(historyItem)

		// Assert: removeClineFromStack should be called (no current task to rehydrate)
		expect(removeClineFromStackSpy).toHaveBeenCalled()
	})

	it("should maintain task stack integrity during flicker-free replacement", async () => {
		// Setup: Registry with parent task then current task
		const mockParentTask = {
			taskId: "parent-task",
			instanceId: "parent-instance",
			abort: false,
			abandoned: false,
			emit: vi.fn(),
		}

		seedRegistry(provider, mockParentTask, mockTask1)
		provider["taskEventListeners"] = new WeakMap()
		provider["taskEventListeners"].set(mockTask1 as unknown as Task, [vi.fn()])

		// Act: Rehydrate the current (top) task
		const historyItem: HistoryItem = {
			id: "task-1",
			number: 1,
			task: "test task",
			ts: Date.now(),
			tokensIn: 100,
			tokensOut: 200,
			totalCost: 0.001,
			workspace: "/test/workspace",
		}

		await provider.createTaskWithHistoryItem(historyItem)

		// Assert: Registry should maintain parent task and replace current task
		const registry = provider["taskRegistry"]
		expect(registry.length).toBe(2)
		expect(registry.getAll()[0]).toBe(mockParentTask)
		expect(registry.getAll()[1]).toBe(mockTask2)
	})

	it("should preserve stack order when rehydrating a focused non-top task", async () => {
		// Regression test for issue #1: if setCurrent() has focused a non-top task,
		// rehydrating it must not move it to the top of the stack.
		const mockTopTask = {
			taskId: "top-task",
			instanceId: "top-instance",
			abort: false,
			abandoned: false,
			emit: vi.fn(),
		}

		// Seed: [mockTask1 (focused), mockTopTask (top-of-stack)]
		seedRegistry(provider, mockTask1, mockTopTask)
		provider["taskRegistry"].setCurrent("task-1")
		provider["taskEventListeners"] = new WeakMap()
		provider["taskEventListeners"].set(mockTask1 as unknown as Task, [vi.fn()])

		const historyItem: HistoryItem = {
			id: "task-1",
			number: 1,
			task: "test task",
			ts: Date.now(),
			tokensIn: 100,
			tokensOut: 200,
			totalCost: 0.001,
			workspace: "/test/workspace",
		}

		await provider.createTaskWithHistoryItem(historyItem)

		const registry = provider["taskRegistry"]
		// Stack order must be unchanged: replacement stays at index 0, top-task stays at index 1
		expect(registry.length).toBe(2)
		expect(registry.getAll()[0]).toBe(mockTask2)
		expect(registry.getAll()[1]).toBe(mockTopTask)
		// Focus follows the replacement
		expect(registry.current).toBe(mockTask2)
	})

	it("marks a cancelled delegated child as interrupted and keeps parent delegated (preserving resume path)", async () => {
		const mockRootTask = { taskId: "root-1" }
		const mockParentTask = { taskId: "parent-1" }
		const childHistory: HistoryItem = {
			id: "child-1",
			number: 2,
			task: "child task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			parentTaskId: "parent-1",
			rootTaskId: "root-1",
			status: "active",
		}
		const parentHistory: HistoryItem = {
			id: "parent-1",
			number: 1,
			task: "parent task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			status: "delegated",
			awaitingChildId: "child-1",
			delegatedToId: "child-1",
		}

		Object.assign(mockTask1, {
			taskId: "child-1",
			instanceId: "instance-child",
			rootTask: mockRootTask,
			parentTask: mockParentTask,
			parentTaskId: "parent-1",
			cancelCurrentRequest: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			abandoned: false,
			abortReason: undefined as ClineApiReqCancelReason | undefined,
			setAbortReason(reason: ClineApiReqCancelReason) {
				this.abortReason ??= reason
			},
			requestAbandon() {
				this.abandoned = true
			},
			isStreaming: false,
			didFinishAbortingStream: true,
			isWaitingForFirstChunk: false,
		})
		seedRegistry(provider, mockTask1)
		provider.getTaskWithId = vi.fn().mockImplementation((id) => {
			if (id === "child-1") {
				return Promise.resolve({ historyItem: childHistory })
			}
			if (id === "parent-1") {
				return Promise.resolve({ historyItem: parentHistory })
			}
			throw new Error(`unexpected task lookup: ${id}`)
		}) as unknown as ClineProvider["getTaskWithId"]

		const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
		mockTask2 = { ...mockTask2, taskId: mockTask1.taskId, clineMessages: [] }
		const restartTaskIfCurrentSpy = vi.spyOn(provider, "restartTaskIfCurrent")

		const setAbortReasonSpy = vi.spyOn(mockTask1, "setAbortReason")
		const abortTaskSpy = vi.spyOn(mockTask1, "abortTask")
		const requestAbandonSpy = vi.spyOn(mockTask1, "requestAbandon")

		await provider.cancelTask()

		expect(setAbortReasonSpy).toHaveBeenCalledBefore(abortTaskSpy)
		expect(abortTaskSpy).toHaveBeenCalledBefore(requestAbandonSpy)
		expect(mockTask1.abortReason).toBe("user_cancelled")
		expect(mockTask1.abandoned).toBe(true)

		// Child is marked interrupted, not detached
		expect(updateTaskHistorySpy).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "child-1",
				status: "interrupted",
			}),
		)
		// Parent is NOT transitioned to active — it stays delegated
		expect(updateTaskHistorySpy).not.toHaveBeenCalledWith(expect.objectContaining({ id: "parent-1" }))
		// Rehydrated child keeps its parent link so it can resume and report back
		expect(restartTaskIfCurrentSpy).toHaveBeenCalledWith(
			mockTask1,
			expect.objectContaining({
				id: "child-1",
				parentTaskId: "parent-1",
				rootTaskId: "root-1",
			}),
		)
		const prepared = restartTaskIfCurrentSpy.mock.calls[0]?.[1]
		expect(Task).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				historyItem: prepared,
				initialStatus: prepared?.status,
				parentTask: prepared?.parentTask,
				rootTask: prepared?.rootTask,
			}),
		)
	})

	it.each([
		["a stale cancellation guard", true],
		["an empty cancellation guard", false],
	] as const)(
		"preserves delegated lineage when cancelling an already-interrupted child with %s",
		async (_case, seedGuard) => {
			const childHistory: HistoryItem = {
				id: "child-1",
				number: 2,
				task: "child task",
				ts: Date.now(),
				tokensIn: 10,
				tokensOut: 20,
				totalCost: 0.001,
				workspace: "/test/workspace",
				parentTaskId: "parent-1",
				rootTaskId: "root-1",
				status: "interrupted",
			}
			const parentHistory: HistoryItem = {
				id: "parent-1",
				number: 1,
				task: "parent task",
				ts: Date.now(),
				tokensIn: 10,
				tokensOut: 20,
				totalCost: 0.001,
				workspace: "/test/workspace",
				status: "delegated",
				awaitingChildId: "child-1",
				delegatedToId: "child-1",
			}

			Object.assign(mockTask1, {
				taskId: "child-1",
				instanceId: "instance-child",
				rootTask: { taskId: "root-1" },
				parentTask: { taskId: "parent-1" },
				parentTaskId: "parent-1",
				cancelCurrentRequest: vi.fn(),
				abortTask: vi.fn().mockResolvedValue(undefined),
				abandoned: false,
				abortReason: undefined as ClineApiReqCancelReason | undefined,
				setAbortReason(reason: ClineApiReqCancelReason) {
					this.abortReason ??= reason
				},
				requestAbandon() {
					this.abandoned = true
				},
				isStreaming: false,
				didFinishAbortingStream: true,
				isWaitingForFirstChunk: false,
			})
			seedRegistry(provider, mockTask1)
			provider.getTaskWithId = vi.fn().mockImplementation((id) => {
				if (id === "child-1") return Promise.resolve({ historyItem: childHistory })
				if (id === "parent-1") return Promise.resolve({ historyItem: parentHistory })
				throw new Error(`unexpected task lookup: ${id}`)
			}) as unknown as ClineProvider["getTaskWithId"]

			const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
			mockTask2 = { ...mockTask2, taskId: mockTask1.taskId, clineMessages: [] }
			const restartTaskIfCurrentSpy = vi.spyOn(provider, "restartTaskIfCurrent")
			if (seedGuard) provider["cancelledDelegationChildIds"].add("child-1")
			expect(provider["cancelledDelegationChildIds"].has("child-1")).toBe(seedGuard)

			await provider.cancelTask()

			expect(updateTaskHistorySpy).not.toHaveBeenCalled()
			expect(restartTaskIfCurrentSpy).toHaveBeenCalledWith(
				mockTask1,
				expect.objectContaining({
					id: "child-1",
					status: "interrupted",
					parentTaskId: "parent-1",
					rootTaskId: "root-1",
					parentTask: expect.objectContaining({ taskId: "parent-1" }),
					rootTask: expect.objectContaining({ taskId: "root-1" }),
				}),
			)
			const prepared = restartTaskIfCurrentSpy.mock.calls[0]?.[1]
			expect(Task).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					historyItem: prepared,
					initialStatus: prepared?.status,
					parentTask: prepared?.parentTask,
					rootTask: prepared?.rootTask,
				}),
			)
			expect(provider["cancelledDelegationChildIds"].has("child-1")).toBe(false)
		},
	)

	it("uses the in-lock child status when another transition interrupted it", async () => {
		const activeChild: HistoryItem = {
			id: "child-race",
			number: 2,
			task: "child task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			parentTaskId: "parent-race",
			rootTaskId: "root-race",
			status: "active",
		}
		const interruptedChild: HistoryItem = { ...activeChild, status: "interrupted" }
		const parentHistory: HistoryItem = {
			id: "parent-race",
			number: 1,
			task: "parent task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			status: "delegated",
			awaitingChildId: "child-race",
			delegatedToId: "child-race",
		}

		Object.assign(mockTask1, {
			taskId: "child-race",
			instanceId: "instance-child-race",
			rootTask: { taskId: "root-race" },
			parentTask: { taskId: "parent-race" },
			parentTaskId: "parent-race",
			cancelCurrentRequest: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			abandoned: false,
			abortReason: undefined as ClineApiReqCancelReason | undefined,
			setAbortReason(reason: ClineApiReqCancelReason) {
				this.abortReason ??= reason
			},
			requestAbandon() {
				this.abandoned = true
			},
			isStreaming: false,
			didFinishAbortingStream: true,
			isWaitingForFirstChunk: false,
		})
		seedRegistry(provider, mockTask1)
		let childReads = 0
		provider.getTaskWithId = vi.fn().mockImplementation((id) => {
			if (id === "child-race") {
				childReads += 1
				return Promise.resolve({ historyItem: childReads === 1 ? activeChild : interruptedChild })
			}
			if (id === "parent-race") return Promise.resolve({ historyItem: parentHistory })
			throw new Error(`unexpected task lookup: ${id}`)
		}) as unknown as ClineProvider["getTaskWithId"]

		const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
		mockTask2 = { ...mockTask2, taskId: mockTask1.taskId, clineMessages: [] }
		const restartTaskIfCurrentSpy = vi.spyOn(provider, "restartTaskIfCurrent")

		await provider.cancelTask()

		expect(childReads).toBe(2)
		expect(restartTaskIfCurrentSpy).toHaveBeenCalledWith(
			mockTask1,
			expect.objectContaining({
				id: "child-race",
				status: "interrupted",
				parentTaskId: "parent-race",
				rootTaskId: "root-race",
			}),
		)
		const prepared = restartTaskIfCurrentSpy.mock.calls[0]?.[1]
		expect(Task).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				historyItem: prepared,
				initialStatus: prepared?.status,
				parentTask: prepared?.parentTask,
				rootTask: prepared?.rootTask,
			}),
		)
		expect(updateTaskHistorySpy).not.toHaveBeenCalled()
	})

	it("detaches runtime parent links when delegated parent detach fails", async () => {
		const mockRootTask = { taskId: "root-1" }
		const mockParentTask = { taskId: "parent-1" }
		const childHistory: HistoryItem = {
			id: "child-1",
			number: 2,
			task: "child task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			parentTaskId: "parent-1",
			rootTaskId: "root-1",
		}

		Object.assign(mockTask1, {
			taskId: "child-1",
			instanceId: "instance-child",
			rootTask: mockRootTask,
			parentTask: mockParentTask,
			parentTaskId: "parent-1",
			cancelCurrentRequest: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			abandoned: false,
			abortReason: undefined as ClineApiReqCancelReason | undefined,
			setAbortReason(reason: ClineApiReqCancelReason) {
				this.abortReason ??= reason
			},
			requestAbandon() {
				this.abandoned = true
			},
			isStreaming: false,
			didFinishAbortingStream: true,
			isWaitingForFirstChunk: false,
		})
		seedRegistry(provider, mockTask1)
		provider.getTaskWithId = vi.fn().mockImplementation((id) => {
			if (id === "child-1") {
				return Promise.resolve({ historyItem: childHistory })
			}
			if (id === "parent-1") {
				return Promise.reject(new Error("parent lookup failed"))
			}
			throw new Error(`unexpected task lookup: ${id}`)
		}) as unknown as ClineProvider["getTaskWithId"]

		const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
		mockTask2 = { ...mockTask2, taskId: mockTask1.taskId, clineMessages: [] }
		const restartTaskIfCurrentSpy = vi.spyOn(provider, "restartTaskIfCurrent")

		await provider.cancelTask()

		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			expect.stringContaining("[cancelTask] Failed to mark child interrupted for child-1: parent lookup failed"),
		)
		expect(updateTaskHistorySpy).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "child-1",
				parentTaskId: undefined,
				rootTaskId: undefined,
			}),
		)
		expect(restartTaskIfCurrentSpy).toHaveBeenCalledWith(
			mockTask1,
			expect.objectContaining({
				id: "child-1",
				parentTaskId: undefined,
				rootTaskId: undefined,
				parentTask: undefined,
				rootTask: undefined,
			}),
		)
		const prepared = restartTaskIfCurrentSpy.mock.calls[0]?.[1]
		expect(Task).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				historyItem: prepared,
				initialStatus: prepared?.status,
				parentTask: prepared?.parentTask,
				rootTask: prepared?.rootTask,
			}),
		)
		expect(provider["cancelledDelegationChildIds"].has("child-1")).toBe(true)
	})

	it("does not rehydrate a cancelled child when standalone persistence also fails", async () => {
		const childHistory: HistoryItem = {
			id: "child-1",
			number: 2,
			task: "child task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			parentTaskId: "parent-1",
			rootTaskId: "root-1",
		}

		Object.assign(mockTask1, {
			taskId: "child-1",
			instanceId: "instance-child",
			parentTaskId: "parent-1",
			cancelCurrentRequest: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			abandoned: false,
			abortReason: undefined as ClineApiReqCancelReason | undefined,
			setAbortReason(reason: ClineApiReqCancelReason) {
				this.abortReason ??= reason
			},
			requestAbandon() {
				this.abandoned = true
			},
			isStreaming: false,
			didFinishAbortingStream: true,
			isWaitingForFirstChunk: false,
		})
		seedRegistry(provider, mockTask1)
		provider.getTaskWithId = vi.fn().mockImplementation((id) => {
			if (id === "child-1") {
				return Promise.resolve({ historyItem: childHistory })
			}
			if (id === "parent-1") {
				return Promise.reject(new Error("parent lookup failed"))
			}
			throw new Error(`unexpected task lookup: ${id}`)
		}) as unknown as ClineProvider["getTaskWithId"]

		vi.spyOn(provider, "updateTaskHistory").mockRejectedValue(new Error("standalone persist failed"))
		mockTask2 = { ...mockTask2, taskId: mockTask1.taskId, clineMessages: [] }
		const restartTaskIfCurrentSpy = vi.spyOn(provider, "restartTaskIfCurrent")

		await expect(provider.cancelTask()).rejects.toThrow("standalone persist failed")
		expect(restartTaskIfCurrentSpy).not.toHaveBeenCalled()
		expect(Task).not.toHaveBeenCalled()
		expect(provider["cancelledDelegationChildIds"].has("child-1")).toBe(true)
	})

	it("marks a cancelled delegated child as 'interrupted' and keeps parent delegated", async () => {
		const childHistory: HistoryItem = {
			id: "child-1",
			number: 2,
			task: "child task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			parentTaskId: "parent-1",
			rootTaskId: "root-1",
			status: "active",
		}
		const parentHistory: HistoryItem = {
			id: "parent-1",
			number: 1,
			task: "parent task",
			ts: Date.now(),
			tokensIn: 10,
			tokensOut: 20,
			totalCost: 0.001,
			workspace: "/test/workspace",
			status: "delegated",
			awaitingChildId: "child-1",
			delegatedToId: "child-1",
		}

		Object.assign(mockTask1, {
			taskId: "child-1",
			instanceId: "instance-child",
			rootTask: { taskId: "root-1" },
			parentTask: { taskId: "parent-1" },
			parentTaskId: "parent-1",
			cancelCurrentRequest: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
			abandoned: false,
			abortReason: undefined as ClineApiReqCancelReason | undefined,
			setAbortReason(reason: ClineApiReqCancelReason) {
				this.abortReason ??= reason
			},
			requestAbandon() {
				this.abandoned = true
			},
			isStreaming: false,
			didFinishAbortingStream: true,
			isWaitingForFirstChunk: false,
		})
		seedRegistry(provider, mockTask1)
		provider.getTaskWithId = vi.fn().mockImplementation((id) => {
			if (id === "child-1") return Promise.resolve({ historyItem: childHistory })
			if (id === "parent-1") return Promise.resolve({ historyItem: parentHistory })
			throw new Error(`unexpected task lookup: ${id}`)
		}) as unknown as ClineProvider["getTaskWithId"]

		const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])
		mockTask2 = { ...mockTask2, taskId: mockTask1.taskId, clineMessages: [] }
		const restartTaskIfCurrentSpy = vi.spyOn(provider, "restartTaskIfCurrent")

		await provider.cancelTask()

		// Child should be marked interrupted, not have its parent link severed
		expect(updateTaskHistorySpy).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "child-1",
				status: "interrupted",
			}),
		)

		// Parent should remain delegated with awaitingChildId intact
		expect(updateTaskHistorySpy).not.toHaveBeenCalledWith(expect.objectContaining({ id: "parent-1" }))

		// Rehydrated child retains parent link
		expect(restartTaskIfCurrentSpy).toHaveBeenCalledWith(
			mockTask1,
			expect.objectContaining({
				id: "child-1",
				parentTaskId: "parent-1",
				rootTaskId: "root-1",
			}),
		)
		const prepared = restartTaskIfCurrentSpy.mock.calls[0]?.[1]
		expect(Task).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				historyItem: prepared,
				initialStatus: prepared?.status,
				parentTask: prepared?.parentTask,
				rootTask: prepared?.rootTask,
			}),
		)
	})

	it("removeClineFromStack never mutates delegation metadata (pure lifecycle after refactor)", async () => {
		// After the refactor, removeClineFromStack() is pure lifecycle: pop, abort, clean up.
		// Delegation state is owned by reopenParentFromDelegation() and markDelegatedChildInterrupted().
		const childTask = {
			taskId: "child-1",
			instanceId: "inst-child",
			parentTaskId: "parent-1",
			emit: vi.fn(),
			abortTask: vi.fn().mockResolvedValue(undefined),
		}
		seedRegistry(provider, childTask)
		provider["taskEventListeners"] = new Map()

		provider.getTaskWithId = vi.fn() as unknown as ClineProvider["getTaskWithId"]
		const updateTaskHistorySpy = vi.spyOn(provider, "updateTaskHistory").mockResolvedValue([])

		await provider["removeClineFromStack"]()

		expect(provider["taskRegistry"].length).toBe(0)
		expect(childTask.abortTask).toHaveBeenCalledWith(true)
		// No history writes — lifecycle only
		expect(updateTaskHistorySpy).not.toHaveBeenCalled()
		expect(provider.getTaskWithId).not.toHaveBeenCalled()
	})

	afterAll(() => {
		vi.restoreAllMocks()
	})
})
