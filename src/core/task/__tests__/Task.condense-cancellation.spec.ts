// npx vitest run core/task/__tests__/Task.condense-cancellation.spec.ts
//
// Invariant sentences (docs/architecture/tla/CondenseCancellation.tla):
// NoUnwiredCondense   - every condense request a task issues carries a live
//                       abort signal that cancelCurrentRequest can abort.
// NoApplyAfterAbort   - a condense that settles on a cancelled task has its
//                       result discarded: the history is never overwritten.
// NoIssueAfterCancel  - no condense issues once the task is cancelled: the
//                       task-state re-checks before the controller install,
//                       after input collection, and at the issue boundary in
//                       summarizeConversation gate the issue.
// The cases sweep every interleaving of cancellation against the condense
// request on both entry points (manual condenseContext and the automatic
// condense inside attemptApiRequest), with a transport that honours the
// abort signal and one that ignores it (a server that finishes the response
// after the client walked away). Settlement may land after cancellation; the
// model keeps only the application forbidden.

import * as os from "os"
import * as path from "path"

import type { GlobalState, ModelInfo, ProviderSettings } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import { TelemetryService } from "@roo-code/telemetry"
import type { ClineProvider } from "../../webview/ClineProvider"

import { Task } from "../Task"
import { getEnvironmentDetails } from "../../environment/getEnvironmentDetails"
import type { ApiMessage } from "../../task-persistence"
import type { ApiHandlerCreateMessageMetadata } from "../../../api"
import type { ApiStreamChunk } from "../../../api/transform/stream"

const { mockSaveTaskMessages, mockSaveApiMessages } = vi.hoisted(() => ({
	mockSaveTaskMessages: vi.fn().mockResolvedValue(undefined),
	mockSaveApiMessages: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("delay", () => ({ __esModule: true, default: vi.fn().mockResolvedValue(undefined) }))
vi.mock("execa", () => ({ execa: vi.fn() }))
vi.mock("p-wait-for", () => ({ default: vi.fn().mockResolvedValue(undefined) }))

vi.mock("../../task-persistence", async (importOriginal) => {
	const mod = await importOriginal<typeof import("../../task-persistence")>()
	return {
		...mod,
		saveApiMessages: mockSaveApiMessages,
		saveTaskMessages: mockSaveTaskMessages,
		TaskHistoryStore: vi.fn().mockImplementation(function () {
			return {
				initialize: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
				get: vi.fn(),
				getAll: vi.fn().mockReturnValue([]),
				upsert: vi.fn().mockResolvedValue([]),
				delete: vi.fn().mockResolvedValue(undefined),
				deleteMany: vi.fn().mockResolvedValue(undefined),
				reconcile: vi.fn().mockResolvedValue([]),
				initialized: Promise.resolve(),
			}
		}),
	}
})

vi.mock("../../mentions", () => ({
	parseMentions: vi
		.fn()
		.mockImplementation((text) =>
			Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] }),
		),
	openMention: vi.fn(),
	getLatestTerminalOutput: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../ignore/RooIgnoreController")

// The cancel-during-preparation regressions need the Stop call to land inside
// buildNativeToolsArrayWithRestrictions (between the entry guard and the
// condense controller install). The default stays the real implementation.
const { buildToolsState } = vi.hoisted(() => ({
	buildToolsState: { calls: 0, cancelOnCall: 0, onCancel: undefined as undefined | (() => void) },
}))

vi.mock("../build-tools", async (importOriginal) => {
	const mod = await importOriginal<typeof import("../build-tools")>()
	return {
		...mod,
		buildNativeToolsArrayWithRestrictions: async (
			options: Parameters<typeof mod.buildNativeToolsArrayWithRestrictions>[0],
		) => {
			buildToolsState.calls++
			const result = await mod.buildNativeToolsArrayWithRestrictions(options)
			if (buildToolsState.cancelOnCall > 0 && buildToolsState.calls >= buildToolsState.cancelOnCall) {
				buildToolsState.onCancel?.()
			}
			return result
		},
	}
})

// Task tests do not exercise indexing; keep workspace resolution and its cache out of this suite.
vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: vi.fn().mockReturnValue(undefined),
		getAllInstances: vi.fn().mockReturnValue([]),
		disposeAll: vi.fn(),
	},
}))

vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi
		.fn()
		.mockImplementation((base: string, id: string) => Promise.resolve(`${base}/tasks/${id}`)),
	getSettingsDirectoryPath: vi.fn().mockImplementation((base: string) => Promise.resolve(`${base}/settings`)),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockReturnValue(false),
}))

vi.mock("../../../i18n", () => ({
	t: (key: string) => key,
}))

// The condense and context-management modules stay REAL: the request metadata
// must flow through the production path Task -> manageContext ->
// summarizeConversation -> createMessage, or the signal assertions never
// reach the transport boundary.

type TaskTestAccess = {
	getSystemPrompt: (...args: unknown[]) => Promise<string>
	safeEnsureModelFetched: () => Promise<ModelInfo>
	condenseContextWithActiveApi: () => Promise<void>
	attemptApiRequestWithActiveApi: () => AsyncGenerator<unknown>
}

function getTaskTestAccess(task: Task): TaskTestAccess {
	return task as unknown as TaskTestAccess
}

function makeMockProvider(): ClineProvider {
	return {
		log: vi.fn(),
		getState: vi.fn().mockResolvedValue({ autoApprovalEnabled: true, requestDelaySeconds: 0 }),
		getSkillsManager: vi.fn().mockReturnValue(undefined),
		getMcpHub: vi.fn().mockReturnValue(undefined),
		postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
		flushPostStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		postStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		context: {
			globalStorageUri: { fsPath: path.join(os.tmpdir(), "test-storage-condense-cancel") },
			globalState: {
				get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			workspaceState: {
				get: vi.fn().mockImplementation(() => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockResolvedValue(undefined),
				store: vi.fn().mockResolvedValue(undefined),
				delete: vi.fn().mockResolvedValue(undefined),
			},
			extensionUri: { fsPath: "/mock/extension" },
			extension: { packageJSON: { version: "1.0.0" } },
		},
	} as unknown as ClineProvider
}

const ctxModelInfo: ModelInfo = { contextWindow: 50_000, maxTokens: 1024, supportsPromptCache: false }

function makeOverflowingHistory(): ApiMessage[] {
	return ["a", "b", "c", "d", "e"].map((text, index) => ({
		role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
		content: [{ type: "text" as const, text }],
		ts: index + 1,
	}))
}

type StreamBehavior = "honors-abort" | "ignores-abort"

type CreateMessageCapture = {
	metadata: ApiHandlerCreateMessageMetadata | undefined
}

function makeGatedStream(
	behavior: StreamBehavior,
	signal: AbortSignal | undefined,
	gate: Promise<void>,
): AsyncGenerator<ApiStreamChunk> {
	return (async function* () {
		const abortError = new Error("This operation was aborted")
		if (behavior === "honors-abort") {
			const aborted = new Promise<never>((_, reject) => {
				signal?.addEventListener("abort", () => reject(abortError), { once: true })
			})
			await Promise.race([gate, aborted])
		} else {
			// A server that finishes the response even though the client
			// stopped listening: the signal never interrupts this stream, and
			// no rejection is parked on the signal.
			await gate
		}
		yield { type: "text", text: "condensed summary body" }
		yield {
			type: "usage",
			inputTokens: 10,
			outputTokens: 5,
			cacheWriteTokens: 0,
			cacheReadTokens: 0,
			totalCost: 0.01,
		}
	})()
}

type CondenseHarness = {
	task: Task
	mockProvider: ClineProvider
	createMessageCalls: CreateMessageCapture[]
	releaseCondense: () => void
	overwriteSpy: ReturnType<typeof vi.spyOn>
	setStreamFactory: (
		factory: (
			callIndex: number,
			metadata: ApiHandlerCreateMessageMetadata | undefined,
		) => AsyncGenerator<ApiStreamChunk>,
	) => void
}

async function makeCondenseTask(behavior: StreamBehavior): Promise<CondenseHarness> {
	const mockProvider = makeMockProvider()
	const mockApiConfig: ProviderSettings = {
		apiProvider: providerIdentifiers.anthropic,
		apiModelId: "claude-3-5-sonnet-20241022",
		apiKey: "test-api-key",
	}

	const task = new Task({
		provider: mockProvider,
		apiConfiguration: mockApiConfig,
		task: "test task",
		startTask: false,
	})

	vi.spyOn(task, "getTokenUsage").mockReturnValue({
		totalCost: 0,
		totalTokensIn: 0,
		totalTokensOut: 0,
		contextTokens: 100_000,
	})
	vi.spyOn(task.api, "getModel").mockReturnValue({ id: "ctx-model", info: ctxModelInfo })
	Object.assign(task.api, { ensureModelFetched: vi.fn().mockResolvedValue(undefined) })
	vi.spyOn(getTaskTestAccess(task), "getSystemPrompt").mockResolvedValue("mock system prompt")
	vi.spyOn(getTaskTestAccess(task), "safeEnsureModelFetched").mockResolvedValue(ctxModelInfo)

	let releaseCondense!: () => void
	const gate = new Promise<void>((resolve) => {
		releaseCondense = resolve
	})

	const createMessageCalls: CreateMessageCapture[] = []
	let streamFactory: (
		callIndex: number,
		metadata: ApiHandlerCreateMessageMetadata | undefined,
	) => AsyncGenerator<ApiStreamChunk> = (_callIndex, metadata) =>
		makeGatedStream(behavior, metadata?.abortSignal, gate)
	vi.spyOn(task.api, "createMessage").mockImplementation(
		(_systemPrompt, _messages, metadata: ApiHandlerCreateMessageMetadata | undefined) => {
			createMessageCalls.push({ metadata })
			return streamFactory(createMessageCalls.length, metadata)
		},
	)

	// The real overwrite behavior stays: it updates this.apiConversationHistory
	// in memory and persists through saveApiMessages, which the task-persistence
	// module mock replaces. Storage writes are mocked; the call itself is not.
	const overwriteSpy = vi.spyOn(task, "overwriteApiConversationHistory")
	task.apiConversationHistory = makeOverflowingHistory()

	return {
		task,
		mockProvider,
		createMessageCalls,
		releaseCondense,
		overwriteSpy,
		setStreamFactory: (factory) => {
			streamFactory = factory
		},
	}
}

async function waitForCondenseIssued(harness: Pick<CondenseHarness, "createMessageCalls">): Promise<void> {
	await vi.waitFor(
		() => {
			if (harness.createMessageCalls.length === 0) {
				throw new Error("condense request was never issued")
			}
		},
		{ timeout: 5_000 },
	)
}

/** A bounded read: a stream that never settles after cancel must fail loudly, not hang. */
function withDeadline<T>(promise: Promise<T>, message: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_, reject) => {
			setTimeout(() => reject(new Error(message)), 2_000).unref()
		}),
	])
}

