// npx vitest run core/task/__tests__/Task.condense-cancellation.spec.ts
//
// Invariant sentences (docs/architecture/tla/CondenseCancellation.tla):
// NoUnwiredCondense  - every condense request a task issues carries a live
//                      abort signal that cancelCurrentRequest can abort.
// NoApplyAfterAbort  - a condense that settles on a cancelled task has its
//                      result discarded: the history is never overwritten.
// NoCompleteAfterAbort - the cancellation drain stops a running condense.
// The cases sweep every interleaving of cancellation against the condense
// request on both entry points (manual condenseContext and the automatic
// condense inside attemptApiRequest), with a transport that honours the
// abort signal and one that ignores it (a server that finishes the response
// after the client walked away).

import * as os from "os"
import * as path from "path"

import type { GlobalState, ModelInfo, ProviderSettings } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import { TelemetryService } from "@roo-code/telemetry"
import type { ClineProvider } from "../../webview/ClineProvider"

import { Task } from "../Task"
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

	const overwriteSpy = vi.spyOn(task, "overwriteApiConversationHistory").mockResolvedValue(undefined)
	task.apiConversationHistory = makeOverflowingHistory()

	return {
		task,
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

describe("Task condense cancellation", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockSaveTaskMessages.mockResolvedValue(undefined)
		mockSaveApiMessages.mockResolvedValue(undefined)

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}
	})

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
				const { task, createMessageCalls, releaseCondense, overwriteSpy } = await makeCondenseTask(behavior)

				const iterator = task.attemptApiRequest(0)
				const settled = withDeadline(iterator.next(), "attemptApiRequest never settled after cancel")
				await waitForCondenseIssued({ createMessageCalls })

				// NoUnwiredCondense: the request the transport received carries a
				// signal, and that signal is still live at issue time.
				expect(createMessageCalls).toHaveLength(1)
				const signal = createMessageCalls[0]?.metadata?.abortSignal
				expect(signal).toBeDefined()
				expect(signal?.aborted).toBe(false)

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
				// No condense-scoped controller lingers after the failed turn.
				expect(task["currentRequestAbortController"]).toBeUndefined()
			},
		)

		it("condense completes on an uncancelled task: result is applied (control)", async () => {
			const { task, createMessageCalls, releaseCondense, overwriteSpy } = await makeCondenseTask("ignores-abort")

			const iterator = task.attemptApiRequest(0)
			const settled = withDeadline(
				iterator.next(),
				"attemptApiRequest never yielded after the condense completed",
			)
			await waitForCondenseIssued({ createMessageCalls })
			expect(createMessageCalls[0]?.metadata?.abortSignal).toBeDefined()

			releaseCondense()
			await settled

			expect(overwriteSpy).toHaveBeenCalled()
		})

		it("recovery condense after a context-window failure: cancel stops the recovery request and discards its result", async () => {
			const { task, createMessageCalls, overwriteSpy, setStreamFactory } = await makeCondenseTask("honors-abort")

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
					return makeGatedStream("ignores-abort", metadata?.abortSignal, Promise.resolve())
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

			task.cancelCurrentRequest()
			task.requestAbort(false)
			expect(recoverySignal?.aborted).toBe(true)

			releaseRecovery()

			await expect(settled).rejects.toThrow(/aborted during context management/)
			// Call 1's condense applied its result before the cancel; the recovery
			// condense's result must not reach the history on top of it.
			expect(overwriteSpy).toHaveBeenCalledTimes(1)
			expect(task["currentRequestAbortController"]).toBeUndefined()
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
			const { task, createMessageCalls, releaseCondense, overwriteSpy } = await makeCondenseTask("ignores-abort")

			const settled = task.condenseContext()
			await waitForCondenseIssued({ createMessageCalls })

			const signal = createMessageCalls[0]?.metadata?.abortSignal
			expect(signal).toBeDefined()
			expect(signal?.aborted).toBe(false)

			releaseCondense()
			await settled

			expect(overwriteSpy).toHaveBeenCalled()
			// The condense-scoped controller does not linger: the next request
			// owns its own controller, and a late drain aborts nothing.
			expect(task["currentRequestAbortController"]).toBeUndefined()
		})
	})
})
