import { Writable } from "node:stream"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
// pnpm --filter roo-cline test core/webview/__tests__/ClineProvider.taskHistory.spec.ts

import * as vscode from "vscode"
import { makeCompositeDisposable } from "../../../test-utils/vscode"
import type { HistoryItem } from "@roo-code/types"
import { providerIdentifiers, RooCodeEventName } from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { ContextProxy } from "../../config/ContextProxy"
import { Task } from "../../task/Task"
import { ProfileValidator } from "../../../shared/ProfileValidator"
import { ClineProvider } from "../ClineProvider"
import { safeWriteJson } from "../../../utils/safeWriteJson"
import { ShadowCheckpointService } from "../../../services/checkpoints/ShadowCheckpointService"

// Mock setup
vi.mock("p-wait-for", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("fs/promises", () => {
	// The same object backs the named exports and `default`, so default
	// importers (`import fs from "fs/promises"`) hit the same mocked fns.
	const mock = {
		mkdir: vi.fn().mockResolvedValue(undefined),
		writeFile: vi.fn().mockResolvedValue(undefined),
		readFile: vi.fn().mockResolvedValue(""),
		readdir: vi.fn().mockResolvedValue([]),
		stat: vi.fn(),
		rename: vi.fn(),
		open: vi.fn(),
		unlink: vi.fn().mockResolvedValue(undefined),
		rmdir: vi.fn().mockResolvedValue(undefined),
		access: vi.fn().mockResolvedValue(undefined),
		rm: vi.fn().mockResolvedValue(undefined),
	}
	return { ...mock, default: mock }
})

// The sweep harness runs the real safeWriteJson against the in-memory
// fs (CR 2873 thread 4814936085). Its temp-file staging writes through
// the sync createWriteStream, so only that one function is mocked here.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>()
	const createWriteStream = vi.fn()
	return {
		...actual,
		default: { ...actual, createWriteStream },
		createWriteStream,
	}
})

// The advisory lock protocol crosses process boundaries with real lock
// directories; the in-memory fs has none. The real safeWriteJson keeps
// its read-merge-write sequence and commits with this no-op lock.
vi.mock("../../../utils/fileLock", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/fileLock")>()
	// withFileLock calls the module-internal acquireFileLock, which the
	// export-level mock cannot intercept; mock it directly so recovery
	// helpers run without proper-lockfile touching the real filesystem.
	return {
		...actual,
		acquireFileLock: vi.fn(async () => async () => {}),
		withFileLock: vi.fn(async <T>(filePath: string, operation: (absoluteFilePath: string) => Promise<T>) =>
			operation(filePath),
		),
	}
})

