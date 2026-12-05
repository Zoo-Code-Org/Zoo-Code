// npx vitest run api/providers/__tests__/openai.cancellation.spec.ts

import { OpenAiHandler } from "../openai"
import { makeApiHandlerOptions, makeCreateMessageMetadata } from "../../../test-utils/api"
import { asyncStreamFrom } from "../../../test-utils/stream"
import { captureError } from "../../../test-utils/errors"
import type { ApiStreamChunk } from "../../transform/stream"

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}))

const mockCreate = vitest.fn()
const mockResponsesCreate = vitest.fn()

vitest.mock("openai", () => {
	const mockConstructor = vitest.fn()
	return {
		__esModule: true,
		APIUserAbortError: class extends Error {},
		default: mockConstructor.mockImplementation(function (options: { baseURL: string }) {
			// The Responses route reads this.client.responses.create and this.client.baseURL, so the
			// double carries both alongside the chat namespace the rows above use.
			return {
				baseURL: options.baseURL,
				chat: { completions: { create: mockCreate } },
				responses: { create: mockResponsesCreate },
			}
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

// The Responses route is opt-in: it posts to /responses, and its non-streaming completion reads
// response.output rather than choices.
const responsesApiHandler = () =>
	new OpenAiHandler(
		makeApiHandlerOptions({
			openAiApiKey: "test-api-key",
			openAiModelId: "my-responses-deployment",
			openAiBaseUrl: "https://gateway.corp.example/v1",
			openAiUseResponsesApi: true,
		}),
	)

const responsesCompletion = (text: string, status?: "completed" | "failed") => ({
	id: "test-responses-completion",
	...(status === undefined ? {} : { status }),
	...(status === "failed" ? { error: { message: "upstream exploded" } } : {}),
	output: [{ type: "message", content: [{ type: "output_text", text }] }],
})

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
function resolveAfterCallerCancels(controller: AbortController, value: unknown) {
	mockCreate.mockImplementationOnce(() => {
		if (controller.signal.aborted) {
			return Promise.resolve(value)
		}
		return new Promise((resolve) => {
			controller.signal.addEventListener("abort", () => resolve(value), { once: true })
		})
	})
}

const expectAbortContract = (failure: unknown) => {
	const error = failure as Error
	expect(error?.name, JSON.stringify(failure)).toBe("AbortError")
	expect(error.message.endsWith("request was aborted"), error.message).toBe(true)
}

describe("OpenAiHandler cancellation", () => {
	beforeEach(() => {
		mockCreate.mockReset()
		mockResponsesCreate.mockReset()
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

		const drainUntilCancelled = async (handler: OpenAiHandler, controller: AbortController) => {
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
			controller.abort()
			return { released, failure: await done }
		}

		it("discards the arrived text and tool calls when the caller cancelled in flight (standard OpenAI)", async () => {
			const controller = new AbortController()
			resolveAfterCallerCancels(controller, mixedToolCallResponse)

			const { released, failure } = await drainUntilCancelled(standardNonStreamingHandler(), controller)

			expect(released).toEqual([])
			expectAbortContract(failure)
		})

		it("discards the arrived text and tool calls when the caller cancelled in flight (O-series)", async () => {
			const controller = new AbortController()
			resolveAfterCallerCancels(controller, mixedToolCallResponse)

			const { released, failure } = await drainUntilCancelled(oSeriesHandler(false), controller)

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

	describe("non-streaming Responses: the signal is re-read before the answer is returned", () => {
		it("does not return a fulfilled Responses completion when the caller stopped before it was read", async () => {
			const controller = new AbortController()
			// The answer is fulfilled while the provider is still awaiting it, and the stop lands in the
			// same turn, ahead of the await resuming: the response object exists and only the provider
			// can decide what to do with it. The mocked SDK does not watch the signal, so nothing else
			// in this path can turn the arrival into the abort contract - without the post-response
			// check the prompt here resolves to "answer".
			let resolveAnswer: (value: unknown) => void = () => {}
			mockResponsesCreate.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveAnswer = resolve
					}),
			)

			const handler = responsesApiHandler()
			const answered = handler.completePrompt("prompt", { abortSignal: controller.signal })
			resolveAnswer(responsesCompletion("answer"))
			controller.abort()

			const failure = await captureError(answered)
			expectAbortContract(failure)
		})

		it("returns the Responses completion when it arrives and nothing stops the caller", async () => {
			mockResponsesCreate.mockResolvedValueOnce(responsesCompletion("answer"))
			const controller = new AbortController()

			await expect(
				responsesApiHandler().completePrompt("prompt", { abortSignal: controller.signal }),
			).resolves.toBe("answer")
			// The new check must stay silent for a caller that never stopped, and releasing the
			// request-local bridge must not abort the caller's own signal on the way out.
			expect(controller.signal.aborted).toBe(false)
		})

		it("returns a late Responses answer when the request deadline fired and the caller never stopped", async () => {
			// The request signal carries the deadline alongside the caller stop, so a check that read
			// it would cancel this answer even though the caller is still waiting for it. The deadline
			// is armed with 1 ms, and the row waits until the signal the request was handed reports
			// it before releasing the answer: the lateness is observed, not assumed.
			const controller = new AbortController()
			let requestSignal: AbortSignal | undefined
			let releaseAnswer: (value: unknown) => void = () => {}
			mockResponsesCreate.mockImplementationOnce((_body: unknown, options: { signal?: AbortSignal }) => {
				requestSignal = options.signal
				return new Promise((resolve) => {
					releaseAnswer = resolve
				})
			})

			const handler = responsesApiHandler()
			const answered = handler.completePrompt("prompt", { abortSignal: controller.signal, timeoutMs: 1 })
			await vitest.waitFor(() => expect(requestSignal?.aborted).toBe(true))
			releaseAnswer(responsesCompletion("answer"))

			await expect(answered).resolves.toBe("answer")
			expect(controller.signal.aborted).toBe(false)
		})

		it("keeps the failure the payload reported as the cause when the caller stopped in the same turn", async () => {
			const controller = new AbortController()
			mockResponsesCreate.mockResolvedValueOnce(responsesCompletion("answer", "failed"))

			const handler = responsesApiHandler()
			const answered = handler.completePrompt("prompt", { abortSignal: controller.signal })
			controller.abort()

			const failure = await captureError(answered)
			expectAbortContract(failure)
			// The stop discards the answer; it does not rewrite the verdict the payload carried, so
			// the failure the Responses API reported stays the cause. Moving the post-response check
			// ahead of the success assertion drops it, and this is where that ordering is pinned.
			const cause = failure.cause
			if (!(cause instanceof Error)) {
				throw new Error("expected the payload failure as the cause, got " + JSON.stringify(cause))
			}
			expect(cause.message).toContain("Responses API response failed: upstream exploded")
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
			it("stops before the second tool call when the caller cancels after the first one", async () => {
				mockCreate.mockImplementationOnce(async () => twoToolCalls)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 1)

				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
				])
				expectAbortContract(failure)
			})

			it("stops before the text that follows the last tool call", async () => {
				mockCreate.mockImplementationOnce(async () => oneToolCall)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 1)

				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
				])
				expectAbortContract(failure)
			})

			it("stops before the usage event that follows the text", async () => {
				mockCreate.mockImplementationOnce(async () => oneToolCall)

				const { released, failure } = await cancelAfterEvents(makeHandler(), 2)

				expect(released).toEqual([
					{ type: "tool_call", id: "call_1", name: "test_tool_0", arguments: '{"arg":0}' },
					{ type: "text", text: "answer" },
				])
				expectAbortContract(failure)
			})
		})
	})
})
