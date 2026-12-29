// Tests request overlap with a gateway that allows one in-flight request.
// Most cases replace the API handler and use a test-local title listener.
// The HTTP cases use the real Zoo Pass handler, request slot, and provider title listener.
// They use stubbed HTTP responses and extension host APIs.

import * as fsp from "fs/promises"
import * as os from "os"
import * as path from "path"

import * as vscode from "vscode"
import type Anthropic from "@anthropic-ai/sdk"

import {
	providerIdentifiers,
	RooCodeEventName,
	type HistoryItem,
	type ModelInfo,
	type ProviderSettings,
	type TokenUsage,
	type ToolUsage,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { buildApiHandler, type ApiHandlerCreateMessageMetadata, type ModelCacheScope } from "../../../api"
import type { ApiStreamChunk } from "../../../api/transform/stream"
import * as requestSlot from "../../../api/providers/utils/zoo-pass-request-slot"
import { ZooPassHandler } from "../../../api/providers/zoo-pass"
import { Task } from "../Task"
import { ClineProvider } from "../../webview/ClineProvider"
import { ContextProxy } from "../../config/ContextProxy"
import { WebviewFocusTracker } from "../../webview/WebviewFocusTracker"
import { summarizeConversation } from "../../condense"
import type { ApiMessage } from "../../task-persistence"
import { TaskTitleService } from "../../task-title/TaskTitleService"
import { fallbackTitle } from "../../task-title/generateTaskTitle"
import { collectStream, sseResponse } from "../../../test-utils/stream"
import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import pWaitFor from "p-wait-for"

// The shared fake gateway state: one "account slot", records of every open/reject.
const gateway = vi.hoisted(() => {
	const state = {
		active: null as string | null,
		order: 0,
		opened: [] as Array<{ tag: string; order: number }>,
		rejected: [] as Array<{ tag: string; holder: string }>,
		holders: new Map<string, () => void>(),
		contextWindow: 200,
		maxOutputTokens: 50,
		tokensPerCountTokensCall: 40,
	}

	function busy429(holder: string): Error {
		const error = new Error(
			`HTTP 429: concurrency limit exceeded (1 in-flight request allowed; "${holder}" is in flight)`,
		)
		;(error as Error & { status?: number }).status = 429
		return error
	}

	// Tags parked here keep their stream open on a test-controlled gate (a slow in-flight
	// request, like a real title generation). Untagged streams finish immediately.
	const holdTags = new Set<string>()

	// A gateway stream yields one text chunk, then (when held) parks until the usage chunk
	// is released. A second open while a stream holds the slot produces a generator that
	// throws the 429 on its first pull, matching how the OpenAI-compatible gateway surfaces
	// HTTP failures.
	function openStream(tag: string): AsyncGenerator<ApiStreamChunk> {
		const g = state
		if (g.active !== null) {
			const holder = g.active
			g.rejected.push({ tag, holder })
			const error = busy429(holder)
			// The rejection surfaces lazily on the first pull, like a real gateway HTTP error;
			// the trailing yield is never reached.
			return (async function* () {
				await Promise.reject(error)
				yield { type: "text" as const, text: "" }
			})()
		}
		const held = holdTags.has(tag)
		g.active = tag
		g.order += 1
		g.opened.push({ tag, order: g.order })
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		if (held) {
			g.holders.set(tag, release)
		}
		return (async function* () {
			try {
				yield { type: "text" as const, text: `${tag} streamed reply` }
				if (held) {
					await gate
				}
				yield { type: "usage" as const, inputTokens: 10, outputTokens: 5 }
			} finally {
				g.holders.delete(tag)
				if (g.active === tag) {
					g.active = null
				}
			}
		})()
	}

	async function drainStream(tag: string): Promise<string> {
		let text = ""
		for await (const chunk of openStream(tag)) {
			if (chunk.type === "text") {
				text += chunk.text
			}
		}
		return text
	}

	// Frees the slot synchronously so the test controls exactly when the next request can open.
	function release(tag: string): void {
		holdTags.delete(tag)
		if (state.active === tag) {
			state.active = null
		}
		const holder = state.holders.get(tag)
		if (holder) {
			holder()
		}
	}

	// Keeps the named request's stream open (a slow in-flight request occupying the slot).
	function hold(tag: string): void {
		holdTags.add(tag)
	}

	return { state, openStream, drainStream, release, hold, holdTags }
})

function resetGateway(contextWindow = 200, tokensPerCountTokensCall = 40): void {
	const g = gateway.state
	g.active = null
	g.order = 0
	g.opened.length = 0
	g.rejected.length = 0
	g.holders.clear()
	gateway.holdTags.clear()
	g.contextWindow = contextWindow
	g.tokensPerCountTokensCall = tokensPerCountTokensCall
}

vi.mock("../../../api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../api")>()

	// Every buildApiHandler call — the task's own handler and the title summarizer's
	// separately built handler (singleCompletionHandler) — lands on the same fake
	// gateway, so the single-slot contract applies across both, as it does on the
	// real per-account Zoo Pass gateway.
	class ZooPassStyleGatewayHandler {
		dispose(): void {}

		getModel(): { id: string; info: ModelInfo } {
			return {
				id: "zoo-pass-single-thread",
				info: {
					contextWindow: gateway.state.contextWindow,
					maxTokens: gateway.state.maxOutputTokens,
					supportsPromptCache: false,
				},
			}
		}

		async countTokens(_content: Anthropic.Messages.ContentBlockParam[]): Promise<number> {
			return gateway.state.tokensPerCountTokensCall
		}

		// BaseProvider's all-false default: this fake catalog needs no cache scoping.
		getModelCacheScope(): ModelCacheScope {
			return { urlScoped: false, keyScoped: false, authScoped: false }
		}

		createMessage(
			_systemPrompt: string,
			_messages: Anthropic.Messages.MessageParam[],
			_metadata?: ApiHandlerCreateMessageMetadata,
		): AsyncGenerator<ApiStreamChunk> {
			return gateway.openStream("task")
		}

		async completePrompt(_promptText: string, _options?: unknown): Promise<string> {
			return gateway.drainStream("title")
		}
	}

	return {
		...actual,
		buildApiHandler: (options: ProviderSettings) =>
			options.apiProvider === providerIdentifiers.zooPass
				? actual.buildApiHandler(options)
				: new ZooPassStyleGatewayHandler(),
	}
})