vi.mock("axios", () => ({
	default: {
		get: vi.fn().mockResolvedValue({ data: { data: [] } }),
		post: vi.fn(),
	},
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

vi.mock("../../prompts/sections/custom-instructions")

vi.mock("../../../utils/storage", () => ({
	getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
	getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
	getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
	getStorageBasePath: vi.fn().mockImplementation((defaultPath: string) => {
		return defaultPath
	}),
}))

vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: vi.fn().mockResolvedValue(undefined),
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

vi.mock("../../../utils/tts", () => ({
	setTtsEnabled: vi.fn(),
	setTtsSpeed: vi.fn(),
}))

vi.mock("../../../api", () => ({
	buildApiHandler: vi.fn().mockReturnValue({
		getModel: vi.fn().mockReturnValue({
			id: "claude-3-sonnet",
		}),
	}),
}))

vi.mock("../../prompts/system", () => ({
	SYSTEM_PROMPT: vi.fn().mockImplementation(async () => "mocked system prompt"),
	codeMode: "code",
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
	Task: vi.fn().mockImplementation(function (options: any) {
		return {
			api: undefined,
			abortTask: vi.fn(),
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
	extractTextFromFile: vi.fn().mockResolvedValue("file content"),
}))

vi.mock("../../../api/providers/fetchers/modelCache", () => ({
	getModels: vi.fn().mockResolvedValue({}),
	flushModels: vi.fn(),
	getModelsFromCache: vi.fn().mockReturnValue(undefined),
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

vi.mock("../diff/strategies/multi-search-replace", () => ({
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
				getAllowList: vi.fn().mockResolvedValue("*"),
				getUserInfo: vi.fn().mockReturnValue(null),
				canShareTask: vi.fn().mockResolvedValue(false),
				canSharePublicly: vi.fn().mockResolvedValue(false),
				getOrganizationSettings: vi.fn().mockReturnValue(null),
				getOrganizationMemberships: vi.fn().mockResolvedValue([]),
				getUserSettings: vi.fn().mockReturnValue(null),
				isTaskSyncEnabled: vi.fn().mockReturnValue(false),
				off: vi.fn(),
			}
		},
	},
	getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}))

afterAll(() => {
	vi.restoreAllMocks()
})

describe("ClineProvider Task History Synchronization", () => {
	let provider: ClineProvider
	let mockContext: vscode.ExtensionContext
	let mockOutputChannel: vscode.OutputChannel
	let mockWebviewView: vscode.WebviewView
	let mockPostMessage: ReturnType<typeof vi.fn>
	let taskHistoryState: HistoryItem[]

	beforeEach(async () => {
		vi.clearAllMocks()

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		// Initialize task history state
		taskHistoryState = []

		const globalState: Record<string, any> = {
			mode: "code",
			currentApiConfigName: "current-config",
			taskHistory: taskHistoryState,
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
					globalState[key] = value
					if (key === "taskHistory") {
						taskHistoryState = value
					}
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
		// (fire-and-forget from the constructor; microtasks need to flush)
		await new Promise((resolve) => setTimeout(resolve, 10))

		// Mock the custom modes manager
		;(provider as any).customModesManager = {
			updateCustomMode: vi.fn().mockResolvedValue(undefined),
			getCustomModes: vi.fn().mockResolvedValue([]),
			dispose: vi.fn(),
		}

		// Mock getMcpHub
		provider.getMcpHub = vi.fn().mockReturnValue({
			listTools: vi.fn().mockResolvedValue([]),
			callTool: vi.fn().mockResolvedValue({ content: [] }),
			listResources: vi.fn().mockResolvedValue([]),
			readResource: vi.fn().mockResolvedValue({ contents: [] }),
			getAllServers: vi.fn().mockReturnValue([]),
		})
	})

	// Helper to create valid HistoryItem with required fields
	const createHistoryItem = (overrides: Partial<HistoryItem> & { id: string; task: string }): HistoryItem => ({
		number: 1,
		ts: Date.now(),
		tokensIn: 100,
		tokensOut: 50,
		totalCost: 0.01,
		...overrides,
	})

	// Helper to find calls by message type
	const findCallsByType = (calls: any[][], type: string) => {
		return calls.filter((call) => call[0]?.type === type)
	}

	it("uses per-task files without registering a globalState write-through callback", () => {
		expect(provider.taskHistoryStore["onWrite"]).toBeUndefined()
	})

	it("does not write task history to globalState after a history mutation", async () => {
		vi.mocked(mockContext.globalState.update).mockClear()

		await provider.updateTaskHistory(createHistoryItem({ id: "file-backed-task", task: "File-backed task" }), {
			broadcast: false,
		})

		expect(mockContext.globalState.update).not.toHaveBeenCalledWith("taskHistory", expect.anything())
	})

	it("does not write task history to globalState during disposal", async () => {
		await provider.updateTaskHistory(
			createHistoryItem({ id: "disposed-file-backed-task", task: "Disposed file-backed task" }),
			{ broadcast: false },
		)
		vi.mocked(mockContext.globalState.update).mockClear()

		await provider.dispose()

		expect(mockContext.globalState.update).not.toHaveBeenCalledWith("taskHistory", expect.anything())
	})

	describe("updateTaskHistory", () => {
		it("broadcasts task history update by default", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			const historyItem = createHistoryItem({
				id: "task-1",
				task: "Test task",
			})

			await provider.updateTaskHistory(historyItem)

			// Should have called postMessage with taskHistoryItemUpdated
			const taskHistoryItemUpdatedCalls = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated")

			expect(taskHistoryItemUpdatedCalls.length).toBeGreaterThanOrEqual(1)

			const lastCall = taskHistoryItemUpdatedCalls[taskHistoryItemUpdatedCalls.length - 1]
			expect(lastCall[0].type).toBe("taskHistoryItemUpdated")
			expect(lastCall[0].taskHistoryItem).toBeDefined()
			expect(lastCall[0].taskHistoryItem.id).toBe("task-1")
		})

		it("does not broadcast when broadcast option is false", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			// Clear previous calls
			mockPostMessage.mockClear()

			const historyItem = createHistoryItem({
				id: "task-2",
				task: "Test task 2",
			})

			await provider.updateTaskHistory(historyItem, { broadcast: false })

			// Should NOT have called postMessage with taskHistoryItemUpdated
			const taskHistoryItemUpdatedCalls = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated")

			expect(taskHistoryItemUpdatedCalls.length).toBe(0)
		})

		it("does not broadcast when view is not launched", async () => {
			// Do not resolve webview and keep isViewLaunched false
			provider.isViewLaunched = false

			const historyItem = createHistoryItem({
				id: "task-3",
				task: "Test task 3",
			})

			await provider.updateTaskHistory(historyItem)

			// Should NOT have called postMessage with taskHistoryItemUpdated
			const taskHistoryItemUpdatedCalls = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated")

			expect(taskHistoryItemUpdatedCalls.length).toBe(0)
		})

		it("preserves delegated metadata on partial update unless explicitly overwritten (UTH-02)", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			const initial = createHistoryItem({
				id: "task-delegated-metadata",
				task: "Delegated task",
				status: "delegated",
				delegatedToId: "child-1",
				awaitingChildId: "child-1",
				childIds: ["child-1"],
			})

			await provider.updateTaskHistory(initial, { broadcast: false })

			// Partial update intentionally omits delegated metadata fields.
			const partialUpdate: HistoryItem = {
				...createHistoryItem({ id: "task-delegated-metadata", task: "Delegated task (updated)" }),
				status: "active",
			}

			const updatedHistory = await provider.updateTaskHistory(partialUpdate, { broadcast: false })
			const updatedItem = updatedHistory.find((item) => item.id === "task-delegated-metadata")

			expect(updatedItem).toBeDefined()
			expect(updatedItem?.status).toBe("active")
			expect(updatedItem?.delegatedToId).toBe("child-1")
			expect(updatedItem?.awaitingChildId).toBe("child-1")
			expect(updatedItem?.childIds).toEqual(["child-1"])
		})

		it("invalidates recentTasksCache on updateTaskHistory (UTH-04)", async () => {
			const workspace = provider.cwd
			const tsBase = Date.now()

			await provider.updateTaskHistory(
				createHistoryItem({
					id: "cache-seed",
					task: "Cache seed",
					workspace,
					ts: tsBase,
				}),
				{ broadcast: false },
			)

			const initialRecent = provider.getRecentTasks()
			expect(initialRecent).toContain("cache-seed")

			// Prime cache and verify internal cache is set.
			expect((provider as unknown as { recentTasksCache?: string[] }).recentTasksCache).toEqual(initialRecent)

			await provider.updateTaskHistory(
				createHistoryItem({
					id: "cache-new",
					task: "Cache new",
					workspace,
					ts: tsBase + 1,
				}),
				{ broadcast: false },
			)

			// Direct assertion for invalidation side-effect.
			expect((provider as unknown as { recentTasksCache?: string[] }).recentTasksCache).toBeUndefined()

			const recomputedRecent = provider.getRecentTasks()
			expect(recomputedRecent).toContain("cache-new")
		})

		it("updates existing task in history", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			const historyItem = createHistoryItem({
				id: "task-update",
				task: "Original task",
			})

			await provider.updateTaskHistory(historyItem)

			// Update the same task
			const updatedItem: HistoryItem = {
				...historyItem,
				task: "Updated task",
				tokensIn: 200,
			}

			await provider.updateTaskHistory(updatedItem)

			// Verify the update was persisted in the store
			const storeHistory = provider.taskHistoryStore.getAll()
			expect(storeHistory).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "task-update", task: "Updated task" })]),
			)

			// Should not have duplicates
			const matchingItems = storeHistory.filter((item: HistoryItem) => item.id === "task-update")
			expect(matchingItems.length).toBe(1)
		})

		it("returns the updated task history array", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			const historyItem = createHistoryItem({
				id: "task-return",
				task: "Return test task",
			})

			const result = await provider.updateTaskHistory(historyItem)

			expect(Array.isArray(result)).toBe(true)
			expect(result.some((item) => item.id === "task-return")).toBe(true)
		})
	})

	describe("autoTitle", () => {
		const getStored = (id: string) => provider.taskHistoryStore.get(id)

		beforeEach(() => {
			// fs is mocked in this suite, so serve the persisted record from the store cache.
			vi.mocked(safeWriteJson).mockImplementation(async (_path, data, options) => {
				// Apply the merge callback against the cached record, as the real writer does against disk.
				const existing = provider.taskHistoryStore.get((data as HistoryItem).id) ?? null
				options?.merge?.(existing, data)
			})
			Reflect.set(provider.taskHistoryStore, "readTaskFileForAutoTitle", async (id: string) => {
				const cached = provider.taskHistoryStore.get(id)
				return cached ? { kind: "found", item: structuredClone(cached) } : { kind: "missing" }
			})
		})

		afterEach(() => {
			vi.mocked(safeWriteJson).mockResolvedValue(undefined)
		})

		it("does not let a stale snapshot overwrite or clear a stored autoTitle", async () => {
			await provider.updateTaskHistory(createHistoryItem({ id: "task-auto", task: "Long prompt" }), {
				broadcast: false,
			})
			await provider.setAutoTitle("task-auto", "Generated title")

			await provider.updateTaskHistory(
				{ ...createHistoryItem({ id: "task-auto", task: "Long prompt" }), autoTitle: "Stale", tokensIn: 5 },
				{ broadcast: false },
			)
			await provider.updateTaskHistory(createHistoryItem({ id: "task-auto", task: "Long prompt" }), {
				broadcast: false,
			})

			expect(getStored("task-auto")).toMatchObject({ autoTitle: "Generated title" })
		})

		it("does not let updateTaskHistory write an autoTitle", async () => {
			await provider.updateTaskHistory(
				{ ...createHistoryItem({ id: "task-new", task: "New task" }), autoTitle: "Sneaky" },
				{
					broadcast: false,
				},
			)

			expect(getStored("task-new")?.autoTitle).toBeUndefined()
		})

		it("setAutoTitle broadcasts the updated item", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true
			await provider.updateTaskHistory(createHistoryItem({ id: "task-bc", task: "Long prompt" }))
			mockPostMessage.mockClear()

			await provider.setAutoTitle("task-bc", "Generated")

			const updates = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated")
			expect(updates.at(-1)?.[0].taskHistoryItem).toMatchObject({ id: "task-bc", autoTitle: "Generated" })
		})

		it("setAutoTitle keeps the first title and ignores unknown tasks", async () => {
			await provider.updateTaskHistory(createHistoryItem({ id: "task-once", task: "Long prompt" }), {
				broadcast: false,
			})
			await provider.setAutoTitle("task-once", "First")
			await provider.setAutoTitle("task-once", "Second")
			await provider.setAutoTitle("missing-task", "Nope")

			expect(getStored("task-once")?.autoTitle).toBe("First")
			expect(getStored("missing-task")).toBeUndefined()
		})
	})

	describe("renameTaskWithId", () => {
		const getStored = (id: string) => provider.taskHistoryStore.get(id)

		it("stores a trimmed title and broadcasts the updated item", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true
			await provider.updateTaskHistory(createHistoryItem({ id: "task-rename", task: "Original prompt" }))
			mockPostMessage.mockClear()

			await provider.renameTaskWithId("task-rename", "  Renamed  ")

			expect(getStored("task-rename")).toMatchObject({ title: "Renamed", task: "Original prompt" })
			const updates = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated")
			expect(updates.at(-1)?.[0].taskHistoryItem).toMatchObject({ id: "task-rename", title: "Renamed" })
		})

		it.each([
			["an empty string", ""],
			["whitespace", "   "],
			["undefined", undefined],
		])("clears the title when given %s", async (_label, title) => {
			// Set the starting title through the rename path: updateTaskHistory drops `title`.
			await provider.updateTaskHistory(createHistoryItem({ id: "task-clear", task: "Original prompt" }), {
				broadcast: false,
			})
			await provider.renameTaskWithId("task-clear", "Old title")
			expect(getStored("task-clear")?.title).toBe("Old title")

			await provider.renameTaskWithId("task-clear", title)

			expect(getStored("task-clear")?.title).toBeUndefined()
			expect(getStored("task-clear")?.task).toBe("Original prompt")
		})

		it("keeps the title when the task later saves metadata without one", async () => {
			const item = createHistoryItem({ id: "task-keep", task: "Original prompt", status: "active" })
			await provider.updateTaskHistory(item, { broadcast: false })
			await provider.renameTaskWithId("task-keep", "Renamed")

			// Mirrors Task.saveClineMessages(), whose taskMetadata() result never carries a title.
			await provider.updateTaskHistory({ ...item, tokensIn: 500 }, { broadcast: false })

			expect(getStored("task-keep")).toMatchObject({ title: "Renamed", tokensIn: 500 })
		})

		it("keeps a concurrent task save that is queued before the rename", async () => {
			const item = createHistoryItem({ id: "task-race", task: "Original prompt", status: "active" })
			await provider.updateTaskHistory(item, { broadcast: false })

			// Start the save without awaiting it, so the rename runs while the save is queued.
			const save = provider.updateTaskHistory({ ...item, tokensIn: 500 }, { broadcast: false })
			const rename = provider.renameTaskWithId("task-race", "Renamed")
			await Promise.all([save, rename])

			expect(getStored("task-race")).toMatchObject({ title: "Renamed", tokensIn: 500 })
		})

		it("does not write a title through a full-item update", async () => {
			await provider.updateTaskHistory(
				createHistoryItem({ id: "task-title-owner", task: "Original prompt", title: "Stale title" }),
				{ broadcast: false },
			)

			expect(getStored("task-title-owner")).toMatchObject({ id: "task-title-owner", task: "Original prompt" })
			expect(getStored("task-title-owner")?.title).toBeUndefined()
		})

		it("does not revert a rename when a full-item update from an older snapshot lands", async () => {
			const item = createHistoryItem({ id: "task-stale-write", task: "Original prompt", status: "active" })
			await provider.updateTaskHistory(item, { broadcast: false })

			// A prior rename leaves a title on the record; a caller reading the item now
			// (e.g. onTaskCompleted, mode or profile switch) captures it in a pre-lock snapshot.
			await provider.renameTaskWithId("task-stale-write", "Old title")
			const staleSnapshot = { ...item, title: "Old title" }

			// A queued rename completes after the snapshot was taken.
			await provider.renameTaskWithId("task-stale-write", "Renamed")

			await provider.updateTaskHistory({ ...staleSnapshot, status: "completed" }, { broadcast: false })

			expect(getStored("task-stale-write")).toMatchObject({ title: "Renamed", status: "completed" })
		})

		it("does nothing for an unknown task", async () => {
			const logSpy = vi.spyOn(provider, "log")

			await provider.renameTaskWithId("missing-task", "Renamed")

			expect(getStored("missing-task")).toBeUndefined()
			expect(logSpy).toHaveBeenCalledWith("[renameTaskWithId] task missing-task not found in history")
		})
	})

	describe("broadcastTaskHistoryUpdate", () => {
		it("sends taskHistoryUpdated message with sorted history", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			const now = Date.now()
			const items: HistoryItem[] = [
				createHistoryItem({ id: "old", ts: now - 10000, task: "Old task" }),
				createHistoryItem({ id: "new", ts: now, task: "New task", number: 2 }),
			]

			// Clear previous calls
			mockPostMessage.mockClear()

			await provider.broadcastTaskHistoryUpdate(items)

			expect(mockPostMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "taskHistoryUpdated",
					taskHistory: expect.any(Array),
				}),
			)

			// Verify the history is sorted (newest first)
			const calls = mockPostMessage.mock.calls as any[][]
			const call = calls.find((c) => c[0]?.type === "taskHistoryUpdated")
			const sentHistory = call?.[0]?.taskHistory as HistoryItem[]
			expect(sentHistory[0].id).toBe("new") // Newest should be first
			expect(sentHistory[1].id).toBe("old") // Oldest should be second
		})

		it("filters out invalid history items", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			const now = Date.now()
			const items: HistoryItem[] = [
				createHistoryItem({ id: "valid", ts: now, task: "Valid task" }),
				createHistoryItem({ id: "no-ts", ts: 0, task: "No timestamp", number: 2 }), // Invalid: ts is 0/falsy
				createHistoryItem({ id: "no-task", ts: now, task: "", number: 3 }), // Invalid: empty task
			]

			// Clear previous calls
			mockPostMessage.mockClear()

			await provider.broadcastTaskHistoryUpdate(items)

			const calls = mockPostMessage.mock.calls as any[][]
			const call = calls.find((c) => c[0]?.type === "taskHistoryUpdated")
			const sentHistory = call?.[0]?.taskHistory as HistoryItem[]

			// Only valid item should be included
			expect(sentHistory.length).toBe(1)
			expect(sentHistory[0].id).toBe("valid")
		})

		it("reads from store when no history is provided", async () => {
			await provider.resolveWebviewView(mockWebviewView)
			provider.isViewLaunched = true

			// Populate the store with an item
			const now = Date.now()
			await provider.updateTaskHistory(createHistoryItem({ id: "from-store", ts: now, task: "Store task" }), {
				broadcast: false,
			})

			// Clear previous calls
			mockPostMessage.mockClear()

			await provider.broadcastTaskHistoryUpdate()

			const calls = mockPostMessage.mock.calls as any[][]
			const call = calls.find((c) => c[0]?.type === "taskHistoryUpdated")
			const sentHistory = call?.[0]?.taskHistory as HistoryItem[]

			expect(sentHistory.length).toBeGreaterThanOrEqual(1)
			expect(sentHistory.some((item) => item.id === "from-store")).toBe(true)
		})
	})

	describe("task history includes all workspaces", () => {
		it("uses the default profile name when no task is active and no profile is saved", async () => {
			await provider["updateGlobalState"]("currentApiConfigName", undefined)

			const state = await provider.getStateToPostToWebview()

			expect(state.currentTaskId).toBeUndefined()
			expect(state.currentApiConfigName).toBe("default")
		})

		it("projects the active task's local mode and provider profile", async () => {
			const activeTask = {
				taskId: "task-local-context",
				taskMode: "ask",
				taskApiConfigName: undefined,
				apiConfiguration: {
					apiProvider: providerIdentifiers.openrouter,
					openRouterModelId: "task-local-model",
				},
				clineMessages: [],
				todoList: [],
				messageQueueService: { messages: [] },
			}
			// The module-level Task mock intentionally implements only the fields this provider-state test reads.
			provider["taskRegistry"].push(activeTask as unknown as Task)
			await provider.updateTaskHistory(
				createHistoryItem({
					id: activeTask.taskId,
					task: "Task-local context",
					mode: "ask",
					apiConfigName: undefined,
				}),
				{ broadcast: false },
			)

			const state = await provider.getStateToPostToWebview()

			expect(state.mode).toBe("ask")
			expect(state.currentApiConfigName).toBeUndefined()
			expect(state.apiConfiguration).toEqual(activeTask.apiConfiguration)
			expect(state.currentTaskId).toBe(activeTask.taskId)
		})

		it("passes the profile's tool repetition limits to the Task when resuming from history", async () => {
			const state = await provider.getState()
			vi.spyOn(provider, "getState").mockResolvedValue({
				...state,
				apiConfiguration: { ...state.apiConfiguration, consecutiveMistakeLimit: 6, toolRepetitionSoftLimit: 4 },
			})

			await provider.createTaskWithHistoryItem(createHistoryItem({ id: "resumed-task", task: "Resumed task" }), {
				startTask: false,
			})

			expect(vi.mocked(Task)).toHaveBeenCalledWith(
				expect.objectContaining({
					historyItem: expect.objectContaining({ id: "resumed-task" }),
					consecutiveMistakeLimit: 6,
					toolRepetitionSoftLimit: 4,
				}),
			)
		})

		it("validates and applies the delegated child's effective profile", async () => {
			const effectiveConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "allowed-child-model",
				consecutiveMistakeLimit: 7,
				toolRepetitionSoftLimit: 4,
			}
			const isProfileAllowed = vi.spyOn(ProfileValidator, "isProfileAllowed").mockReturnValue(true)
			const parentTask = { taskId: "parent", workspacePath: "/test/workspace" } as Task

			await provider.createTask("child", undefined, parentTask, {
				startTask: false,
				handoffExecutionContext: {
					mode: "ask",
					apiConfigName: "allowed-child",
					apiConfiguration: effectiveConfiguration,
				},
			})

			expect(isProfileAllowed).toHaveBeenCalledWith(effectiveConfiguration, expect.anything())
			expect(vi.mocked(Task)).toHaveBeenCalledWith(
				expect.objectContaining({ consecutiveMistakeLimit: 7, toolRepetitionSoftLimit: 4 }),
			)
		})

		it("rejects a delegated child when its effective profile is not allowed", async () => {
			const effectiveConfiguration = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "blocked-child-model",
			}
			vi.spyOn(ProfileValidator, "isProfileAllowed").mockReturnValue(false)
			const parentTask = { taskId: "parent", workspacePath: "/test/workspace" } as Task

			await expect(
				provider.createTask("child", undefined, parentTask, {
					startTask: false,
					handoffExecutionContext: {
						mode: "ask",
						apiConfigName: "blocked-child",
						apiConfiguration: effectiveConfiguration,
					},
				}),
			).rejects.toThrow("errors.violated_organization_allowlist")
			expect(vi.mocked(Task)).not.toHaveBeenCalled()
		})

		it("getStateToPostToWebview returns tasks from all workspaces", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			const now = Date.now()

			// Populate the store with multi-workspace items
			await provider.updateTaskHistory(
				createHistoryItem({
					id: "ws1-task",
					ts: now,
					task: "Workspace 1 task",
					workspace: "/path/to/workspace1",
				}),
				{ broadcast: false },
			)
			await provider.updateTaskHistory(
				createHistoryItem({
					id: "ws2-task",
					ts: now - 1000,
					task: "Workspace 2 task",
					workspace: "/path/to/workspace2",
					number: 2,
				}),
				{ broadcast: false },
			)
			await provider.updateTaskHistory(
				createHistoryItem({
					id: "ws3-task",
					ts: now - 2000,
					task: "Workspace 3 task",
					workspace: "/different/workspace",
					number: 3,
				}),
				{ broadcast: false },
			)

			const state = await provider.getStateToPostToWebview()

			// All tasks from all workspaces should be included
			expect(state.taskHistory.length).toBe(3)
			expect(state.taskHistory.some((item: HistoryItem) => item.workspace === "/path/to/workspace1")).toBe(true)
			expect(state.taskHistory.some((item: HistoryItem) => item.workspace === "/path/to/workspace2")).toBe(true)
			expect(state.taskHistory.some((item: HistoryItem) => item.workspace === "/different/workspace")).toBe(true)
		})
	})

	describe("taskHistory write lock (mutex)", () => {
		it("serializes concurrent updateTaskHistory calls so no entries are lost", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Fire 5 concurrent updateTaskHistory calls
			const items = Array.from({ length: 5 }, (_, i) =>
				createHistoryItem({ id: `concurrent-${i}`, task: `Task ${i}` }),
			)

			await Promise.all(items.map((item) => provider.updateTaskHistory(item, { broadcast: false })))

			// All 5 entries must survive (read from store, not debounced globalState)
			const history = provider.taskHistoryStore.getAll()
			const ids = history.map((h: HistoryItem) => h.id)
			for (const item of items) {
				expect(ids).toContain(item.id)
			}
			expect(history.length).toBe(5)
		})

		it("serializes concurrent update and deleteTaskFromState so they don't corrupt each other", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Seed with two items
			const keep = createHistoryItem({ id: "keep-me", task: "Keep" })
			const remove = createHistoryItem({ id: "remove-me", task: "Remove" })
			await provider.updateTaskHistory(keep, { broadcast: false })
			await provider.updateTaskHistory(remove, { broadcast: false })

			// Concurrently: add a new item AND delete "remove-me"
			const newItem = createHistoryItem({ id: "new-item", task: "New" })
			await Promise.all([
				provider.updateTaskHistory(newItem, { broadcast: false }),
				provider.deleteTaskFromState("remove-me"),
			])

			const history = provider.taskHistoryStore.getAll()
			const ids = history.map((h: HistoryItem) => h.id)
			expect(ids).toContain("keep-me")
			expect(ids).toContain("new-item")
			expect(ids).not.toContain("remove-me")
		})

		it("does not block subsequent writes when a previous store write errors", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			// Temporarily make the store's safeWriteJson throw
			const { safeWriteJson } = await import("../../../utils/safeWriteJson")
			const mockSafeWriteJson = vi.mocked(safeWriteJson)
			let callCount = 0
			mockSafeWriteJson.mockImplementation(async () => {
				callCount++
				if (callCount === 1) {
					throw new Error("simulated write failure")
				}
			})

			// First call should fail (store write failure)
			const item1 = createHistoryItem({ id: "fail-item", task: "Fail" })
			await expect(provider.updateTaskHistory(item1, { broadcast: false })).rejects.toThrow(
				"simulated write failure",
			)

			// Restore mock
			mockSafeWriteJson.mockResolvedValue(undefined)

			// Second call should still succeed (store lock not stuck)
			const item2 = createHistoryItem({ id: "ok-item", task: "OK" })
			const result = await provider.updateTaskHistory(item2, { broadcast: false })
			expect(result.some((h) => h.id === "ok-item")).toBe(true)
		})

		it("serializes concurrent updates to the same item preserving the last write", async () => {
			await provider.resolveWebviewView(mockWebviewView)

			const base = createHistoryItem({ id: "race-item", task: "Original" })
			await provider.updateTaskHistory(base, { broadcast: false })

			// Fire two concurrent updates to the same item
			await Promise.all([
				provider.updateTaskHistory(createHistoryItem({ id: "race-item", task: "Original", tokensIn: 111 }), {
					broadcast: false,
				}),
				provider.updateTaskHistory(createHistoryItem({ id: "race-item", task: "Original", tokensIn: 222 }), {
					broadcast: false,
				}),
			])

			const history = provider.taskHistoryStore.getAll()
			const item = history.find((h: HistoryItem) => h.id === "race-item")
			expect(item).toBeDefined()
			// The second write (tokensIn: 222) should be the last one since writes are serialized
			expect(item!.tokensIn).toBe(222)
		})
	})

	describe("taskCreationCallback — onTaskCompleted listener", () => {
		function makeFakeTask(taskId: string) {
			const listeners: Record<string, ((...args: unknown[]) => unknown)[]> = {}
			return {
				taskId,
				on: (event: string, fn: (...args: unknown[]) => unknown) => {
					listeners[event] = listeners[event] ?? []
					listeners[event].push(fn)
				},
				// Returns a promise that resolves when all async listeners have settled.
				emit: async (event: string, ...args: unknown[]) => {
					await Promise.all((listeners[event] ?? []).map((fn) => Promise.resolve(fn(...args))))
				},
			}
		}

		it("writes completed status when task is not already completed", async () => {
			const existing = createHistoryItem({ id: "task-cb-1", task: "T" })
			await provider.updateTaskHistory(existing, { broadcast: false })

			const fakeTask = makeFakeTask("task-cb-1")
			;(provider as any).taskCreationCallback(fakeTask)

			await fakeTask.emit(RooCodeEventName.TaskCompleted, "task-cb-1", {}, {})

			const stored = provider.taskHistoryStore.get("task-cb-1")
			expect(stored?.status).toBe("completed")
		})

		it("skips the write when task is already completed", async () => {
			const existing = createHistoryItem({ id: "task-cb-2", task: "T", status: "completed" })
			await provider.updateTaskHistory(existing, { broadcast: false })

			const updateSpy = vi.spyOn(provider, "updateTaskHistory")

			const fakeTask = makeFakeTask("task-cb-2")
			;(provider as any).taskCreationCallback(fakeTask)

			await fakeTask.emit(RooCodeEventName.TaskCompleted, "task-cb-2", {}, {})

			// updateTaskHistory is called initially to store the item, but should NOT be
			// called again by onTaskCompleted since it's already completed.
			const onTaskCompletedCalls = updateSpy.mock.calls.filter((c) => {
				const item = c[0] as HistoryItem
				return item?.id === "task-cb-2" && item?.status === "completed"
			})
			// It was written with completed status already; the callback must not re-write.
			expect(onTaskCompletedCalls.length).toBe(0)
		})

		it("logs and does not throw when updateTaskHistory rejects", async () => {
			const existing = createHistoryItem({ id: "task-cb-3", task: "T" })
			await provider.updateTaskHistory(existing, { broadcast: false })

			vi.spyOn(provider, "updateTaskHistory").mockRejectedValueOnce(new Error("disk full"))
			const logSpy = vi.spyOn(provider as any, "log")

			const fakeTask = makeFakeTask("task-cb-3")
			;(provider as any).taskCreationCallback(fakeTask)

			await fakeTask.emit(RooCodeEventName.TaskCompleted, "task-cb-3", {}, {})

			expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[onTaskCompleted] Failed to write"))
		})

		it("onTaskAborted does not call createTaskWithHistoryItem", async () => {
			// Store the item so getTaskWithId succeeds: without it, the old branch's catch
			// swallows the error and the test passes even if the branch comes back.
			const existing = createHistoryItem({ id: "task-abort-1", task: "T" })
			await provider.updateTaskHistory(existing, { broadcast: false })

			const createSpy = vi.spyOn(provider, "createTaskWithHistoryItem")
			const abortedListener = vi.fn()
			provider.on(RooCodeEventName.TaskAborted, abortedListener)

			const fakeTask = { ...makeFakeTask("task-abort-1"), abortReason: "streaming_failed" }
			// Double cast: taskCreationCallback reads only on/taskId/abortReason from the fake.
			provider["taskCreationCallback"](fakeTask as unknown as Task)
			await fakeTask.emit(RooCodeEventName.TaskAborted)

			expect(abortedListener).toHaveBeenCalledExactlyOnceWith("task-abort-1")
			expect(createSpy).not.toHaveBeenCalled()
		})

		it("emits delegated completion through the provider after the child is disposed", () => {
			const listener = vi.fn()
			provider.on(RooCodeEventName.TaskCompleted, listener)

			provider.emitDelegatedTaskCompleted("child-task", {} as never, {})

			expect(listener).toHaveBeenCalledTimes(1)
			expect(listener).toHaveBeenCalledWith("child-task", {}, {})
		})
	})

	describe("taskCreationCallback — task title wiring", () => {
		function makeTitleTask(taskId: string, abortReason?: string) {
			const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
			return {
				taskId,
				abortReason,
				apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
				on: (event: string, fn: (...args: unknown[]) => unknown) => {
					listeners.set(event, [...(listeners.get(event) ?? []), fn])
				},
				off: (event: string, fn: (...args: unknown[]) => unknown) => {
					listeners.set(
						event,
						(listeners.get(event) ?? []).filter((listener) => listener !== fn),
					)
				},
				emit: async (event: string, ...args: unknown[]) => {
					await Promise.all((listeners.get(event) ?? []).map((fn) => Promise.resolve(fn(...args))))
				},
			}
		}

		function register(fakeTask: ReturnType<typeof makeTitleTask>) {
			// Double cast: taskCreationCallback reads only on/off/taskId/abortReason/apiConfiguration from the fake.
			const task = fakeTask as unknown as Task
			provider["taskCreationCallback"](task)
			return task
		}

		it("registers a new task as a title candidate", () => {
			const onTaskCreated = vi.spyOn(provider["taskTitleService"], "onTaskCreated")
			const fakeTask = makeTitleTask("title-created")

			register(fakeTask)

			expect(onTaskCreated).toHaveBeenCalledExactlyOnceWith(fakeTask)
		})

		it.each([
			{ totalTokensIn: 0, scheduled: false },
			{ totalTokensIn: 12, scheduled: true },
		])(
			"schedules a title only after real input usage ($totalTokensIn tokens in)",
			async ({ totalTokensIn, scheduled }) => {
				const schedule = vi.spyOn(provider["taskTitleService"], "schedule").mockImplementation(() => {})
				const fakeTask = makeTitleTask("title-usage")
				register(fakeTask)

				await fakeTask.emit(RooCodeEventName.TaskTokenUsageUpdated, "title-usage", { totalTokensIn }, {})

				if (scheduled) {
					expect(schedule).toHaveBeenCalledExactlyOnceWith("title-usage")
				} else {
					expect(schedule).not.toHaveBeenCalled()
				}
			},
		)

		it.each([
			{ abortReason: "user_cancelled", cancelled: true },
			{ abortReason: "streaming_failed", cancelled: false },
			{ abortReason: undefined, cancelled: false },
		])(
			"cancels the title request on abort only for a user cancel ($abortReason)",
			async ({ abortReason, cancelled }) => {
				const cancel = vi.spyOn(provider["taskTitleService"], "cancel")
				const forget = vi.spyOn(provider["taskTitleService"], "forget")
				const fakeTask = makeTitleTask("title-abort", abortReason)
				register(fakeTask)

				await fakeTask.emit(RooCodeEventName.TaskAborted)

				if (cancelled) {
					expect(cancel).toHaveBeenCalledExactlyOnceWith("title-abort", "user")
				} else {
					expect(cancel).not.toHaveBeenCalled()
				}
				expect(forget).not.toHaveBeenCalled()
			},
		)

		it("forgets an unscheduled candidate when the task's listeners are removed", () => {
			const forget = vi.spyOn(provider["taskTitleService"], "forget")
			const task = register(makeTitleTask("title-evicted"))

			for (const cleanup of provider["taskEventListeners"].get(task) ?? []) cleanup()

			expect(forget).toHaveBeenCalledExactlyOnceWith("title-evicted")
			expect(provider["taskTitleService"]["candidates"].has("title-evicted")).toBe(false)
		})

		it.each([
			{
				name: "deleteTaskWithId",
				remove: () => provider.deleteTaskWithId("title-parent"),
				storeMethod: "deleteMany" as const,
				cancelledIds: ["title-parent", "title-child"],
			},
			{
				name: "deleteTaskFromState",
				remove: () => provider.deleteTaskFromState("title-parent"),
				storeMethod: "delete" as const,
				cancelledIds: ["title-parent"],
			},
		])(
			"cancels title requests as deleted before $name removes the history",
			async ({ remove, storeMethod, cancelledIds }) => {
				await provider.updateTaskHistory(
					createHistoryItem({ id: "title-parent", task: "Parent", childIds: ["title-child"] }),
					{ broadcast: false },
				)
				await provider.updateTaskHistory(
					createHistoryItem({ id: "title-child", task: "Child", parentTaskId: "title-parent" }),
					{ broadcast: false },
				)
				vi.spyOn(ShadowCheckpointService, "deleteTask").mockResolvedValue(undefined)
				const cancel = vi.spyOn(provider["taskTitleService"], "cancel")
				const removeHistory = vi.spyOn(provider.taskHistoryStore, storeMethod)

				await remove()

				expect(cancel.mock.calls).toEqual(cancelledIds.map((id) => [id, "deleted"]))
				expect(removeHistory).toHaveBeenCalledOnce()
				for (const order of cancel.mock.invocationCallOrder) {
					expect(order).toBeLessThan(removeHistory.mock.invocationCallOrder[0]!)
				}
			},
		)
	})
})

