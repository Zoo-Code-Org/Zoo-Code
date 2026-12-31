// npx vitest run api/providers/__tests__/openai.cancellation.spec.ts

import { OpenAiHandler } from "../openai"
import { makeApiHandlerOptions, makeCreateMessageMetadata } from "../../../test-utils/api"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { ApiStreamChunk } from "../../transform/stream"

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}))

const mockCreate = vitest.fn()

vitest.mock("openai", () => {
	const mockConstructor = vitest.fn()
	return {
		__esModule: true,
		APIConnectionTimeoutError: class extends Error {},
		APIUserAbortError: class extends Error {},
		default: mockConstructor.mockImplementation(function () {
			return { chat: { completions: { create: mockCreate } } }
		}),
	}
})

const standardHandler = () =>
	new OpenAiHandler(
		makeApiHandlerOptions({
			openAiApiKey: "test-api-key",
			openAiModelId: "gpt-4",
			openAiBaseUrl: "https://api.openai.com/v1",
		}),
	)

// The O-series dispatch is a model-id check in createMessage, so the same construct is reached
// through an o3 model id on the same handler class.
const oSeriesHandler = (streamingEnabled = true) =>
	new OpenAiHandler(
		makeApiHandlerOptions({
			openAiApiKey: "test-api-key",
			openAiModelId: "o3-mini",
			openAiBaseUrl: "https://api.openai.com/v1",
			openAiStreamingEnabled: streamingEnabled,
		}),
	)

const standardNonStreamingHandler = () =>
	new OpenAiHandler(
		makeApiHandlerOptions({
			openAiApiKey: "test-api-key",
			openAiModelId: "gpt-4",
			openAiBaseUrl: "https://api.openai.com/v1",
			openAiStreamingEnabled: false,
		}),
	)

const toolCall = (index: number, id: string) => ({
	index,
	id,
	type: "function",
	function: { name: "test_tool_" + String(index), arguments: '{"arg":' + String(index) + "}" },
})

const usageFixture = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }

const nonStreamingResponse = (message: Record<string, unknown>) => ({
	id: "test-completion",
	choices: [{ message: { role: "assistant", refusal: null, ...message }, finish_reason: "stop", index: 0 }],
	usage: usageFixture,
})

/**
 * Consume a stream lazily, cancel the caller the moment its first event arrives, and record
 * every event that still reaches the caller afterwards. The assertions ask the question the row
 * asks - the complete subsequent event array must be empty - rather than checking only the
 * events the provider happens to drop.
 */
async function cancelAtFirstEvent(handler: OpenAiHandler): Promise<{
	preAbort: ApiStreamChunk[]
	postAbort: ApiStreamChunk[]
	failure: unknown
}> {
	const controller = new AbortController()
	const preAbort: ApiStreamChunk[] = []
	const postAbort: ApiStreamChunk[] = []
	const consuming = (async () => {
		try {
			for await (const event of handler.createMessage(
				"system prompt",
				[],
				makeCreateMessageMetadata({ abortSignal: controller.signal }),
			)) {
				if (preAbort.length === 0) {
					preAbort.push(event)
					controller.abort()
					continue
				}
				postAbort.push(event)
			}
			return null
		} catch (error) {
			return error
		}
	})()
	return { preAbort, postAbort, failure: await consuming }
}

/**
 * Resolve the mocked request only once the caller has cancelled: the arrived answer exists, and
 * the provider is the one that has to decide what to do with it.
 */
function resolveAfterCallerCancels(controller: AbortController, value: unknown): Promise<void> {
	let markStarted = () => {}
	const started = new Promise<void>((resolve) => {
		markStarted = resolve
	})
	mockCreate.mockImplementationOnce(() => {
		// Signal that the request actually started: drainUntilCancelled waits on this before
		// cancelling, so the row cannot pass vacuously when the request never began.
		markStarted()
		if (controller.signal.aborted) {
			return Promise.resolve(value)
		}
		return new Promise((resolve) => {
			controller.signal.addEventListener("abort", () => resolve(value), { once: true })
		})
	})
	return started
}

const expectAbortContract = (failure: unknown) => {
	const error = failure as Error
	expect(error?.name, JSON.stringify(failure)).toBe("AbortError")
	expect(error.message.endsWith("request was aborted"), error.message).toBe(true)
}