vi.mock("delay", () => ({
	__esModule: true,
	default: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: vi.fn().mockReturnValue(undefined),
		getAllInstances: vi.fn().mockReturnValue([]),
		disposeAll: vi.fn(),
	},
}))

vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = { event: vi.fn(), fire: vi.fn() }
	const mockTextDocument = { uri: { fsPath: "/mock/workspace/path/file.ts" } }
	const mockTextEditor = { document: mockTextDocument }
	const mockTab = { input: { uri: { fsPath: "/mock/workspace/path/file.ts" } } }
	const mockTabGroup = { tabs: [mockTab] }

	return {
		TabInputTextDiff: vi.fn(),
		CodeActionKind: {
			QuickFix: { value: "quickfix" },
			RefactorRewrite: { value: "refactor.rewrite" },
		},
		window: {
			createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			visibleTextEditors: [mockTextEditor],
			tabGroups: {
				all: [mockTabGroup],
				close: vi.fn(),
				onDidChangeTabs: vi.fn(() => ({ dispose: vi.fn() })),
			},
			showErrorMessage: vi.fn(),
		},
		workspace: {
			workspaceFolders: [
				{
					uri: { fsPath: "/mock/workspace/path" },
					name: "mock-workspace",
					index: 0,
				},
			],
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
			fs: {
				stat: vi.fn().mockResolvedValue({ type: 1 }),
			},
			onDidSaveTextDocument: vi.fn(() => mockDisposable),
			getConfiguration: vi.fn(() => ({ get: (_key: string, defaultValue: unknown) => defaultValue })),
		},
		env: {
			uriScheme: "vscode",
			language: "en",
		},
		EventEmitter: vi.fn().mockImplementation(function () {
			return mockEventEmitter
		}),
		Disposable: {
			from: vi.fn(),
		},
		TabInputText: vi.fn(),
	}
})