/** The webview messages the mock provider received, in order. */
function postedMessageTypes(provider: ClineProvider): string[] {
	const mock = provider.postMessageToWebview as unknown as { mock: { calls: unknown[][] } }
	return mock.mock.calls.flatMap((call) => {
		const message = call[0] as { type?: string } | undefined
		return message?.type ? [message.type] : []
	})
}

function countPosted(provider: ClineProvider, type: string): number {
	return postedMessageTypes(provider).filter((posted) => posted === type).length
}

describe("Task condense cancellation", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockSaveTaskMessages.mockResolvedValue(undefined)
		mockSaveApiMessages.mockResolvedValue(undefined)
		buildToolsState.calls = 0
		buildToolsState.cancelOnCall = 0
		buildToolsState.onCancel = undefined

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}
	})

	/**
	 * The controls keep the real history overwrite: the condensed history must
	 * contain the summary message and the condensation tags, not just a call.
	 */
	function expectCondensedHistory(task: Task) {
		const history: ApiMessage[] = task.apiConversationHistory
		const summary = history.find((message) => message.isSummary === true)
		expect(summary).toBeDefined()
		expect(summary?.condenseId).toEqual(expect.any(String))
		const summaryText = (summary?.content as { type: string; text: string }[]).map((block) => block.text).join("\n")
		expect(summaryText).toContain("## Conversation Summary")
		expect(summaryText).toContain("condensed summary body")
		// Non-destructive condense: every pre-existing message carries the
		// summary's condenseParent; the summary itself carries none.
		for (const message of history) {
			if (message === summary) {
				expect(message.condenseParent).toBeUndefined()
			} else {
				expect(message.condenseParent).toBe(summary?.condenseId)
			}
		}
	}

	describe("automatic condense (attemptApiRequest)", () => {
		it.each(["honors-abort", "ignores-abort"] as StreamBehavior[])(
			"cancel before the condense issues: no request, $behavior transport",
			async (behavior) => {
				const { task, createMessageCalls, releaseCondense } = await makeCondenseTask(behavior)

				task.requestAbort(false)

				const iterator = task.attemptApiRequest(0)
				await expect(
					withDeadline(iterator.next(), "attemptApiRequest never settled after a pre-cancel"),
				).rejects.toThrow(/aborted during request construction/)

				expect(createMessageCalls).toStrictEqual([])
				releaseCondense()
			},
		)

		it.each(["honors-abort", "ignores-abort"] as StreamBehavior[])(
			"cancel during the condense ($behavior transport): request carries a live signal, stops, and its result is discarded",
			async (behavior) => {
				const { task, mockProvider, createMessageCalls, releaseCondense, overwriteSpy } =
					await makeCondenseTask(behavior)

				const iterator = task.attemptApiRequest(0)
				const settled = withDeadline(iterator.next(), "attemptApiRequest never settled after cancel")
				await waitForCondenseIssued({ createMessageCalls })

				// NoUnwiredCondense: the request the transport received carries a
				// signal, and that signal is still live at issue time.
				expect(createMessageCalls).toHaveLength(1)
				const signal = createMessageCalls[0]?.metadata?.abortSignal
				expect(signal).toBeDefined()
				expect(signal?.aborted).toBe(false)
				// The indicator starts before the request issues.
				expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(1)

				// The cancellation drain reaches the condense request. This
				// mirrors cancelTask: the drain aborts the request, the abort
				// latch stops the turn.
				task.cancelCurrentRequest()
				task.requestAbort(false)
				expect(signal?.aborted).toBe(true)

				releaseCondense()

				// NoCompleteAfterAbort + NoApplyAfterAbort: the turn rejects with the
				// full provider message and the cancelled condense never overwrites
				// the history.
				await expect(settled).rejects.toThrow(/aborted during context management/)
				expect(overwriteSpy).not.toHaveBeenCalled()
				expect(createMessageCalls).toHaveLength(1)
				// The finally block still dismisses the indicator.
				expect(countPosted(mockProvider, "condenseTaskContextResponse")).toBe(1)
				// No condense-scoped controller lingers after the failed turn.
				expect(task["currentRequestAbortController"]).toBeUndefined()
			},
		)

		it("cancel during tool loading: no condense controller is installed and no summarization is issued", async () => {
			const { task, mockProvider, createMessageCalls, releaseCondense, overwriteSpy } =
				await makeCondenseTask("ignores-abort")

			// Stop finishes while buildNativeToolsArrayWithRestrictions runs, between
			// the entry guard and the condense controller install: the drain clears
			// the previous controller (none is live here) and the fresh one would
			// start un-aborted.
			buildToolsState.cancelOnCall = 1
			buildToolsState.onCancel = () => {
				task.cancelCurrentRequest()
				task.requestAbort(false)
			}

			const iterator = task.attemptApiRequest(0)
			await expect(
				withDeadline(iterator.next(), "attemptApiRequest never settled after a cancel during tool loading"),
			).rejects.toThrow(/aborted during request construction/)

			expect(createMessageCalls).toStrictEqual([])
			// The indicator never starts: the abort lands before the post.
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(0)
			// No request, so no result and no history write of any kind.
			expect(overwriteSpy).not.toHaveBeenCalled()
			expect(task["currentRequestAbortController"]).toBeUndefined()
			releaseCondense()
		})

		it("cancel during input collection: no summarization is issued after the controller install", async () => {
			const { task, mockProvider, createMessageCalls, releaseCondense, overwriteSpy } =
				await makeCondenseTask("ignores-abort")

			// Stop lands inside getEnvironmentDetails, after the condense-scoped
			// controller is installed but before manageContext can issue.
			vi.mocked(getEnvironmentDetails).mockImplementationOnce(async () => {
				task.cancelCurrentRequest()
				task.requestAbort(false)
				return ""
			})

			const iterator = task.attemptApiRequest(0)
			await expect(
				withDeadline(iterator.next(), "attemptApiRequest never settled after a cancel during input collection"),
			).rejects.toThrow(/aborted during context management/)

			expect(createMessageCalls).toStrictEqual([])
			// The indicator started, so the finally block dismisses it.
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(1)
			expect(countPosted(mockProvider, "condenseTaskContextResponse")).toBe(1)
			// The issued request never applies: no history write of any kind.
			expect(overwriteSpy).not.toHaveBeenCalled()
			expect(task["currentRequestAbortController"]).toBeUndefined()
			releaseCondense()
		})

		it("condense completes on an uncancelled task: result is applied (control)", async () => {
			const { task, mockProvider, createMessageCalls, releaseCondense } = await makeCondenseTask("ignores-abort")

			const iterator = task.attemptApiRequest(0)
			const settled = withDeadline(
				iterator.next(),
				"attemptApiRequest never yielded after the condense completed",
			)
			await waitForCondenseIssued({ createMessageCalls })
			expect(createMessageCalls[0]?.metadata?.abortSignal).toBeDefined()
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(1)

			releaseCondense()
			await settled

			// The finally block dismisses the indicator on success too.
			expect(countPosted(mockProvider, "condenseTaskContextResponse")).toBe(1)
			// The real overwrite ran (storage writes are mocked): the history
			// carries the summary and the condensation tags, not just the call.
			expectCondensedHistory(task)
		})

		it("cancel during the token count inside manageContext: no summarization is issued", async () => {
			const { task, mockProvider, createMessageCalls, releaseCondense, overwriteSpy } =
				await makeCondenseTask("ignores-abort")

			// Stop lands during the token count that manageContext waits on, after
			// every Task-side check but before summarizeConversation can issue.
			// The Task-side countTokens call runs first, so arm at call 2.
			// The failure must read as a context-management abort, never as a
			// request-construction abort (the earlier Task-side guard).
			let tokenCalls = 0
			vi.spyOn(task.api, "countTokens").mockImplementation(async () => {
				tokenCalls++
				if (tokenCalls === 2) {
					task.cancelCurrentRequest()
					task.requestAbort(false)
				}
				return 1
			})

			const iterator = task.attemptApiRequest(0)
			await expect(
				withDeadline(iterator.next(), "attemptApiRequest never settled after a cancel during the token count"),
			).rejects.toThrow(/aborted during context management/)

			expect(createMessageCalls).toStrictEqual([])
			// The indicator started, so the finally block dismisses it.
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(1)
			expect(countPosted(mockProvider, "condenseTaskContextResponse")).toBe(1)
			expect(overwriteSpy).not.toHaveBeenCalled()
			expect(task["currentRequestAbortController"]).toBeUndefined()
			releaseCondense()
		})

		it("recovery condense after a context-window failure: cancel stops the recovery request and discards its result", async () => {
			const { task, mockProvider, createMessageCalls, overwriteSpy, setStreamFactory } =
				await makeCondenseTask("honors-abort")

			// call 1: the automatic condense completes at once; call 2: the streaming
			// request fails with a context-window error; call 3: the recovery condense
			// pends on the gate until the test releases it.
			let releaseRecovery!: () => void
			const pendingGate = new Promise<void>((resolve) => {
				releaseRecovery = resolve
			})
			setStreamFactory((callIndex, metadata) => {
				if (callIndex === 2) {
					const error = new Error("This model's maximum context length has been reached")
					error.name = "LengthFinishReasonError"
					// eslint-disable-next-line require-yield -- intentional first-chunk error source
					return (async function* () {
						throw error
					})()
				}
				if (callIndex === 1) {
					// The first condense returns no summary (an empty model
					// response): the truncation fallback rewrites the history, and
					// no recent summary blocks the recovery condense from issuing.
					// The recovery condense MUST issue for this test to be valid;
					// the waitFor on createMessageCalls is its reachability check.
					return (async function* () {})()
				}
				return makeGatedStream("honors-abort", metadata?.abortSignal, pendingGate)
			})

			const iterator = task.attemptApiRequest(0)
			const settled = withDeadline(
				iterator.next(),
				"attemptApiRequest never settled after a cancelled recovery condense",
			)
			await vi.waitFor(
				() => {
					if (createMessageCalls.length < 3) {
						throw new Error("recovery condense was never issued")
					}
				},
				{ timeout: 5_000 },
			)

			const recoverySignal = createMessageCalls[2]?.metadata?.abortSignal
			expect(recoverySignal).toBeDefined()
			expect(recoverySignal?.aborted).toBe(false)
			// Both condense paths start the indicator before the request issues:
			// one automatic Started, one recovery Started.
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(2)

			task.cancelCurrentRequest()
			task.requestAbort(false)
			expect(recoverySignal?.aborted).toBe(true)

			releaseRecovery()

			await expect(settled).rejects.toThrow(/aborted during context management/)
			// The finally block dismisses the recovery indicator.
			expect(countPosted(mockProvider, "condenseTaskContextResponse")).toBe(2)
			// Call 1's condense applied its result before the cancel; the recovery
			// condense's result must not reach the history on top of it.
			expect(overwriteSpy).toHaveBeenCalledTimes(1)
			expect(task["currentRequestAbortController"]).toBeUndefined()
		})

		it("cancel during the recovery input collection: no recovery summarization is issued", async () => {
			const { task, mockProvider, createMessageCalls, overwriteSpy, setStreamFactory } =
				await makeCondenseTask("honors-abort")

			// call 1: the automatic condense completes at once; call 2: the streaming
			// request fails with a context-window error; the recovery condense stops
			// during its input collection and never reaches its createMessage call.
			let releaseRecovery!: () => void
			const pendingGate = new Promise<void>((resolve) => {
				releaseRecovery = resolve
			})
			setStreamFactory((callIndex, metadata) => {
				if (callIndex === 2) {
					const error = new Error("This model's maximum context length has been reached")
					error.name = "LengthFinishReasonError"
					// eslint-disable-next-line require-yield -- intentional first-chunk error source
					return (async function* () {
						throw error
					})()
				}
				if (callIndex === 1) {
					return (async function* () {})()
				}
				return makeGatedStream("honors-abort", metadata?.abortSignal, pendingGate)
			})

			// The first getEnvironmentDetails call serves the automatic condense.
			// Stop lands inside the recovery call (the second one), after the
			// recovery controller install but before manageContext can issue.
			const envMock = vi.mocked(getEnvironmentDetails)
			envMock.mockResolvedValueOnce("")
			envMock.mockImplementationOnce(async () => {
				task.cancelCurrentRequest()
				task.requestAbort(false)
				return ""
			})

			const iterator = task.attemptApiRequest(0)
			await expect(
				withDeadline(
					iterator.next(),
					"attemptApiRequest never settled after a cancelled recovery input collection",
				),
			).rejects.toThrow(/aborted during context management/)

			// The automatic condense and the failed streaming request happened;
			// the recovery issued no summarization.
			expect(createMessageCalls).toHaveLength(2)
			// Both paths started the indicator; the recovery finally dismisses it.
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(2)
			expect(countPosted(mockProvider, "condenseTaskContextResponse")).toBe(2)
			// Only the automatic truncate fallback wrote the history.
			expect(overwriteSpy).toHaveBeenCalledTimes(1)
			expect(task["currentRequestAbortController"]).toBeUndefined()
			releaseRecovery()
		})

		it("cancel during the recovery construction: no recovery controller is installed and no summarization is issued", async () => {
			const { task, mockProvider, createMessageCalls, setStreamFactory } = await makeCondenseTask("honors-abort")

			// call 1: the automatic condense completes at once; call 2: the streaming
			// request fails with a context-window error; the recovery condense never
			// reaches its createMessage call.
			let releaseRecovery!: () => void
			const pendingGate = new Promise<void>((resolve) => {
				releaseRecovery = resolve
			})
			setStreamFactory((callIndex, metadata) => {
				if (callIndex === 2) {
					const error = new Error("This model's maximum context length has been reached")
					error.name = "LengthFinishReasonError"
					// eslint-disable-next-line require-yield -- intentional first-chunk error source
					return (async function* () {
						throw error
					})()
				}
				if (callIndex === 1) {
					// The first condense returns no summary (an empty model
					// response): the truncation fallback rewrites the history, and
					// no recent summary blocks the recovery condense from issuing.
					// The recovery tool build must run for this test to be valid; the
					// buildToolsState.calls assertion is its reachability check.
					return (async function* () {})()
				}
				return makeGatedStream("honors-abort", metadata?.abortSignal, pendingGate)
			})

			// Stop finishes during the recovery condense's tool build (call 3 of
			// buildNativeToolsArrayWithRestrictions: automatic condense, streaming
			// request, recovery), before its controller install: the drain cleared
			// the failed streaming request's controller, and the fresh one would
			// start un-aborted.
			buildToolsState.cancelOnCall = 3
			buildToolsState.onCancel = () => {
				task.cancelCurrentRequest()
				task.requestAbort(false)
			}

			const iterator = task.attemptApiRequest(0)
			await expect(
				withDeadline(
					iterator.next(),
					"attemptApiRequest never settled after a cancelled recovery construction",
				),
			).rejects.toThrow(/aborted during recovery condense construction/)

			// The automatic condense and the failed streaming request happened;
			// the recovery issued no summarization.
			expect(createMessageCalls).toHaveLength(2)
			// The recovery never starts the indicator: the abort lands before the post.
			expect(countPosted(mockProvider, "condenseTaskContextStarted")).toBe(1)
			// Reachability: the cancel fired inside the recovery's own tool build
			// (build 3), so the recovery path was entered and the re-check ran.
			expect(buildToolsState.calls).toBe(3)
			expect(task["currentRequestAbortController"]).toBeUndefined()
			releaseRecovery()
		})
	})

	describe("manual condense (condenseContext)", () => {
		it("cancel before the condense issues: no request", async () => {
			const { task, createMessageCalls, releaseCondense } = await makeCondenseTask("honors-abort")

			task.requestAbort(false)
			task.requestAbandon()

			await withDeadline(task.condenseContext(), "condenseContext never settled after a pre-cancel")

			expect(createMessageCalls).toStrictEqual([])
			releaseCondense()
		})

		it("cancel during the condense: the request carries a live signal and the drain stops it", async () => {
			const { task, createMessageCalls, overwriteSpy } = await makeCondenseTask("honors-abort")

			const settled = withDeadline(task.condenseContext(), "condenseContext never settled after cancel")
			await waitForCondenseIssued({ createMessageCalls })

			expect(createMessageCalls).toHaveLength(1)
			const signal = createMessageCalls[0]?.metadata?.abortSignal
			expect(signal).toBeDefined()
			expect(signal?.aborted).toBe(false)

			task.cancelCurrentRequest()
			task.requestAbort(false)
			expect(signal?.aborted).toBe(true)

			await settled

			// The cancelled condense never overwrites the history (pre-existing guard).
			expect(overwriteSpy).not.toHaveBeenCalled()
			expect(createMessageCalls).toHaveLength(1)
		})

		it("cancel during the condense (ignores-abort transport): the drain stops the request and the result is discarded", async () => {
			const { task, createMessageCalls, releaseCondense, overwriteSpy } = await makeCondenseTask("ignores-abort")

			const settled = withDeadline(task.condenseContext(), "condenseContext never settled after cancel")
			await waitForCondenseIssued({ createMessageCalls })

			expect(createMessageCalls).toHaveLength(1)
			const signal = createMessageCalls[0]?.metadata?.abortSignal
			expect(signal).toBeDefined()

			// The drain aborts the request even though the transport ignores it.
			task.cancelCurrentRequest()
			task.requestAbort(false)
			expect(signal?.aborted).toBe(true)

			// The server finishes the response anyway.
			releaseCondense()
			await settled

			// The cancelled condense never overwrites the history (pre-existing guard).
			expect(overwriteSpy).not.toHaveBeenCalled()
			expect(createMessageCalls).toHaveLength(1)
			expect(task["currentRequestAbortController"]).toBeUndefined()
		})

		it("completion on a live task: the condense-scoped signal is cleared after the request", async () => {
			const { task, createMessageCalls, releaseCondense } = await makeCondenseTask("ignores-abort")

			const settled = task.condenseContext()
			await waitForCondenseIssued({ createMessageCalls })

			const signal = createMessageCalls[0]?.metadata?.abortSignal
			expect(signal).toBeDefined()
			expect(signal?.aborted).toBe(false)

			releaseCondense()
			await settled

			// The real overwrite ran (storage writes are mocked): the history
			// carries the summary and the condensation tags, not just the call.
			expectCondensedHistory(task)
			// The condense-scoped controller does not linger: the next request
			// owns its own controller, and a late drain aborts nothing.
			expect(task["currentRequestAbortController"]).toBeUndefined()
		})
	})
})
