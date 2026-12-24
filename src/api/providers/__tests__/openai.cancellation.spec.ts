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
			it("stops before the second tool call but still emits the usage", async () => {
				mockCreate.mockImplementationOnce(async () => twoToolCalls)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 1)

				// The usage frame is emitted before the cancellation propagates, so the tokens
				// already consumed stay in the task's accounting; the second tool call does not.
				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
				])
				expectAbortContract(failure)
			})

			it("stops before the text but still emits the usage", async () => {
				mockCreate.mockImplementationOnce(async () => oneToolCall)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 1)

				// The usage frame is emitted before the cancellation propagates, so the tokens
				// already consumed stay in the task's accounting; no content follows it.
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

	describe("a terminal HTTP status wins the creation race over cancellation", () => {
		// The SDK request can fail with a terminal status while the caller is stopping: the
		// creation race would otherwise surface the abort and lose the status. The terminal
		// probe rethrows it so the task sees the real failure instead of a cancellation.
		it.each([
			{ label: "standard streaming", makeHandler: standardHandler },
			{ label: "standard non-streaming", makeHandler: standardNonStreamingHandler },
			{ label: "O-series streaming", makeHandler: () => oSeriesHandler(true) },
			{ label: "O-series non-streaming", makeHandler: () => oSeriesHandler(false) },
		])("$label surfaces the terminal status instead of the abort", async ({ makeHandler }) => {
			mockCreate.mockImplementationOnce(() =>
				Promise.reject(Object.assign(new Error("401 Unauthorized"), { status: 401 })),
			)
			const controller = new AbortController()
			const released: ApiStreamChunk[] = []
			const draining = (async () => {
				try {
					for await (const event of makeHandler().createMessage(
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
			controller.abort()
			const failure = await draining

			// The request rejects before the first frame, so nothing is released to the caller.
			expect(released).toEqual([])
			const error = failure as Error & { status?: number }
			expect(error.status).toBe(401)
			expect(error.name).not.toBe("AbortError")
			// The terminal status is wrapped once: the caller sees the provider prefix and the
			// top-level status, not the raw SDK error.
			expect(error.message).toBe("OpenAI completion error: 401 Unauthorized")
		})
	})
})