describe("OpenAiHandler cancellation", () => {
	beforeEach(() => {
		mockCreate.mockReset()
	})

	describe("streaming: no events after the caller cancels", () => {
		it("releases nothing left in a chunk that mixed reasoning, content and tool calls (standard OpenAI)", async () => {
			// One chunk carries every event class at once: reasoning, content, two tool-call
			// partials and the finish_reason that would finalize them. A cancellation landing after
			// the first event must stop the rest instead of draining the chunk.
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									reasoning_content: "thinking",
									content: "tail",
									tool_calls: [toolCall(0, "call_1"), toolCall(1, "call_2")],
								},
								finish_reason: "tool_calls",
								index: 0,
							},
						],
					},
				]),
			)

			const { preAbort, postAbort, failure } = await cancelAtFirstEvent(standardHandler())

			// The reasoning event is what the cancellation lands on: with it dropped, the helper would
			// cancel after the text event instead and this row would stop pinning the transition.
			expect(preAbort).toEqual([{ type: "reasoning", text: "thinking" }])
			expect(postAbort).toEqual([])
			expectAbortContract(failure)
		})

		it("releases nothing left in a chunk that mixed content and tool calls (O-series)", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: { content: "tail", tool_calls: [toolCall(0, "call_1"), toolCall(1, "call_2")] },
								finish_reason: "tool_calls",
								index: 0,
							},
						],
					},
				]),
			)

			const { preAbort, postAbort, failure } = await cancelAtFirstEvent(oSeriesHandler())

			expect(preAbort).toEqual([{ type: "text", text: "tail" }])
			expect(postAbort).toEqual([])
			expectAbortContract(failure)
		})
	})

	describe("non-streaming: the signal is re-read after the response arrives", () => {
		const mixedToolCallResponse = nonStreamingResponse({
			content: "answer",
			tool_calls: [toolCall(0, "call_1")],
		})

		const drainUntilCancelled = async (
			handler: OpenAiHandler,
			controller: AbortController,
			started: Promise<void>,
		) => {
			const released: ApiStreamChunk[] = []
			const done = (async () => {
				try {
					for await (const event of handler.createMessage(
						"system prompt",
						[],
						makeCreateMessageMetadata({ abortSignal: controller.signal }),
					)) {
						released.push(event)
					}
					return null
				} catch (error) {
					return error
				}
			})()
			// The request must actually be in flight before the cancel lands: aborting before the
			// mock's request starts would resolve it immediately and pass the row vacuously.
			await started
			expect(released).toEqual([])
			controller.abort()
			return { released, failure: await done }
		}

		it("discards the arrived text and tool calls when the caller cancelled in flight (standard OpenAI)", async () => {
			const controller = new AbortController()
			const started = resolveAfterCallerCancels(controller, mixedToolCallResponse)

			const { released, failure } = await drainUntilCancelled(standardNonStreamingHandler(), controller, started)

			expect(released).toEqual([])
			expectAbortContract(failure)
		})

		it("discards the arrived text and tool calls when the caller cancelled in flight (O-series)", async () => {
			const controller = new AbortController()
			const started = resolveAfterCallerCancels(controller, mixedToolCallResponse)

			const { released, failure } = await drainUntilCancelled(oSeriesHandler(false), controller, started)

			expect(released).toEqual([])
			expectAbortContract(failure)
		})

		it("does not report a completed prompt when the caller cancelled while the answer was in flight", async () => {
			const controller = new AbortController()
			// The answer is resolved first and the stop is queued behind it: the answer wins the request
			// race, so only the post-response signal check can keep it from being reported as completed.
			mockCreate.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveAnswer = resolve
					}),
			)
			let resolveAnswer: (value: unknown) => void = () => {}

			const handler = standardNonStreamingHandler()
			const answered = handler.completePrompt("prompt", { abortSignal: controller.signal })
			resolveAnswer(nonStreamingResponse({ content: "answer" }))
			queueMicrotask(() => controller.abort())
			const failure = await answered.then(
				(): unknown => null,
				(error: unknown) => error,
			)

			expectAbortContract(failure)
		})
	})

	describe("non-streaming: the signal is re-read between content yields", () => {
		// A yield suspends the generator, so a cancellation can land between two pieces of one arrived
		// response. Each case cancels after a given number of events and then asks which events still
		// reach the caller.
		const cancelAfterEvents = async (handler: OpenAiHandler, pulls: number) => {
			const controller = new AbortController()
			const released: ApiStreamChunk[] = []
			const draining = (async () => {
				try {
					for await (const event of handler.createMessage(
						"system prompt",
						[],
						makeCreateMessageMetadata({ abortSignal: controller.signal }),
					)) {
						released.push(event)
						if (released.length === pulls) {
							controller.abort()
						}
					}
					return null
				} catch (error) {
					return error
				}
			})()
			return { released, failure: await draining }
		}

		const twoToolCalls = nonStreamingResponse({
			content: "answer",
			tool_calls: [toolCall(0, "call_1"), toolCall(1, "call_2")],
		})
		const oneToolCall = nonStreamingResponse({ content: "answer", tool_calls: [toolCall(0, "call_1")] })

		// openai.ts carries the non-streaming body twice: the standard dispatch and the O-series
		// dispatch, so both are checked.
		describe.each([
			{ label: "standard OpenAI", makeHandler: standardNonStreamingHandler },
			{ label: "O-series", makeHandler: () => oSeriesHandler(false) },
		])("$label", ({ makeHandler }) => {
			it("stops before the second tool call and still emits usage when the caller cancels after the first one", async () => {
				mockCreate.mockImplementationOnce(async () => twoToolCalls)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 1)

				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
				])
				expectAbortContract(failure)
			})

			it("stops before the text that follows the last tool call and still emits usage", async () => {
				mockCreate.mockImplementationOnce(async () => oneToolCall)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 1)

				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
				])
				expectAbortContract(failure)
			})

			it("emits the usage event that follows the text, then raises the abort contract", async () => {
				mockCreate.mockImplementationOnce(async () => oneToolCall)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 2)

				// The usage frame is emitted before the cancellation propagates, so the tokens
				// already consumed stay in the task's accounting; no content follows it.
				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
					{ type: "text", text: "answer" },
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
				])
				expectAbortContract(failure)
			})
		})
	})

	describe("pending create: caller abort settles without waiting for the SDK", () => {
		const raceCreate = async (start: (signal: AbortSignal) => Promise<unknown>, controller: AbortController) => {
			let markStarted = () => {}
			const started = new Promise<void>((resolve) => {
				markStarted = resolve
			})
			let releaseCreate = () => {}
			const pendingCreate = new Promise<never>((resolve) => {
				releaseCreate = () => resolve(undefined as never)
			})
			mockCreate.mockImplementationOnce(() => {
				markStarted()
				// Ignore the signal on purpose (simulates the SDK sleeping during a retry backoff).
				return pendingCreate
			})

			const pending = start(controller.signal)
			let settled = false
			let outcome: unknown
			void pending.then(
				() => {
					settled = true
					outcome = "resolved"
				},
				(error: unknown) => {
					settled = true
					outcome = error
				},
			)
			try {
				await started
				controller.abort()
				await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250, interval: 10 })
				expectAbortContract(outcome)
			} finally {
				releaseCreate()
				await pending.catch(() => {})
			}
		}

		it.each([
			{ label: "standard streaming", makeHandler: standardHandler },
			{ label: "standard non-streaming", makeHandler: standardNonStreamingHandler },
			{ label: "O-series streaming", makeHandler: () => oSeriesHandler(true) },
			{ label: "O-series non-streaming", makeHandler: () => oSeriesHandler(false) },
		])("settles createMessage next() with AbortError on $label", async ({ makeHandler }) => {
			const controller = new AbortController()
			await raceCreate(
				(signal) =>
					makeHandler()
						.createMessage("system prompt", [], makeCreateMessageMetadata({ abortSignal: signal }))
						.next(),
				controller,
			)
		})

		it("settles completePrompt (Chat Completions) with AbortError while create is pending", async () => {
			const controller = new AbortController()
			await raceCreate(
				(signal) => standardNonStreamingHandler().completePrompt("prompt", { abortSignal: signal }),
				controller,
			)
		})
	})

	describe("bridge listener cleanup", () => {
		const createMessageRoutes = [
			{ label: "standard streaming", streaming: true, makeHandler: standardHandler },
			{ label: "standard non-streaming", streaming: false, makeHandler: standardNonStreamingHandler },
			{ label: "O-series streaming", streaming: true, makeHandler: () => oSeriesHandler(true) },
			{ label: "O-series non-streaming", streaming: false, makeHandler: () => oSeriesHandler(false) },
		]

		const exits = ["success", "create error", "early return"] as const

		describe.each(createMessageRoutes)("$label", ({ streaming, makeHandler }) => {
			it.each(exits)("detaches the exact caller abort listener after %s", async (exit) => {
				const controller = new AbortController()
				const add = vi.spyOn(controller.signal, "addEventListener")
				const remove = vi.spyOn(controller.signal, "removeEventListener")

				if (exit === "create error") {
					mockCreate.mockRejectedValueOnce(new Error("boom"))
				} else if (streaming) {
					mockCreate.mockImplementationOnce(() =>
						asyncStreamFrom([
							{ choices: [{ delta: { content: "first" }, index: 0 }] },
							{ choices: [{ delta: { content: "second" }, index: 0 }] },
						]),
					)
				} else {
					mockCreate.mockResolvedValueOnce(
						nonStreamingResponse({ content: "answer", tool_calls: [toolCall(0, "call_1")] }),
					)
				}

				const generator = makeHandler().createMessage(
					"system prompt",
					[],
					makeCreateMessageMetadata({ abortSignal: controller.signal }),
				)

				if (exit === "early return") {
					await generator.next()
					await generator.return(undefined)
				} else if (exit === "success") {
					while (!(await generator.next()).done) {
						// consume
					}
				} else {
					await expect(async () => {
						while (!(await generator.next()).done) {
							// consume
						}
					}).rejects.toThrow()
				}

				// createMessage bridges the caller signal once; the race attaches to bridge.signal.
				expect(add).toHaveBeenCalledOnce()
				expect(remove).toHaveBeenCalledOnce()
				expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1])
			})

			if (streaming) {
				it("detaches the exact caller abort listener after an iteration error", async () => {
					const controller = new AbortController()
					const add = vi.spyOn(controller.signal, "addEventListener")
					const remove = vi.spyOn(controller.signal, "removeEventListener")

					mockCreate.mockImplementationOnce(async function* () {
						yield { choices: [{ delta: { content: "partial" }, index: 0 }] }
						throw new Error("stream broke")
					})

					const generator = makeHandler().createMessage(
						"system prompt",
						[],
						makeCreateMessageMetadata({ abortSignal: controller.signal }),
					)
					await expect(async () => {
						while (!(await generator.next()).done) {
							// consume
						}
					}).rejects.toThrow()

					expect(add).toHaveBeenCalledOnce()
					expect(remove).toHaveBeenCalledOnce()
					expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1])
				})
			}
		})

		it.each(["success", "create error"] as const)(
			"detaches the exact caller abort listener from completePrompt after %s",
			async (exit) => {
				const controller = new AbortController()
				const add = vi.spyOn(controller.signal, "addEventListener")
				const remove = vi.spyOn(controller.signal, "removeEventListener")

				if (exit === "create error") {
					mockCreate.mockRejectedValueOnce(new Error("boom"))
					await expect(
						standardNonStreamingHandler().completePrompt("prompt", { abortSignal: controller.signal }),
					).rejects.toThrow()
				} else {
					mockCreate.mockResolvedValueOnce(nonStreamingResponse({ content: "answer" }))
					await standardNonStreamingHandler().completePrompt("prompt", { abortSignal: controller.signal })
				}

				// Both bridgeExternalAbortSignal and settleOnAbort subscribe to requestSignal
				// (which is controller.signal when no timeoutMs is set), and both must detach.
				const added = add.mock.calls.filter(([event]) => event === "abort").map(([, listener]) => listener)
				const removed = remove.mock.calls.filter(([event]) => event === "abort").map(([, listener]) => listener)
				expect(added).toHaveLength(2)
				expect(removed).toHaveLength(2)
				expect(new Set(removed)).toEqual(new Set(added))
			},
		)
	})
})