describe("ClineProvider legacy taskHistory blob sweep (#1771)", () => {
	const STORAGE_ROOT = "/test/storage/path"
	const TASKS_DIR = `${STORAGE_ROOT}/tasks`
	const BACKUP_PATH = `${STORAGE_ROOT}/legacy-task-history.backup.json`

	const makeItem = (id: string, task: string): HistoryItem => ({
		number: 1,
		ts: 1700000000000 + id.length,
		tokensIn: 10,
		tokensOut: 5,
		totalCost: 0.01,
		id,
		task,
	})

	describe("sweep after a verified migration", () => {
		let provider: ClineProvider
		let context: vscode.ExtensionContext
		let outputChannel: vscode.OutputChannel
		let state: Record<string, unknown>
		const memFiles = new Map<string, string>()
		const memDirs = new Set<string>()

		const errno = (code: string, p: string): NodeJS.ErrnoException => {
			const err: NodeJS.ErrnoException = new Error(`${code}: ${p}`)
			err.code = code
			return err
		}

		// Normalize separators and the drive anchor: production path.join
		// emits backslashes on Windows, and the real safeWriteJson resolves
		// fixture paths against the working drive (path.resolve in
		// utils/safeWriteJson.ts), so a "/test/..." fixture arrives with a
		// "D:" prefix on windows CI. The in-memory keys stay forward-slash,
		// drive-less.
		const toKey = (p: unknown): string =>
			String(p)
				.replace(/\\/g, "/")
				.replace(/^[A-Za-z]:/, "")

		const wireFsMocks = async () => {
			renameGate = undefined
			readGate = undefined
			fsMockRef = await import("fs/promises")
			const fsMock = fsMockRef
			vi.mocked(fsMock.mkdir).mockReset().mockResolvedValue(undefined)
			vi.mocked(fsMock.access)
				.mockReset()
				.mockImplementation(async (p) => {
					const key = toKey(p)
					if (memDirs.has(key) || Array.from(memFiles.keys()).some((k) => k.startsWith(`${key}/`))) {
						return undefined
					}
					throw errno("ENOENT", key)
				})
			vi.mocked(fsMock.readFile)
				.mockReset()
				.mockImplementation(async (p) => {
					const key = toKey(p)
					if (readGate && key === BACKUP_PATH) {
						// The authority test parks the backup read here.
						await readGate.promise
					}
					const content = memFiles.get(key)
					if (content === undefined) {
						throw errno("ENOENT", key)
					}
					return content
				})
			vi.mocked(fsMock.readdir)
				.mockReset()
				.mockImplementation(async (p) => {
					const key = toKey(p)
					const names = new Set<string>()
					for (const k of memFiles.keys()) {
						if (k.startsWith(`${key}/`)) {
							const rest = k.slice(key.length + 1)
							if (!rest.includes("/")) names.add(rest)
						}
					}
					for (const d of memDirs) {
						if (d.startsWith(`${key}/`)) {
							const rest = d.slice(key.length + 1)
							if (!rest.includes("/")) names.add(rest)
						}
					}
					return Array.from(names) as never
				})
			vi.mocked(fsMock.stat)
				.mockReset()
				.mockImplementation(async (p) => {
					const key = toKey(p)
					const content = memFiles.get(key)
					if (content === undefined) {
						throw errno("ENOENT", key)
					}
					return { mtimeMs: content.length } as never
				})
			// The sweep's temp-file staging and commit run through the
			// sync stream and the fs/promises rename, so wire them onto
			// the same in-memory map (CR 2873 thread 4814936085: the real
			// writer runs; only the filesystem is mocked).
			const fsSyncRef = await import("fs")
			vi.mocked(fsSyncRef.createWriteStream)
				.mockReset()
				.mockImplementation(((targetPath: unknown) => {
					let staged = ""
					return new Writable({
						write(chunk: unknown, _enc: unknown, cb: (error?: Error | null) => void) {
							staged += String(chunk)
							cb()
						},
						final(cb: (error?: Error | null) => void) {
							memFiles.set(toKey(targetPath), staged)
							cb()
						},
					}) as never
				}) as never)
			vi.mocked(fsMock.rename)
				.mockReset()
				.mockImplementation(async (fromPath, toPath) => {
					const from = toKey(fromPath)
					const to = toKey(toPath)
					const content = memFiles.get(from)
					if (content === undefined) {
						throw errno("ENOENT", from)
					}
					if (renameGate && to === BACKUP_PATH) {
						// The deferred-write test parks the commit rename.
						await renameGate.promise
					}
					memFiles.set(to, content)
					memFiles.delete(from)
					return undefined as never
				})
			vi.mocked(fsMock.open)
				.mockReset()
				.mockImplementation(async () =>
					Promise.resolve({
						sync: vi.fn().mockResolvedValue(undefined),
						close: vi.fn().mockResolvedValue(undefined),
					} as never),
				)
			storageUtilsRef = await import("../../../utils/storage")
			vi.mocked(storageUtilsRef.getStorageBasePath)
				.mockReset()
				.mockImplementation(async (defaultPath: string) => defaultPath)
			lockRef = await import("../../../utils/fileLock")
			vi.mocked(lockRef.acquireFileLock)
				.mockReset()
				.mockImplementation(async () => async () => {})
			vi.mocked(lockRef.withFileLock)
				.mockReset()
				.mockImplementation(async <T>(filePath: string, operation: (absoluteFilePath: string) => Promise<T>) =>
					operation(filePath),
				)
			const swj = (swjRef = await import("../../../utils/safeWriteJson"))
			const realWriter =
				await vi.importActual<typeof import("../../../utils/safeWriteJson")>("../../../utils/safeWriteJson")
			vi.mocked(swj.safeWriteJson).mockReset().mockImplementation(realWriter.safeWriteJson)
		}

		let fsMockRef: typeof import("fs/promises")
		let swjRef: typeof import("../../../utils/safeWriteJson")
		let lockRef: typeof import("../../../utils/fileLock")
		let storageUtilsRef: typeof import("../../../utils/storage")
		let renameGate: { promise: Promise<void>; release: () => void } | undefined
		let readGate: { promise: Promise<void>; release: () => void } | undefined

		const buildProvider = async (options: {
			globalState: Record<string, unknown>
			dirs?: string[]
			files?: Record<string, string>
			beforeFlush?: () => void
		}): Promise<ClineProvider> => {
			vi.clearAllMocks()
			// This suite must also pass when it runs without its sibling
			// suite, whose beforeEach creates the telemetry singleton.
			if (!TelemetryService.hasInstance()) {
				TelemetryService.createInstance([])
			}
			memFiles.clear()
			memDirs.clear()
			for (const d of options.dirs ?? []) {
				memDirs.add(d)
			}
			for (const [k, v] of Object.entries(options.files ?? {})) {
				memFiles.set(k, v)
			}
			state = { taskHistoryMigratedToFiles: false, ...options.globalState }

			const secrets: Record<string, string | undefined> = {}
			context = {
				extensionPath: "/test/path",
				extensionUri: { fsPath: "/test/path" } as vscode.Uri,
				globalState: {
					get: vi.fn().mockImplementation((key: string) => state[key]),
					update: vi.fn().mockImplementation((key: string, value: unknown) => {
						state[key] = value
						return Promise.resolve()
					}),
					keys: vi.fn().mockImplementation(() => Object.keys(state)),
				},
				secrets: {
					get: vi.fn().mockImplementation((key: string) => secrets[key]),
					store: vi
						.fn()
						.mockImplementation((key: string, value: string | undefined) => (secrets[key] = value)),
					delete: vi.fn().mockImplementation((key: string) => void delete secrets[key]),
				},
				workspaceState: {
					get: vi.fn().mockReturnValue(undefined),
					update: vi.fn().mockResolvedValue(undefined),
					keys: vi.fn().mockReturnValue([]),
				},
				subscriptions: [],
				extension: { packageJSON: { version: "1.0.0" } },
				globalStorageUri: { fsPath: STORAGE_ROOT },
			} as unknown as vscode.ExtensionContext

			outputChannel = {
				appendLine: vi.fn(),
				clear: vi.fn(),
				dispose: vi.fn(),
			} as unknown as vscode.OutputChannel

			await wireFsMocks()

			provider = new ClineProvider(
				context,
				outputChannel,
				"sidebar",
				new ContextProxy(context),
				new WebviewFocusTracker(),
			)
			// Synchronous hook: it must land before the constructor's async
			// init chain resumes in the flush below.
			options.beforeFlush?.()
			// Long enough for reconcile's ENOENT retry path to settle.
			await new Promise((resolve) => setTimeout(resolve, 250))

			;(provider as unknown as Record<string, unknown>)["customModesManager"] = {
				updateCustomMode: vi.fn().mockResolvedValue(undefined),
				getCustomModes: vi.fn().mockResolvedValue([]),
				dispose: vi.fn(),
			}
			provider.getMcpHub = vi.fn().mockReturnValue({
				listTools: vi.fn().mockResolvedValue([]),
				callTool: vi.fn().mockResolvedValue({ content: [] }),
				listResources: vi.fn().mockResolvedValue({ contents: [] }),
				readResource: vi.fn().mockResolvedValue({ contents: [] }),
				getAllServers: vi.fn().mockReturnValue([]),
			})
			return provider
		}

		it("clears the legacy blob and writes a backup after a verified migration", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA, itemB] },
				dirs: [`${TASKS_DIR}/task-a`, `${TASKS_DIR}/task-b`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	"),
					[`${TASKS_DIR}/task-b/history_item.json`]: JSON.stringify(itemB, null, "	"),
				},
			})

			// The migration log proves the marker flow ran before the sweep.
			const initLog = vi
				.mocked(outputChannel.appendLine)
				.mock.calls.map((call) => String(call[0]))
				.join(" | ")
			expect(initLog).toContain("[initializeTaskHistoryStore] Migration complete")
			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			// The blob must be gone from globalState, and the backup must hold
			// the full array before the delete.
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toBeUndefined()
			const backup = JSON.parse(memFiles.get(BACKUP_PATH) ?? "[]") as HistoryItem[]
			expect(backup).toStrictEqual([itemA, itemB])
		})

		it("keeps the blob when an entry with a task directory is not held by the store", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			await buildProvider({
				globalState: { taskHistory: [itemA, itemB], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`, `${TASKS_DIR}/task-b`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	") },
			})

			// task-b has a task directory but no store entry: deleting the blob
			// would destroy unverified history, so the sweep must keep it.
			expect(provider["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toStrictEqual([itemA, itemB])
			expect(memFiles.has(BACKUP_PATH)).toBe(false)
		})

		it("keeps the blob when the backup write fails", async () => {
			const itemA = makeItem("task-a", "A")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	") },
				beforeFlush: () => {
					// Only the sweep's backup write fails; init-time repair writes go through.
					vi.mocked(swjRef.safeWriteJson).mockImplementation(async (p, data) => {
						if (toKey(p) === BACKUP_PATH) {
							throw new Error("disk full")
						}
						memFiles.set(toKey(p), JSON.stringify(data, null, "	"))
						return undefined as never
					})
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toStrictEqual([itemA])
		})

		it("clears the blob on a later startup after a failed sweep", async () => {
			const itemA = makeItem("task-a", "A")
			const seeds = {
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	") },
			}
			const first = await buildProvider({
				...seeds,
				beforeFlush: () => {
					// Only the sweep's backup write fails; init-time repair writes go through.
					vi.mocked(swjRef.safeWriteJson).mockImplementation(async (p, data) => {
						if (toKey(p) === BACKUP_PATH) {
							throw new Error("disk full")
						}
						memFiles.set(toKey(p), JSON.stringify(data, null, "	"))
						return undefined as never
					})
				},
			})
			const firstContext = context
			const firstState = state
			expect(first["taskHistoryStoreInitialized"]).toBe(true)
			expect(firstContext.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)

			const second = await buildProvider({ ...seeds, files: { ...seeds.files } })
			expect(second["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			expect(firstState.taskHistory).toStrictEqual([itemA])
		})

		it("sweeps the blob when only orphan entries lack task directories", async () => {
			const itemA = makeItem("task-a", "A")
			const itemOrphan = makeItem("task-orphan", "Orphan")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA, itemOrphan], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	") },
			})

			// The orphan has no task directory, so the store can never hold it.
			// The backup preserves it and the sweep proceeds.
			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			const backup = JSON.parse(memFiles.get(BACKUP_PATH) ?? "[]") as HistoryItem[]
			expect(backup).toStrictEqual([itemA, itemOrphan])
		})

		it("does nothing when a peer window already cleared the blob", async () => {
			await buildProvider({ globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true } })

			expect(provider["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(memFiles.has(BACKUP_PATH)).toBe(false)
		})

		it("failed-initialization fallback reads the sweep backup when the blob is gone", async () => {
			const itemA = makeItem("task-a", "A")
			const p = await buildProvider({
				globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true },
				files: { [BACKUP_PATH]: JSON.stringify([itemA], null, "	") },
				beforeFlush: () => {
					// Every mkdir call fails, so TaskHistoryStore.initialize() throws.
					vi.mocked(fsMockRef.mkdir).mockReset().mockRejectedValue(new Error("store init failed"))
				},
			})

			// The store never initialized, so the provider still serves the legacy
			// fallback; the blob was swept by a peer, and the backup takes over.
			expect(p["taskHistoryStoreInitialized"]).toBe(false)
			const item = await p["getTaskHistoryItem"]("task-a")
			expect(item?.id).toBe("task-a")
		})

		it("keeps the blob when it changes during the sweep", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			const itemC = makeItem("task-c", "C")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA, itemB], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`, `${TASKS_DIR}/task-b`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t"),
					[`${TASKS_DIR}/task-b/history_item.json`]: JSON.stringify(itemB, null, "\t"),
				},
				beforeFlush: () => {
					// A downgraded build appends task-c while the sweep
					// awaits the directory check for task-a, which runs
					// after the sweep's read of the blob.
					let appended = false
					vi.mocked(fsMockRef.access).mockImplementation(async (p) => {
						const key = toKey(p)
						if (key === `${TASKS_DIR}/task-a` && !appended) {
							appended = true
							state.taskHistory = [...(state.taskHistory as HistoryItem[]), itemC]
						}
						if (memDirs.has(key) || Array.from(memFiles.keys()).some((k) => k.startsWith(`${key}/`))) {
							return undefined as never
						}
						throw errno("ENOENT", key)
					})
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			// The appended entry is not in the backup, so the sweep must
			// keep the blob and let the next startup retry. Capture the
			// first window's state before the second build replaces it.
			const firstContext = context
			const firstState = state
			const backup = JSON.parse(memFiles.get(BACKUP_PATH) ?? "[]") as HistoryItem[]
			expect(firstContext.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(firstState.taskHistory).toStrictEqual([itemA, itemB, itemC])
			expect(backup).toStrictEqual([itemA, itemB])

			// The next startup reads all three entries and completes the
			// sweep.
			const second = await buildProvider({
				globalState: { taskHistory: [itemA, itemB, itemC], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`, `${TASKS_DIR}/task-b`, `${TASKS_DIR}/task-c`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t"),
					[`${TASKS_DIR}/task-b/history_item.json`]: JSON.stringify(itemB, null, "\t"),
					[`${TASKS_DIR}/task-c/history_item.json`]: JSON.stringify(itemC, null, "\t"),
				},
			})
			expect(second["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toBeUndefined()
		})

		it("merges the sweep backup with entries an earlier sweep backed up", async () => {
			const itemA = makeItem("task-a", "A")
			const itemOld = makeItem("task-old", "Old")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t"),
					// An earlier sweep backed up an orphan that has no task
					// directory; the orphan exists only in the backup.
					[BACKUP_PATH]: JSON.stringify([itemOld], null, "\t"),
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toBeUndefined()
			const backup = JSON.parse(memFiles.get(BACKUP_PATH) ?? "[]") as HistoryItem[]
			expect(backup).toStrictEqual([itemA, itemOld])
		})

		it("keeps the blob when the backup file is not an array", async () => {
			const itemA = makeItem("task-a", "A")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	"),
					// Valid JSON that is not an array: the sweep must not
					// treat it as empty and overwrite recoverable content.
					[BACKUP_PATH]: JSON.stringify({ junk: true }, null, "	"),
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toStrictEqual([itemA])
			// The malformed file is preserved for recovery.
			expect(memFiles.get(BACKUP_PATH)).toContain("junk")
		})

		it("keeps entries an earlier sweep backed up when a second sweep runs", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			// First window sweeps [itemA] and writes the backup.
			await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	"),
				},
			})
			const firstBackup = memFiles.get(BACKUP_PATH)
			expect(firstBackup).toBeDefined()

			// A second window sweeps [itemB] against the same storage; its
			// merge must keep the first window's entry.
			const second = await buildProvider({
				globalState: { taskHistory: [itemB], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-b`],
				files: {
					[`${TASKS_DIR}/task-b/history_item.json`]: JSON.stringify(itemB, null, "	"),
					[BACKUP_PATH]: firstBackup!,
				},
			})

			expect(second["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			const backup = JSON.parse(memFiles.get(BACKUP_PATH) ?? "[]") as HistoryItem[]
			expect(backup).toStrictEqual([itemB, itemA])
		})
		it("keeps ID-less backup entries stable across deferred sweeps", async () => {
			const itemA = makeItem("task-a", "A")
			const orphan = { number: 1, ts: 1, task: "no-id" } as unknown as HistoryItem
			const providerWithOrphan = await buildProvider({
				globalState: { taskHistory: [orphan, itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t"),
					// A previous sweep wrote this backup; the blob was retained
					// because that sweep's clear did not run.
					[BACKUP_PATH]: JSON.stringify([orphan], null, "\t"),
				},
			})

			expect(providerWithOrphan["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			const backup = JSON.parse(memFiles.get(BACKUP_PATH) ?? "[]") as HistoryItem[]
			// The ID-less entry must not be appended a second time (CR 2873
			// thread 4814737822).
			expect(backup).toStrictEqual([orphan, itemA])
		})

		it("keeps the blob when the backup read-back does not match", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA, itemB], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`, `${TASKS_DIR}/task-b`],
				files: {
					[`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t"),
					[`${TASKS_DIR}/task-b/history_item.json`]: JSON.stringify(itemB, null, "\t"),
				},
				beforeFlush: () => {
					// The backup write succeeds but the stored content
					// loses an entry, so the read-back cannot match.
					vi.mocked(swjRef.safeWriteJson).mockImplementation(async (p, data) => {
						const content = toKey(p) === BACKUP_PATH ? [(data as HistoryItem[])[0]] : data
						memFiles.set(toKey(p), JSON.stringify(content, null, "\t"))
						return undefined as never
					})
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toStrictEqual([itemA, itemB])
		})

		it("keeps the blob when the backup read-back cannot be read", async () => {
			const itemA = makeItem("task-a", "A")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	") },
				beforeFlush: () => {
					// The pre-check read and the writer's locked merge read
					// succeed, so the backup write lands; only the post-write
					// read-back fails.
					let backupReads = 0
					vi.mocked(fsMockRef.readFile).mockImplementation(async (p) => {
						if (toKey(p) === BACKUP_PATH) {
							backupReads += 1
							if (backupReads >= 3) {
								throw errno("EIO", toKey(p))
							}
						}
						const key = toKey(p)
						const content = memFiles.get(key)
						if (content === undefined) {
							throw errno("ENOENT", key)
						}
						return content
					})
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			// The backup was written, so this is the read-back keep branch,
			// not an early defer.
			expect(memFiles.has(BACKUP_PATH)).toBe(true)
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toStrictEqual([itemA])
		})

		it("leaves the blob untouched while the backup write is pending", async () => {
			const itemA = makeItem("task-a", "A")
			let releaseWrite: (() => void) | undefined
			const p = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "	") },
				beforeFlush: () => {
					// Park the backup commit at its rename: the real writer has
					// read, merged, and staged the temp file by then, and the
					// assertions below run before the write lands.
					let release: (() => void) | undefined
					renameGate = {
						promise: new Promise<void>((resolve) => {
							release = resolve
						}),
						release: () => release?.(),
					}
					releaseWrite = () => renameGate?.release()
				},
			})

			// The sweep is parked on the pending backup write: the blob
			// must still be in globalState, untouched.
			expect(releaseWrite).toBeInstanceOf(Function)
			expect(state.taskHistory).toStrictEqual([itemA])
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)

			releaseWrite!()
			await new Promise((resolve) => setTimeout(resolve, 50))
			expect(context.globalState.update).toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toBeUndefined()
			expect(p["taskHistoryStoreInitialized"]).toBe(true)
		})

		it("keeps the blob when a task directory access fails", async () => {
			const itemA = makeItem("task-a", "A")
			const p = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t") },
				beforeFlush: () => {
					vi.mocked(fsMockRef.access).mockImplementation(async (p) => {
						const key = toKey(p)
						if (key === `${TASKS_DIR}/task-a`) {
							throw errno("EIO", key)
						}
						if (memDirs.has(key) || Array.from(memFiles.keys()).some((k) => k.startsWith(`${key}/`))) {
							return undefined as never
						}
						throw errno("ENOENT", key)
					})
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(true)
			// An access failure is not evidence of absence: the sweep
			// defers and keeps the blob.
			expect(context.globalState.update).not.toHaveBeenCalledWith("taskHistory", undefined)
			expect(state.taskHistory).toStrictEqual([itemA])
			expect(memFiles.has(BACKUP_PATH)).toBe(false)
			const initLog = vi
				.mocked(outputChannel.appendLine)
				.mock.calls.map((call) => String(call[0]))
				.join(" | ")
			expect(initLog).toContain("Legacy blob sweep deferred")
		})

		it("retries a transient backup read error in the fallback", async () => {
			const itemA = makeItem("task-a", "A")
			const p = await buildProvider({
				globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true },
				files: { [BACKUP_PATH]: JSON.stringify([itemA], null, "\t") },
				beforeFlush: () => {
					// Store init fails, so the provider keeps the legacy
					// fallback path.
					vi.mocked(fsMockRef.mkdir).mockReset().mockRejectedValue(new Error("store init failed"))
					// The first backup read hits a transient I/O error.
					let backupReads = 0
					vi.mocked(fsMockRef.readFile).mockImplementation(async (p) => {
						if (toKey(p) === BACKUP_PATH) {
							backupReads += 1
							if (backupReads === 1) {
								throw errno("EIO", toKey(p))
							}
						}
						const key = toKey(p)
						const content = memFiles.get(key)
						if (content === undefined) {
							throw errno("ENOENT", key)
						}
						return content
					})
				},
			})

			expect(p["taskHistoryStoreInitialized"]).toBe(false)
			const first = await p["getTaskHistoryItem"]("task-a")
			expect(first).toBeUndefined()
			// A transient read error must not be cached as absence: the
			// next lookup reads the backup again.
			const second = await p["getTaskHistoryItem"]("task-a")
			expect(second?.id).toBe("task-a")
		})

		it("re-reads the backup after a cached miss when a peer extends it", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			let backupReads = 0
			const pStale = await buildProvider({
				globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true },
				files: { [BACKUP_PATH]: JSON.stringify([itemA], null, "\t") },
				beforeFlush: () => {
					// Store init fails, so the provider keeps the legacy
					// fallback path; count the backup reads from here on.
					vi.mocked(fsMockRef.mkdir).mockReset().mockRejectedValue(new Error("store init failed"))
					vi.mocked(fsMockRef.readFile).mockImplementation(async (pathArg) => {
						if (toKey(pathArg) === BACKUP_PATH) {
							backupReads += 1
						}
						const key = toKey(pathArg)
						const content = memFiles.get(key)
						if (content === undefined) {
							throw errno("ENOENT", key)
						}
						return content
					})
				},
			})

			expect(pStale["taskHistoryStoreInitialized"]).toBe(false)
			const cached = await pStale["getTaskHistoryItem"]("task-a")
			expect(cached?.id).toBe("task-a")
			const readsAfterCache = backupReads

			// A peer window merges B into the shared backup and clears the
			// blob while this window still holds its cached [A].
			memFiles.set(BACKUP_PATH, JSON.stringify([itemB, itemA], null, "\t"))

			// The cached miss must re-read the file and find B without a
			// restart (CR 2873 thread 4815042571).
			const found = await pStale["getTaskHistoryItem"]("task-b")
			expect(found?.id).toBe("task-b")
			expect(backupReads).toBe(readsAfterCache + 1)

			// A cached hit keeps using the cache: no further read.
			const again = await pStale["getTaskHistoryItem"]("task-a")
			expect(again?.id).toBe("task-a")
			expect(backupReads).toBe(readsAfterCache + 1)
		})

		it("re-resolves the backup root when the storage setting changes", async () => {
			const itemA = makeItem("task-a", "A")
			const itemB = makeItem("task-b", "B")
			let backupReads = 0
			const pRoot = await buildProvider({
				globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true },
				files: { [BACKUP_PATH]: JSON.stringify([itemA], null, "\t") },
				beforeFlush: () => {
					// Store init fails, so the provider keeps the legacy
					// fallback path.
					vi.mocked(fsMockRef.mkdir).mockReset().mockRejectedValue(new Error("store init failed"))
					vi.mocked(fsMockRef.readFile).mockImplementation(async (pathArg) => {
						if (toKey(pathArg) === BACKUP_PATH) {
							backupReads += 1
						}
						const key = toKey(pathArg)
						const content = memFiles.get(key)
						if (content === undefined) {
							throw errno("ENOENT", key)
						}
						return content
					})
				},
			})

			expect(pRoot["taskHistoryStoreInitialized"]).toBe(false)
			const cached = await pRoot["getTaskHistoryItem"]("task-a")
			expect(cached?.id).toBe("task-a")

			// The user moves the storage root at runtime; a peer window
			// writes its backup at the new root and clears the blob.
			const movedRoot = `${STORAGE_ROOT}-moved`
			vi.mocked(storageUtilsRef.getStorageBasePath).mockImplementation(async (defaultPath: string) =>
				toKey(defaultPath) === STORAGE_ROOT ? movedRoot : toKey(defaultPath),
			)
			memFiles.set(`${movedRoot}/legacy-task-history.backup.json`, JSON.stringify([itemB, itemA], null, "\t"))

			// The next miss must read at the NEW root (CR 2873 thread
			// 4816587009), not stay pinned to the first resolution.
			const found = await pRoot["getTaskHistoryItem"]("task-b")
			expect(found?.id).toBe("task-b")
			expect(backupReads).toBeGreaterThan(0)
		})

		it("recovers an interrupted backup replacement before confirming absence", async () => {
			const itemA = makeItem("task-a", "A")
			// The canonical backup is absent; an interrupted replacement
			// left its committed content in a recovery file.
			const recoveryFile = `${STORAGE_ROOT}/.legacy-task-history.backup.json.bak_1_unit.tmp`
			const pRec = await buildProvider({
				globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true },
				files: { [recoveryFile]: JSON.stringify([itemA], null, "\t") },
				beforeFlush: () => {
					vi.mocked(fsMockRef.mkdir).mockReset().mockRejectedValue(new Error("store init failed"))
				},
			})

			expect(pRec["taskHistoryStoreInitialized"]).toBe(false)
			// The committed backup content must be restored and served
			// instead of answering "Task not found" (CR 2873 thread
			// 4816587011).
			const found = await pRec["getTaskHistoryItem"]("task-a")
			expect(found?.id).toBe("task-a")
		})

		it("returns no backup item once initialization completes during its read", async () => {
			const itemA = makeItem("task-a", "A")
			let releaseRead: (() => void) | undefined
			const pAuth = await buildProvider({
				globalState: { taskHistory: undefined, taskHistoryMigratedToFiles: true },
				files: { [BACKUP_PATH]: JSON.stringify([itemA], null, "\t") },
				beforeFlush: () => {
					vi.mocked(fsMockRef.mkdir).mockReset().mockRejectedValue(new Error("store init failed"))
					// Park the backup read; initialization "completes"
					// while the lookup is awaiting it.
					let release: (() => void) | undefined
					readGate = {
						promise: new Promise<void>((resolve) => {
							release = resolve
						}),
						release: () => release?.(),
					}
					releaseRead = () => readGate?.release()
				},
			})

			expect(pAuth["taskHistoryStoreInitialized"]).toBe(false)
			const lookup = pAuth["getTaskHistoryItem"]("task-a")
			;(pAuth as unknown as { taskHistoryStoreInitialized: boolean }).taskHistoryStoreInitialized = true
			releaseRead!()
			const result = await lookup
			// The store is authoritative now and does not hold the task,
			// so the stale backup item must not be delivered (CR 2873
			// thread 4816587019).
			expect(result).toBeUndefined()
		})

		it.each([
			["mode switch", "mode"],
			["profile switch", "apiConfigName"],
		])("keeps a newer cost when a %s persists field-only", async (_name, field) => {
			const itemA = makeItem("task-a", "A")
			const pCost = await buildProvider({
				globalState: { taskHistory: [itemA], taskHistoryMigratedToFiles: true },
				dirs: [`${TASKS_DIR}/task-a`],
				files: { [`${TASKS_DIR}/task-a/history_item.json`]: JSON.stringify(itemA, null, "\t") },
			})

			expect(pCost["taskHistoryStoreInitialized"]).toBe(true)
			// A token save lands a newer cost after the caller's snapshot
			// was taken: the cached item now holds it.
			const newer = { ...itemA, totalCost: 9 }
			await pCost.updateTaskHistory(newer, { broadcast: false })
			expect(pCost["taskHistoryStore"].get("task-a")?.totalCost).toBe(9)

			// The switch flow still holds the OLDER full-item snapshot:
			// stub the lookup so the pre-fix full-item write replays it.
			vi.spyOn(
				pCost as unknown as { getTaskHistoryItem: (id: string) => Promise<HistoryItem | undefined> },
				"getTaskHistoryItem",
			).mockResolvedValue(itemA)

			const taskDouble = { taskId: "task-a", emit: vi.fn(), setTaskApiConfigName: vi.fn() } as unknown as Task
			const provider = pCost as unknown as {
				getTaskHistoryItem: (id: string) => Promise<HistoryItem | undefined>
				getCurrentTask: () => Task | undefined
			}
			vi.spyOn(provider, "getCurrentTask").mockReturnValue(taskDouble)

			if (field === "mode") {
				await (
					pCost as unknown as {
						handleModeSwitchUnlocked: (mode: string, task: Task | null) => Promise<void>
					}
				).handleModeSwitchUnlocked("arch", taskDouble)
				const stored = pCost["taskHistoryStore"].get("task-a")
				expect(stored?.totalCost).toBe(9)
				expect(stored?.mode).toBe("arch")
			} else {
				await (
					pCost as unknown as {
						persistStickyProviderProfileToCurrentTask: (name: string) => Promise<void>
					}
				).persistStickyProviderProfileToCurrentTask("sticky-profile")
				const stored = pCost["taskHistoryStore"].get("task-a")
				expect(stored?.totalCost).toBe(9)
				expect(stored?.apiConfigName).toBe("sticky-profile")
			}
		})
	})
})