vi.mock("../../mentions", () => ({
	parseMentions: vi.fn().mockImplementation((text: string) => {
		return Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] })
	}),
	openMention: vi.fn(),
	getLatestTerminalOutput: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}))

vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../ignore/RooIgnoreController")

// Interpolate the error message so assertions can prove the 429 reached the
// user-visible condense error row.
vi.mock("../../../i18n", () => ({
	t: (key: string, args?: Record<string, unknown>) => {
		const message = args && typeof args.message === "string" ? args.message : undefined
		return message ? `${key}: ${message}` : key
	},
}))

const TITLE_PROMPT = "Fix the failing parser tests and add regression coverage"

type ProviderState = Awaited<ReturnType<ClineProvider["getState"]>>

describe("Single-slot request overlap (condense and title summarizer)", () => {
	let tempRoot: string
	let mockProvider: ClineProvider
	let mockApiConfig: ProviderSettings
	let tasks: Task[]
	let titleServices: TaskTitleService[]
	let baseProviderState: ProviderState

	const providerStateWith = (overrides: Partial<ProviderState> = {}): ProviderState => ({
		...baseProviderState,
		mcpEnabled: false,
		requestDelaySeconds: 0,
		...overrides,
	})

	beforeEach(async () => {
		resetGateway()
		tasks = []
		titleServices = []
		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "zoo-pass-overlap-"))

		const context = makeExtensionContext({
			globalStorageUri: makeUri(tempRoot),
			extensionUri: makeUri(path.join(tempRoot, "extension")),
		})
		const outputChannel: vscode.OutputChannel = {
			name: "test-output",
			appendLine: vi.fn(),
			append: vi.fn(),
			replace: vi.fn(),
			clear: vi.fn(),
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		}

		mockProvider = new ClineProvider(
			context,
			outputChannel,
			"sidebar",
			new ContextProxy(context),
			new WebviewFocusTracker(),
		)
		vi.spyOn(mockProvider, "postMessageToWebview").mockResolvedValue(undefined)
		vi.spyOn(mockProvider, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(mockProvider, "postStateToWebviewWithoutTaskHistory").mockResolvedValue(undefined)
		vi.spyOn(mockProvider, "postStateToWebviewThrottled").mockResolvedValue(undefined)
		vi.spyOn(mockProvider, "flushPostStateToWebviewThrottled").mockResolvedValue(undefined)
		vi.spyOn(mockProvider, "updateTaskHistory").mockResolvedValue([])
		vi.spyOn(mockProvider, "log").mockImplementation(() => {})
		vi.spyOn(mockProvider, "getTaskWithId").mockRejectedValue(new Error("Task not found"))

		// Capture the real getState() result once, so state doubles stay compile-checked
		// while each test states only its own overrides.
		baseProviderState = await mockProvider.getState()

		mockApiConfig = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-3-5-sonnet-20241022",
			apiKey: "test-api-key",
		}
	})

	afterEach(async () => {
		for (const tag of [...gateway.state.holders.keys()]) {
			gateway.release(tag)
		}
		for (const service of titleServices) {
			service.dispose()
		}
		for (const task of tasks) {
			await task.dispose()
		}
		await mockProvider.dispose()
		vi.restoreAllMocks()
		await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 })
	})

	function historyWithTurns(turns: number): ApiMessage[] {
		return Array.from({ length: turns }, (_, index) => ({
			role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
			content: [{ type: "text" as const, text: `turn ${index} of a long working session` }],
			ts: index + 1,
		}))
	}

	const usageOf = (contextTokens: number): TokenUsage => ({
		totalCost: 0,
		totalTokensIn: contextTokens,
		totalTokensOut: 10,
		contextTokens,
	})

	async function createTask(stateOverrides: Partial<ProviderState> = {}): Promise<Task> {
		vi.spyOn(mockProvider, "getState").mockResolvedValue(providerStateWith(stateOverrides))
		const task = new Task({
			provider: mockProvider,
			apiConfiguration: mockApiConfig,
			task: TITLE_PROMPT,
			startTask: false,
		})
		tasks.push(task)
		await task.getTaskMode()
		vi.spyOn(task.diffViewProvider, "reset").mockResolvedValue(undefined)
		return task
	}

	// Drive the title service with a test-local usage listener.
	function attachTitleService(task: Task) {
		const setAutoTitle = vi.fn(async (_taskId: string, _title: string) => {})
		// A brand-new task is not in history yet (onTaskCreated requires getHistoryItem to
		// return undefined to register the candidate); the record exists by the time the
		// job's pre-flight reads the prompt from it.
		let persisted = false
		const historyItem = (): HistoryItem | undefined =>
			persisted
				? {
						id: task.taskId,
						number: 1,
						ts: Date.now(),
						task: TITLE_PROMPT,
						tokensIn: 0,
						tokensOut: 0,
						totalCost: 0,
					}
				: undefined
		const service = new TaskTitleService({
			getHistoryItem: historyItem,
			setAutoTitle,
			getSettings: async () => ({ enabled: true }),
			resolveProfile: async () => undefined,
			isProfileAllowed: async () => true,
		})
		titleServices.push(service)
		service.onTaskCreated({ taskId: task.taskId, apiConfiguration: task.apiConfiguration })
		persisted = true
		task.on(RooCodeEventName.TaskTokenUsageUpdated, (taskId: string, usage: TokenUsage) =>
			service.onTokenUsageUpdated(taskId, usage),
		)
		return { setAutoTitle, fireTitleTrigger: () => fireTitleTrigger(task) }
	}

	function fireTitleTrigger(task: Task): void {
		const toolUsage: ToolUsage = {}
		task.emit(RooCodeEventName.TaskTokenUsageUpdated, task.taskId, usageOf(60), toolUsage)
	}

	function collectAttempt(task: Task): Promise<ApiStreamChunk[]> {
		return collectStream(task.attemptApiRequest(0))
	}

	function pauseAtRetryPrompt(task: Task) {
		let retry!: () => void
		const response = new Promise<Awaited<ReturnType<Task["ask"]>>>((resolve) => {
			retry = () => resolve({ response: "yesButtonClicked" })
		})
		const ask = vi.spyOn(task, "ask").mockReturnValueOnce(response)
		return { ask, retry }
	}

	const waitForGateway = (condition: () => boolean) => pWaitFor(condition, { timeout: 2000 })

	describe("gateway double", () => {
		it("summarizes the conversation when the slot is free", async () => {
			const result = await summarizeConversation({
				messages: historyWithTurns(3),
				apiHandler: buildApiHandler(mockApiConfig),
				systemPrompt: "system prompt",
				taskId: "gateway-free",
			})

			expect(result.error).toBeUndefined()
			expect(result.summary).toContain("streamed reply")
			expect(gateway.state.rejected).toHaveLength(0)
			expect(gateway.state.opened).toHaveLength(1)
		})

		it("rejects a second overlapping summarize request with 429 and reports it as a condense error", async () => {
			// A background request (here: the title job's slot pattern) holds the single slot.
			gateway.hold("background")
			const held = gateway.openStream("background")
			const first = await held.next()
			expect(first.done).toBe(false)

			const result = await summarizeConversation({
				messages: historyWithTurns(3),
				apiHandler: buildApiHandler(mockApiConfig),
				systemPrompt: "system prompt",
				taskId: "gateway-busy",
			})

			// The 429 does not escape summarizeConversation: it becomes the error result
			// that manageContext turns into a condense_context_error row plus truncation fallback.
			expect(result.error).toContain("429")
			expect(result.summary).toBe("")
			expect(gateway.state.rejected).toEqual([{ tag: "task", holder: "background" }])

			gateway.release("background")
			await held.return(undefined)
		})
	})

	describe("auto-condense overlap", () => {
		it("falls back to truncation and pauses at the retry prompt when the title job holds the slot", async () => {
			// Overflow the 200-token window so attemptApiRequest's automatic condense runs.
			const task = await createTask({
				autoApprovalEnabled: false,
				autoCondenseContext: true,
				autoCondenseContextPercent: 25,
			})
			task.apiConversationHistory = historyWithTurns(6)
			vi.spyOn(task, "getTokenUsage").mockReturnValue(usageOf(500))
			const say = vi.spyOn(task, "say").mockResolvedValue(undefined)
			const overwrite = vi.spyOn(task, "overwriteApiConversationHistory")
			const { ask, retry } = pauseAtRetryPrompt(task)

			const { fireTitleTrigger } = attachTitleService(task)
			// A real title generation takes seconds; park it on the gateway gate.
			gateway.hold("title")
			fireTitleTrigger()
			await waitForGateway(() => gateway.state.active === "title")

			const run = collectAttempt(task)
			void run.catch(() => {})
			await waitForGateway(() => ask.mock.calls.length > 0)
			expect(gateway.state.rejected).toEqual([
				{ tag: "task", holder: "title" },
				{ tag: "task", holder: "title" },
			])

			// The condense casualty is surfaced as condense_context_error with the 429 and the
			// automatic condense degrades to the sliding-window truncation fallback; the attempt
			// itself continues past it (overwrite + the main request prove it did not abort there).
			const condenseError = say.mock.calls.find(([type]) => type === "condense_context_error")
			expect(condenseError?.[1]).toContain("429")
			expect(say.mock.calls.some(([type]) => type === "sliding_window_truncation")).toBe(true)
			expect(overwrite).toHaveBeenCalledTimes(1)
			expect(overwrite.mock.calls[0][0].some((message) => message.truncationParent)).toBe(true)

			expect(ask).toHaveBeenCalledExactlyOnceWith("api_req_failed", expect.stringContaining("429"))
			expect(gateway.state.opened.map(({ tag }) => tag)).toEqual(["title"])

			gateway.release("title")
			retry()
			expect(await run).toContainEqual({ type: "text", text: "task streamed reply" })
		})
	})

	describe("main request overlap", () => {
		it("pauses at the retry prompt after a first-chunk 429 and resumes on Retry", async () => {
			const task = await createTask({
				autoApprovalEnabled: false,
				autoCondenseContext: false,
			})
			task.apiConversationHistory = historyWithTurns(2)
			// Below the condense threshold: this attempt issues only the main request.
			vi.spyOn(task, "getTokenUsage").mockReturnValue(usageOf(100))
			const { ask, retry } = pauseAtRetryPrompt(task)

			const { fireTitleTrigger } = attachTitleService(task)
			gateway.hold("title")
			fireTitleTrigger()
			await waitForGateway(() => gateway.state.active === "title")

			const run = collectAttempt(task)
			void run.catch(() => {})
			await waitForGateway(() => ask.mock.calls.length > 0)
			expect(gateway.state.rejected).toEqual([{ tag: "task", holder: "title" }])
			expect(ask).toHaveBeenCalledExactlyOnceWith("api_req_failed", expect.stringContaining("429"))
			expect(gateway.state.opened.map(({ tag }) => tag)).toEqual(["title"])

			gateway.release("title")
			retry()
			expect(await run).toContainEqual({ type: "text", text: "task streamed reply" })
			expect(gateway.state.opened.map(({ tag }) => tag)).toEqual(["title", "task"])
		})

		it("retries the main request with backoff under auto-approval once the slot frees up", async () => {
			const task = await createTask({
				autoApprovalEnabled: true,
				autoCondenseContext: false,
			})
			task.apiConversationHistory = historyWithTurns(2)
			vi.spyOn(task, "getTokenUsage").mockReturnValue(usageOf(100))

			const { fireTitleTrigger } = attachTitleService(task)
			gateway.hold("title")
			fireTitleTrigger()
			await waitForGateway(() => gateway.state.active === "title")

			// The auto-retry path announces a backoff window; the real countdown is mocked
			// out via the delay module. Releasing the title slot here models the title job
			// finishing while the task waits for its retry window.
			const backoff = vi
				.spyOn(
					// Expose the private backoff method to the spy so the test can release the slot.
					task as unknown as { backoffAndAnnounce: (retryAttempt: number, error: unknown) => Promise<void> },
					"backoffAndAnnounce",
				)
				.mockImplementation(async () => {
					gateway.release("title")
				})

			const run = collectAttempt(task)
			await waitForGateway(() => gateway.state.rejected.length > 0)
			expect(gateway.state.rejected).toEqual([{ tag: "task", holder: "title" }])

			const chunks = await run
			expect(chunks.some((chunk) => chunk.type === "text")).toBe(true)
			expect(backoff).toHaveBeenCalledTimes(1)
			// Both attempts are visible on the gateway: the rejected one and the retried one.
			expect(gateway.state.opened.filter((entry) => entry.tag === "task")).toHaveLength(1)
		})
	})

	describe("title summarizer overlap", () => {
		it("429s the title request while the task holds the slot, silently records the fallback title, and leaves the task untouched", async () => {
			const task = await createTask({
				autoApprovalEnabled: false,
				autoCondenseContext: false,
			})
			task.apiConversationHistory = historyWithTurns(2)
			vi.spyOn(task, "getTokenUsage").mockReturnValue(usageOf(100))

			const { setAutoTitle, fireTitleTrigger } = attachTitleService(task)

			// The task's main request opens first and parks on the gateway gate.
			gateway.hold("task")
			const run = collectAttempt(task)
			await waitForGateway(() => gateway.state.active === "task")

			// The title job is the second overlapping request: the gateway 429s it.
			fireTitleTrigger()
			await waitForGateway(() => gateway.state.rejected.length > 0)
			expect(gateway.state.rejected).toEqual([{ tag: "title", holder: "task" }])

			// The service swallows the failure and records the free fallback title instead.
			await waitForGateway(() => setAutoTitle.mock.calls.length > 0)
			expect(setAutoTitle).toHaveBeenCalledWith(task.taskId, fallbackTitle(TITLE_PROMPT))

			// The task never saw the title job's 429.
			gateway.release("task")
			const chunks = await run
			expect(chunks.some((chunk) => chunk.type === "text")).toBe(true)
		})
	})
	describe("Zoo Pass HTTP overlap", () => {
		it.each([false, true])(
			"waits for the title request with auto-condense set to %s",
			async (autoCondenseContext) => {
				mockApiConfig = {
					apiProvider: providerIdentifiers.zooPass,
					zooSessionToken: "zoo_ext_test_token",
				}
				vi.spyOn(ZooPassHandler.prototype, "fetchModel").mockImplementation(async function (
					this: ZooPassHandler,
				) {
					return this.getModel()
				})
				const acquire = vi.spyOn(requestSlot, "acquireZooPassRequestSlot")
				let releaseTitle!: () => void
				const titleHold = new Promise<void>((resolve) => {
					releaseTitle = resolve
				})
				const requests: string[] = []
				let titleActive = false
				vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
					if (!String(url).endsWith("/api/zoo-pass/v1/chat/completions")) {
						throw new Error(`Unexpected URL: ${String(url)}`)
					}
					const body: { stream?: boolean } = JSON.parse(String(init?.body))
					if (body.stream === false) {
						requests.push("title")
						titleActive = true
						await titleHold
						titleActive = false
						return Response.json({
							choices: [{ message: { content: "Parser tests" }, finish_reason: "stop" }],
						})
					}
					if (titleActive) {
						requests.push("overlap")
						return Response.json(
							{ error: { message: "concurrency limit exceeded" } },
							{ status: 429, headers: { "retry-after-ms": "1" } },
						)
					}
					requests.push("stream")
					return sseResponse('data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n')
				})

				const task = await createTask({
					autoApprovalEnabled: false,
					autoCondenseContext,
					autoCondenseContextPercent: 25,
				})
				task.apiConversationHistory = historyWithTurns(6)
				vi.spyOn(task, "getTokenUsage").mockReturnValue(usageOf(task.api.getModel().info.contextWindow))
				const ask = vi.spyOn(task, "ask")
				const say = vi.spyOn(task, "say")
				const history = vi.spyOn(mockProvider["taskHistoryStore"], "get").mockReturnValue(undefined)
				mockProvider["taskCreationCallback"](task)
				history.mockReturnValue({
					id: task.taskId,
					number: 1,
					ts: Date.now(),
					task: TITLE_PROMPT,
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				})
				fireTitleTrigger(task)

				try {
					await waitForGateway(() => titleActive)
					const run = collectAttempt(task)
					void run.catch(() => {})
					await waitForGateway(() => acquire.mock.calls.length >= 2)
					expect(requests).toEqual(["title"])

					releaseTitle()
					expect(await run).toContainEqual({ type: "text", text: "answer" })
					expect(requests).toEqual(autoCondenseContext ? ["title", "stream", "stream"] : ["title", "stream"])
					expect(ask).not.toHaveBeenCalledWith("api_req_failed", expect.anything())
					expect(say).not.toHaveBeenCalledWith("condense_context_error", expect.anything())
				} finally {
					releaseTitle()
				}
			},
		)
		it("cancels a queued manual condense even after the task replaces its request controller", async () => {
			mockApiConfig = { apiProvider: providerIdentifiers.zooPass, zooSessionToken: "zoo_ext_test_token" }
			vi.spyOn(ZooPassHandler.prototype, "fetchModel").mockImplementation(async function (this: ZooPassHandler) {
				return this.getModel()
			})
			const acquire = vi.spyOn(requestSlot, "acquireZooPassRequestSlot")
			let releaseTitle!: () => void
			const held = new Promise<void>((resolve) => {
				releaseTitle = resolve
			})
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
				await held
				return Response.json({ choices: [{ message: { content: "Parser tests" } }] })
			})
			const task = await createTask()
			task.apiConversationHistory = historyWithTurns(6)
			task.currentRequestAbortController = new AbortController()
			const title = new ZooPassHandler(mockApiConfig).completePrompt("title")
			void title.catch(() => {})
			try {
				await waitForGateway(() => fetch.mock.calls.length === 1)
				const condense = task.condenseContext()
				void condense.catch(() => {})
				await waitForGateway(() => acquire.mock.calls.length === 2)
				task.currentRequestAbortController = new AbortController()
				task.cancelCurrentRequest()
				await condense
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				releaseTitle()
				await title
			}
		})

		it.each(["cancel", "timeout"] as const)(
			"releases the slot when a stalled task drain ends by %s",
			async (finish) => {
				mockApiConfig = { apiProvider: providerIdentifiers.zooPass, zooSessionToken: "zoo_ext_test_token" }
				vi.spyOn(ZooPassHandler.prototype, "fetchModel").mockImplementation(async function (
					this: ZooPassHandler,
				) {
					return this.getModel()
				})
				const streamAborted = vi.fn()
				let reads = 0
				vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
					const body: { stream?: boolean } = JSON.parse(String(init?.body))
					if (!body.stream) {
						return Response.json({ choices: [{ message: { content: "Parser tests" } }] })
					}
					task.didRejectTool = true
					const encoder = new TextEncoder()
					const stream = new ReadableStream({
						start(controller) {
							init?.signal?.addEventListener(
								"abort",
								() => {
									streamAborted()
									controller.error(init.signal?.reason)
								},
								{ once: true },
							)
							// The task reads one chunk ahead before it handles the user interruption.
							const event = 'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n'
							controller.enqueue(encoder.encode(event + event))
						},
						pull() {
							reads++
						},
					})
					return new Response(stream, { headers: { "content-type": "text/event-stream" } })
				})
				const task = await createTask({ autoApprovalEnabled: false, autoCondenseContext: false })
				const run = task.recursivelyMakeClineRequests([{ type: "text", text: TITLE_PROMPT }])
				void run.catch(() => {})
				try {
					await waitForGateway(() => reads > 0)
					const title = new ZooPassHandler(mockApiConfig).completePrompt("title", {
						timeoutMs: finish === "cancel" ? 2000 : 7500,
					})
					void title.catch(() => {})
					if (finish === "cancel") task.cancelCurrentRequest()
					await expect(title).resolves.toBe("Parser tests")
					expect(streamAborted).toHaveBeenCalledOnce()
				} finally {
					await task.abortTask()
					await run.catch(() => {})
				}
			},
			10_000,
		)
	})
})
