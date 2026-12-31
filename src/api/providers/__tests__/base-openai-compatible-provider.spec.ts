// npx vitest run api/providers/__tests__/base-openai-compatible-provider.spec.ts

import { Anthropic } from "@anthropic-ai/sdk"
import { APIUserAbortError } from "openai"

import { type ModelInfo, openAiModelInfoSaneDefaults } from "@roo-code/types"

import { BaseOpenAiCompatibleProvider } from "../base-openai-compatible-provider"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"
import { captureError } from "../../../test-utils/errors"
import { MAX_TIMEOUT_MS } from "../utils/abort-signal"

// Create mock functions
const mockCreate = vi.fn()

// Mock OpenAI module
vi.mock("openai", () => ({
	// Named exports consumed by the provider for abort- and timeout-error normalization
	APIConnectionTimeoutError: class extends Error {},
	APIUserAbortError: class extends Error {
		// Faithful to the SDK class: the real error carries the abort message, and the
		// timeout classification in handleOpenAIRequestError keys off it.
		constructor(message = "Request was aborted.") {
			super(message)
		}
	},
	default: vi.fn(function () {
		return {
			chat: {
				completions: {
					create: mockCreate,
				},
			},
		}
	}),
}))

const TEST_MODEL_INFO: ModelInfo = {
	maxTokens: 4096,
	contextWindow: 128000,
	supportsImages: false,
	supportsPromptCache: false,
	inputPrice: 0.5,
	outputPrice: 1.5,
}

// Create a concrete test implementation of the abstract base class
class TestOpenAiCompatibleProvider extends BaseOpenAiCompatibleProvider<"test-model"> {
	constructor(apiKey: string, options?: { apiModelId?: string; modelMaxTokens?: number }) {
		const testModels: Record<"test-model", ModelInfo> = {
			"test-model": TEST_MODEL_INFO,
		}

		super({
			providerName: "TestProvider",
			baseURL: "https://test.example.com/v1",
			defaultProviderModelId: "test-model",
			providerModels: testModels,
			apiKey,
			...options,
		})
	}
}

describe("BaseOpenAiCompatibleProvider", () => {
	let handler: TestOpenAiCompatibleProvider

	beforeEach(() => {
		clearAllMocks()
		handler = new TestOpenAiCompatibleProvider("test-api-key")
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	describe("TagMatcher reasoning tags", () => {
		it("should handle reasoning tags (<think>) from stream", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "<think>Let me think" } }] },
					{ choices: [{ delta: { content: " about this</think>" } }] },
					{ choices: [{ delta: { content: "The answer is 42" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// TagMatcher yields chunks as they're processed
			expect(chunks).toEqual([
				{ type: "reasoning", text: "Let me think" },
				{ type: "reasoning", text: " about this" },
				{ type: "text", text: "The answer is 42" },
			])
		})

		it("should handle reasoning tags (<thought>) from stream", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "<thought>Deep thought" } }] },
					{ choices: [{ delta: { content: " here</thought>" } }] },
					{ choices: [{ delta: { content: "Result: 42" } }] },
				]),
			)
			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)
			expect(chunks).toEqual([
				{ type: "reasoning", text: "Deep thought" },
				{ type: "reasoning", text: " here" },
				{ type: "text", text: "Result: 42" },
			])
		})

		it("should not close <think> tag with </thought> tag", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "<think>Thinking" } }] },
					{ choices: [{ delta: { content: " but closing with wrong tag</thought>" } }] },
					{ choices: [{ delta: { content: " still thinking" } }] },
				]),
			)
			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)
			// The </thought> tag should be treated as text since it doesn't match the active <think> tag
			expect(chunks).toEqual([
				{ type: "reasoning", text: "Thinking" },
				{ type: "reasoning", text: " but closing with wrong tag</thought>" },
				{ type: "reasoning", text: " still thinking" },
			])
		})

		it("should handle complete <think> tag in a single chunk", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "Regular text before " } }] },
					{ choices: [{ delta: { content: "<think>Complete thought</think>" } }] },
					{ choices: [{ delta: { content: " regular text after" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// When a complete tag arrives in one chunk, TagMatcher may not parse it
			// This test documents the actual behavior
			expect(chunks.length).toBeGreaterThan(0)
			expect(chunks[0]).toEqual({ type: "text", text: "Regular text before " })
		})

		it("should handle incomplete <think> tag at end of stream", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([{ choices: [{ delta: { content: "<think>Incomplete thought" } }] }]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// TagMatcher should flush incomplete reasoning content on stream end
			expect(chunks).toContainEqual({ type: "reasoning", text: "Incomplete thought" })
		})

		it("should handle text without any <think> tags", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "Just regular text" } }] },
					{ choices: [{ delta: { content: " without reasoning" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			expect(chunks).toEqual([
				{ type: "text", text: "Just regular text" },
				{ type: "text", text: " without reasoning" },
			])
		})

		it("should handle <think> tags that start at beginning of stream", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "<think>reasoning" } }] },
					{ choices: [{ delta: { content: " content</think>" } }] },
					{ choices: [{ delta: { content: " normal text" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			expect(chunks).toEqual([
				{ type: "reasoning", text: "reasoning" },
				{ type: "reasoning", text: " content" },
				{ type: "text", text: " normal text" },
			])
		})
	})

	describe("reasoning_content field", () => {
		it("should preserve whitespace-only reasoning_content so streamed boundaries survive concatenation", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { reasoning_content: "\n" } }] },
					{ choices: [{ delta: { reasoning_content: "   " } }] },
					{ choices: [{ delta: { reasoning_content: "\t\n  " } }] },
					{ choices: [{ delta: { content: "Regular content" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			expect(chunks).toEqual([
				{ type: "reasoning", text: "\n" },
				{ type: "reasoning", text: "   " },
				{ type: "reasoning", text: "\t\n  " },
				{ type: "text", text: "Regular content" },
			])
		})

		it("should yield non-empty reasoning_content", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{ choices: [{ delta: { reasoning_content: "Thinking step 1" } }] },
					{ choices: [{ delta: { reasoning_content: "\n" } }] },
					{ choices: [{ delta: { reasoning_content: "Thinking step 2" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			expect(chunks).toEqual([
				{ type: "reasoning", text: "Thinking step 1" },
				{ type: "reasoning", text: "\n" },
				{ type: "reasoning", text: "Thinking step 2" },
			])
		})

		it("should handle reasoning_content with leading/trailing whitespace", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([{ choices: [{ delta: { reasoning_content: "  content with spaces  " } }] }]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// Should yield reasoning with spaces (only pure whitespace is filtered)
			expect(chunks).toEqual([{ type: "reasoning", text: "  content with spaces  " }])
		})

		it("should yield reasoning chunks BEFORE text chunks when both are present in the exact same delta", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { reasoning_content: "thinking...", content: "answer" } }],
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			const contentChunks = chunks.filter((c) => c.type === "reasoning" || c.type === "text")
			expect(contentChunks).toEqual([
				{ type: "reasoning", text: "thinking..." },
				{ type: "text", text: "answer" },
			])
		})
	})

	describe("Basic functionality", () => {
		it("should create stream with correct parameters", async () => {
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const systemPrompt = "Test system prompt"
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Test message" }]

			const messageGenerator = handler.createMessage(systemPrompt, messages)
			await messageGenerator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "test-model",
					temperature: 0,
					messages: expect.arrayContaining([{ role: "system", content: systemPrompt }]),
					stream: true,
					stream_options: { include_usage: true },
				}),
				undefined,
			)
		})

		it("should yield usage data from stream", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 100, completion_tokens: 50 },
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const firstChunk = await stream.next()

			expect(firstChunk.done).toBe(false)
			expect(firstChunk.value).toMatchObject({ type: "usage", inputTokens: 100, outputTokens: 50 })
		})

		it("should keep the last usage when a later chunk carries none", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 10, completion_tokens: 5 },
					},
					{ choices: [{ delta: { content: "tail" } }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// The recorded usage is only replaced by a chunk that actually carries
			// usage; a later usage-less chunk must not wipe out the metrics.
			const usageChunks = chunks.filter((chunk) => chunk.type === "usage")
			expect(usageChunks).toHaveLength(1)
			expect(usageChunks[0]).toMatchObject({ type: "usage", inputTokens: 10, outputTokens: 5 })
		})
	})

	describe("stream chunk shape edge cases", () => {
		it("should surface the choices access as the failure site for a null chunk", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([null, { choices: [{ delta: { content: "after" } }] }]),
			)

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			// A null chunk passes the base_resp guard (typeof null is "object" but
			// the !== null check short-circuits) and only fails at the first choices
			// access; pinning the message proves the guard is evaluated first.
			expect(result.name).toBe("Error")
			expect(result.message).toBe(
				"TestProvider completion error: Cannot read properties of null (reading 'choices')",
			)
		})

		it("should continue streaming content after a primitive chunk", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom(["unexpected-chunk", { choices: [{ delta: { content: "after" } }] }]),
			)

			const chunks = await collectStream(handler.createMessage("system prompt", []))

			// A primitive chunk fails the base_resp guard's object check and its
			// property reads short-circuit through optional chaining, so the stream
			// must carry on with the next real chunk.
			expect(chunks).toEqual([{ type: "text", text: "after" }])
		})

		it("should skip an empty choices array without crashing the delta reads", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([{ choices: [] }, { choices: [{ delta: { content: "after" } }] }]),
			)

			const chunks = await collectStream(handler.createMessage("system prompt", []))

			// With no first choice, delta and finish_reason resolve to undefined;
			// the optional chaining must keep the iteration alive for the next chunk.
			expect(chunks).toEqual([{ type: "text", text: "after" }])
		})
	})

	describe("abort signal wiring", () => {
		it("should bridge the metadata abort signal into the client request", async () => {
			const controller = new AbortController()
			let markRequestSent: (() => void) | undefined
			const requestSent = new Promise<void>((resolve) => {
				markRequestSent = resolve
			})
			mockCreate.mockImplementationOnce(() => {
				markRequestSent?.()
				// Keep the request in flight so the cancellation lands while it is pending.
				return new Promise<never>(() => {})
			})
			const stream = handler.createMessage("system prompt", [], {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			const iteration = stream.next()
			void iteration.catch(() => {})
			await requestSent
			const requestOptions = mockCreate.mock.calls[0]?.[1]
			const sdkSignal = requestOptions?.signal
			// Assertion a: the SDK receives a request-owned signal, not the caller signal.
			// The parent hands the SDK the caller signal directly, so this fails there.
			expect(sdkSignal).toBeInstanceOf(AbortSignal)
			expect(sdkSignal).not.toBe(controller.signal)
			// Assertion b: aborting the caller while the request is pending aborts the SDK
			// signal. The parent passes this too, so it pins the contract, not the fix.
			controller.abort()
			expect(sdkSignal?.aborted).toBe(true)
		})

		it("should reject a pending createMessage create() with AbortError when the caller aborts", async () => {
			const controller = new AbortController()
			let markRequestSent: (() => void) | undefined
			const requestSent = new Promise<void>((resolve) => {
				markRequestSent = resolve
			})
			let releaseCreate = () => {}
			const pendingCreate = new Promise<never>((resolve) => {
				// Released in finally so a failing assertion never leaves a dangling promise.
				releaseCreate = () => resolve(undefined as never)
			})
			mockCreate.mockImplementationOnce(() => {
				markRequestSent?.()
				// Ignore the signal on purpose (simulates the SDK sleeping during a retry backoff).
				return pendingCreate
			})

			const generator = handler.createMessage("system prompt", [], {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			const iteration = generator.next()
			let settled = false
			let outcome: unknown
			void iteration.then(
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
				await requestSent
				controller.abort()
				await vi.waitFor(() => expect(settled).toBe(true), { timeout: 250, interval: 10 })
				expect(outcome).toBeInstanceOf(Error)
				expect((outcome as Error).name).toBe("AbortError")
				expect((outcome as Error).message).toBe("The TestProvider request was aborted")
			} finally {
				releaseCreate()
				await iteration.catch(() => {})
			}
		})

		it.each(["success", "create error", "iteration error", "early return"] as const)(
			"should detach the exact caller abort listener from createMessage after %s",
			async (exit) => {
				const controller = new AbortController()
				const add = vi.spyOn(controller.signal, "addEventListener")
				const remove = vi.spyOn(controller.signal, "removeEventListener")

				if (exit === "create error") {
					mockCreate.mockRejectedValueOnce(new Error("boom"))
				} else if (exit === "iteration error") {
					mockCreate.mockImplementationOnce(async function* () {
						yield { choices: [{ delta: { content: "partial" } }] }
						throw new Error("stream broke")
					})
				} else {
					mockCreate.mockImplementationOnce(() =>
						asyncStreamFrom([
							{ choices: [{ delta: { content: "first" } }] },
							{ choices: [{ delta: { content: "second" } }] },
						]),
					)
				}

				const generator = handler.createMessage("system prompt", [], {
					taskId: "test-task",
					abortSignal: controller.signal,
				})

				if (exit === "early return") {
					await generator.next()
					await generator.return(undefined)
				} else if (exit === "success") {
					await collectStream(generator)
				} else {
					await expect(collectStream(generator)).rejects.toThrow()
				}

				expect(add).toHaveBeenCalledOnce()
				expect(remove).toHaveBeenCalledOnce()
				expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1])
			},
		)

		it("should reject before issuing any request when the abort signal is already aborted", async () => {
			const controller = new AbortController()
			controller.abort()

			await expect(async () => {
				for await (const _ of handler.createMessage("system prompt", [], {
					taskId: "test-task",
					abortSignal: controller.signal,
				})) {
					// consume
				}
			}).rejects.toMatchObject({ name: "AbortError", message: "This operation was aborted" })
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("should normalize the SDK APIUserAbortError from the stream path into the abort contract", async () => {
			mockCreate.mockImplementationOnce(() => {
				throw new APIUserAbortError()
			})

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			// The SDK error has name "Error" and a message ending in a period; the
			// provider must rethrow the Task.ts contract shape instead.
			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The TestProvider request was aborted")
			expect(result.message.endsWith("aborted")).toBe(true)
		})

		it("should normalize a rejected-Promise APIUserAbortError from request creation", async () => {
			// The provider awaits request creation so a REJECTED promise (the
			// shape the SDK actually returns when the request is aborted before
			// the response) reaches the abort normalization; the sync-throw test
			// above would pass even if the await were removed.
			mockCreate.mockRejectedValueOnce(new APIUserAbortError())

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The TestProvider request was aborted")
		})

		it("should normalize a rejected-Promise abort from an overriding createStream that does not await", async () => {
			// Subclasses such as FriendliHandler return the SDK promise without awaiting it,
			// so their own catch cannot fire. The base createMessage must normalize the
			// creation-time rejection for every subclass.
			class UnawaitedCreateStreamProvider extends TestOpenAiCompatibleProvider {
				protected override createStream() {
					return Promise.reject(new APIUserAbortError())
				}
			}

			const provider = new UnawaitedCreateStreamProvider("test-api-key")
			const result = await captureError(
				(async () => {
					for await (const _ of provider.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The TestProvider request was aborted")
		})

		it("should normalize an abort error raised during stream iteration into the abort contract", async () => {
			mockCreate.mockImplementationOnce(() =>
				(async function* () {
					yield { choices: [{ delta: { content: "partial" } }] }
					throw new APIUserAbortError()
				})(),
			)

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			// The iterator rejects after the first chunk; the provider must normalize
			// it to the Task.ts contract shape (name + message ending in "aborted").
			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The TestProvider request was aborted")
			expect(result.message.endsWith("aborted")).toBe(true)
		})

		it("should stop yielding buffered chunks and reject with the abort contract when aborted mid-stream", async () => {
			let releaseSecond = () => {}
			const secondGate = new Promise<void>((resolve) => {
				releaseSecond = resolve
			})
			let secondPullStarted = false
			// The second chunk is deferred: it only becomes available after the caller
			// aborts, and its pull is started BEFORE the abort below, so the loop's next
			// for-await pull is a suspension point only the top-of-loop break can decide
			// on. Removing the break leaks "world"; removing the post-loop check ends the
			// stream normally instead of rejecting.
			mockCreate.mockImplementationOnce(() =>
				(async function* () {
					yield { choices: [{ delta: { content: "hello " } }] }
					secondPullStarted = true
					await secondGate
					yield { choices: [{ delta: { content: "world" } }] }
				})(),
			)

			const controller = new AbortController()
			const metadata = { taskId: "test-task", abortSignal: controller.signal }
			const gen = handler.createMessage("system prompt", [], metadata)

			const first = await gen.next()
			expect(first.value).toEqual({ type: "text", text: "hello " })
			// Start the collection's first pull BEFORE the abort: the buffered frame is already
			// in flight when the caller cancels, which is the interleaving the break must
			// survive - the in-flight pull rejects with the contract, not a leaked chunk.
			const leaked: unknown[] = []
			const collected = (async () => {
				for await (const chunk of gen) {
					leaked.push(chunk)
				}
			})()
			try {
				// Confirm the iterator actually reached the deferred second pull before cancelling, so
				// the pending state is real and not an artifact of a race that reports "pending" either way.
				await vi.waitFor(() => expect(secondPullStarted).toBe(true))
				controller.abort()
				// Anything yielded after the abort is a leak: the deferred second chunk must not come
				// through an aborted stream - only the top-of-loop break stops the loop from processing
				// content pulled after the abort. Record every event, not just text: a non-text event
				// leaking after the cancel would otherwise slip past a text-only filter.
				releaseSecond()
				const result = await captureError(collected)

				expect(leaked).toEqual([])
				expect(result.name).toBe("AbortError")
				expect(result.message).toBe("The TestProvider request was aborted")
				expect(result.message.endsWith("aborted")).toBe(true)
			} finally {
				// Release the gate and drain the collection even when the wait above failed, so a failed
				// wait cannot leave the generator blocked on secondGate.
				releaseSecond()
				await collected.catch(() => {})
			}
		})

		it("should surface a non-abort base_resp stream error without double-prefixing the provider name", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "partial" } }],
						base_resp: { status_code: 1041, status_msg: "Invalid token" },
					},
				]),
			)

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.message).toBe("TestProvider API Error (1041): Invalid token")
		})

		it("should fall back to an Unknown error when a base_resp stream chunk has no status_msg", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "partial" } }],
						base_resp: { status_code: 1041 },
					},
				]),
			)

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.message).toBe("TestProvider API Error (1041): Unknown error")
		})

		it("should ignore a zero base_resp status_code because 0 is a success sentinel", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "ok" } }],
						base_resp: { status_code: 0 },
					},
				]),
			)

			const chunks = await collectStream(handler.createMessage("system prompt", []))

			expect(chunks).toEqual([{ type: "text", text: "ok" }])
		})

		it("should ignore an empty-string base_resp status_code", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "ok" } }],
						base_resp: { status_code: "" },
					},
				]),
			)

			const chunks = await collectStream(handler.createMessage("system prompt", []))

			expect(chunks).toEqual([{ type: "text", text: "ok" }])
		})

		it("should report a string base_resp status_code with its status_msg", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						base_resp: { status_code: "1001", status_msg: "bad token" },
					},
				]),
			)

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.message).toBe("TestProvider API Error (1001): bad token")
		})

		it("should fall back to Unknown error when a base_resp status_msg is an empty string", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "ok" } }],
						base_resp: { status_code: 1041, status_msg: "" },
					},
				]),
			)

			// Same fallback as the completePrompt path: an empty status_msg is not a
			// message, so the error must not read as "API Error (1041): ".
			await expect(collectStream(handler.createMessage("system prompt", []))).rejects.toThrow(
				"TestProvider API Error (1041): Unknown error",
			)
		})

		it("should still report a boolean base_resp status_code, as before the guard refactor", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "ok" } }],
						base_resp: { status_code: true },
					},
				]),
			)

			// The guard refactor must not change what counts as an error status:
			// any truthy non-zero status_code is reported, whatever its type.
			await expect(collectStream(handler.createMessage("system prompt", []))).rejects.toThrow(
				"TestProvider API Error (true): Unknown error",
			)
		})

		it("should still wrap non-abort request errors with the provider prefix", async () => {
			mockCreate.mockImplementationOnce(() => {
				throw new Error("boom")
			})

			const result = await captureError(
				(async () => {
					for await (const _ of handler.createMessage("system prompt", [])) {
						// consume
					}
				})(),
			)

			expect(result.message).toBe("TestProvider completion error: boom")
		})

		it("should pass the completePrompt abort signal to the client request", async () => {
			const controller = new AbortController()
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			const result = await handler.completePrompt("test prompt", { abortSignal: controller.signal })

			expect(result).toBe("response")
			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }), {
				signal: expect.any(AbortSignal),
			})
		})

		it("should merge the completePrompt abort signal and timeoutMs into one request signal", async () => {
			const controller = new AbortController()
			// Park the SDK call so the request-owned signal stays bridged while the caller aborts.
			let releaseCreate = () => {}
			const createGate = new Promise<void>((resolve) => {
				releaseCreate = resolve
			})
			mockCreate.mockImplementationOnce(async () => {
				await createGate
				return { choices: [{ message: { content: "response" } }] }
			})
			const resultPromise = handler.completePrompt("test prompt", {
				abortSignal: controller.signal,
				timeoutMs: 5000,
			})
			await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled())

			const requestOptions = mockCreate.mock.calls.at(-1)?.[1]
			expect(requestOptions?.signal).toBeInstanceOf(AbortSignal)
			expect(requestOptions?.signal).not.toBe(controller.signal)
			// A positive timeoutMs must be forwarded as the per-request SDK timeout.
			expect(requestOptions?.timeout).toBe(5000)
			// Aborting the caller while the request is pending aborts the single merged signal.
			controller.abort()
			await vi.waitFor(() => expect(requestOptions?.signal?.aborted).toBe(true))
			releaseCreate()
			const rejection: unknown = await resultPromise.catch((error: unknown) => error)
			expect(rejection instanceof Error ? rejection.name : undefined).toBe("AbortError")
		})

		it("should not accumulate abort listeners on the caller signal across repeated requests", async () => {
			// Counting double: records addEventListener/removeEventListener on the reusable caller
			// signal so a leaked bridge listener shows up as added - removed > 0.
			let added = 0
			let removed = 0
			const callerSignal = {
				aborted: false,
				addEventListener: () => {
					added++
				},
				removeEventListener: () => {
					removed++
				},
			} as unknown as AbortSignal

			mockCreate.mockResolvedValue({ choices: [{ message: { content: "response" } }] })

			const signals: Array<AbortSignal | undefined> = []
			for (let i = 0; i < 3; i++) {
				await handler.completePrompt("test prompt", { abortSignal: callerSignal })
				signals.push(mockCreate.mock.calls[i]?.[1]?.signal)
			}

			// Every request bridges the caller signal and detaches its bridge listener when the
			// request ends, so the caller's listener count returns to zero after each request.
			expect(added - removed).toBe(0)
			for (const signal of signals) {
				expect(signal).toBeInstanceOf(AbortSignal)
				expect(signal).not.toBe(callerSignal)
			}
		})

		it.each(["success", "error"] as const)(
			"should detach the exact caller abort listener from completePrompt after %s",
			async (exit) => {
				const controller = new AbortController()
				const add = vi.spyOn(controller.signal, "addEventListener")
				const remove = vi.spyOn(controller.signal, "removeEventListener")

				if (exit === "error") {
					mockCreate.mockRejectedValueOnce(new Error("boom"))
					await expect(
						handler.completePrompt("test prompt", { abortSignal: controller.signal }),
					).rejects.toThrow()
				} else {
					mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })
					await handler.completePrompt("test prompt", { abortSignal: controller.signal })
				}

				expect(add).toHaveBeenCalledOnce()
				expect(remove).toHaveBeenCalledOnce()
				expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1])
			},
		)

		it("should cap an oversized completePrompt timeoutMs before handing it to the SDK", async () => {
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await handler.completePrompt("test prompt", { timeoutMs: MAX_TIMEOUT_MS + 1 })

			const requestOptions = mockCreate.mock.calls.at(-1)?.[1]
			// The SDK passes this straight to a Node timer, which clamps anything past 2^31-1 ms
			// to ~1 ms: uncapped, the request would abort at once instead of waiting.
			expect(requestOptions?.timeout).toBe(MAX_TIMEOUT_MS)
			expect(requestOptions?.signal).toBeInstanceOf(AbortSignal)
		})

		it("should omit the request timeout for a non-finite completePrompt timeoutMs", async () => {
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await handler.completePrompt("test prompt", { timeoutMs: Number.POSITIVE_INFINITY })

			// Infinity satisfies a bare `> 0` check but is not a legal timer delay; it means
			// "no explicit timeout", so no request options are sent at all.
			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }), undefined)
		})

		it("should abort the request when a timeout-only completePrompt timeoutMs elapses", async () => {
			// Emulate the OpenAI SDK: the pending request rejects when its signal aborts.
			let capturedOptions: { signal?: AbortSignal; timeout?: number } | undefined
			mockCreate.mockImplementationOnce(
				async (_params: unknown, options?: { signal?: AbortSignal; timeout?: number }) => {
					capturedOptions = options
					await new Promise<void>((resolve) => {
						if (options?.signal?.aborted) {
							resolve()
						} else {
							options?.signal?.addEventListener("abort", () => resolve(), { once: true })
						}
					})
					throw new APIUserAbortError()
				},
			)

			// No caller signal: the timeout branch is exercised on its own. AbortSignal.timeout
			// is backed by a native self-managed timer (not the fakeable global), so poll with
			// vi.waitFor the same way abort-signal.spec.ts does.
			const requestPromise = handler.completePrompt("test prompt", { timeoutMs: 50 })
			// Attach the rejection handler immediately so the timeout rejection
			// is never observed as unhandled while we poll for the abort.
			const resultPromise = captureError(requestPromise)

			await vi.waitFor(() => expect(capturedOptions?.signal?.aborted).toBe(true))
			expect(capturedOptions?.timeout).toBe(50)

			const result = await resultPromise
			// A timeout that fires through the merged signal is a timeout, not a user
			// cancellation, so the caller must still be able to tell them apart.
			expect(result.name).toBe("TimeoutError")
			expect(result.message).toBe("The TestProvider completion request timed out")
		})

		it("should not set a request signal for zero completePrompt timeoutMs", async () => {
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await handler.completePrompt("test prompt", { timeoutMs: 0 })

			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }), undefined)
		})

		it("should reject before any request when the completePrompt signal is already aborted", async () => {
			const controller = new AbortController()
			controller.abort()

			await expect(
				handler.completePrompt("test prompt", { abortSignal: controller.signal }),
			).rejects.toMatchObject({
				name: "AbortError",
				message: "This operation was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("should normalize the SDK APIUserAbortError from completePrompt", async () => {
			mockCreate.mockImplementationOnce(() => {
				throw new APIUserAbortError()
			})

			const result = await captureError(handler.completePrompt("test prompt"))

			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The TestProvider request was aborted")
		})
	})

	describe("getModel", () => {
		it("returns the provider default when no model id is configured", () => {
			const model = handler.getModel()
			expect(model.id).toBe("test-model")
			expect(model.info).toEqual(TEST_MODEL_INFO)
		})

		it("returns the predefined metadata for a known model id", () => {
			const knownHandler = new TestOpenAiCompatibleProvider("test-api-key", { apiModelId: "test-model" })
			const model = knownHandler.getModel()
			expect(model.id).toBe("test-model")
			expect(model.info).toEqual(TEST_MODEL_INFO)
		})

		it("honors a custom model id that is not in the predefined list", () => {
			// Regression: a user-supplied custom id must not be silently swapped for the
			// provider default (which previously caused wrong-model requests / 404s).
			const customHandler = new TestOpenAiCompatibleProvider("test-api-key", {
				apiModelId: "some/custom-model-not-in-list",
			})
			const model = customHandler.getModel()
			expect(model.id).toBe("some/custom-model-not-in-list")
			expect(model.id).not.toBe("test-model")
			// Falls back to sane default metadata so the rest of the pipeline works.
			expect(model.info).toEqual(openAiModelInfoSaneDefaults)
			expect(model.info).not.toHaveProperty("maxTokens")
		})

		it("sends the custom model id verbatim to the API", async () => {
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const customHandler = new TestOpenAiCompatibleProvider("test-api-key", {
				apiModelId: "some/custom-model-not-in-list",
			})

			const stream = customHandler.createMessage("system prompt", [])
			await collectStream(stream)

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({ model: "some/custom-model-not-in-list" }),
				undefined,
			)
		})

		it("omits max_tokens for a custom model", async () => {
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))

			const customHandler = new TestOpenAiCompatibleProvider("test-api-key", {
				apiModelId: "some/custom-model-not-in-list",
			})

			await collectStream(customHandler.createMessage("system prompt", []))

			expect(mockCreate.mock.calls[0][0].max_tokens).toBeUndefined()
		})

		it("completePrompt sends the custom model id verbatim to the API", async () => {
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "ok" } }] })

			const customHandler = new TestOpenAiCompatibleProvider("test-api-key", {
				apiModelId: "some/custom-model-not-in-list",
			})

			await customHandler.completePrompt("hello")

			// completePrompt forwards the request config (abort signal + per-request timeout) as the
			// SDK second argument. With no signal and no timeoutMs the builder returns undefined, so
			// the argument is still passed - asserting it keeps the two-argument call shape pinned.
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({ model: "some/custom-model-not-in-list" }),
				undefined,
			)
		})
	})

	describe("Tool call handling", () => {
		it("should yield tool_call_end events when finish_reason is tool_calls", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "call_123",
											function: { name: "test_tool", arguments: '{"arg":' },
										},
									],
								},
							},
						],
					},
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											function: { arguments: '"value"}' },
										},
									],
								},
							},
						],
					},
					{
						choices: [
							{
								delta: {},
								finish_reason: "tool_calls",
							},
						],
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// Should have tool_call_partial and tool_call_end
			const partialChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial")
			const endChunks = chunks.filter((chunk) => chunk.type === "tool_call_end")

			expect(partialChunks).toHaveLength(2)
			expect(endChunks).toHaveLength(1)
			expect(endChunks[0]).toEqual({ type: "tool_call_end", id: "call_123" })
		})

		it("should yield multiple tool_call_end events for parallel tool calls", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "call_001",
											function: { name: "tool_a", arguments: "{}" },
										},
										{
											index: 1,
											id: "call_002",
											function: { name: "tool_b", arguments: "{}" },
										},
									],
								},
							},
						],
					},
					{
						choices: [
							{
								delta: {},
								finish_reason: "tool_calls",
							},
						],
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			const endChunks = chunks.filter((chunk) => chunk.type === "tool_call_end")
			expect(endChunks).toHaveLength(2)
			expect(endChunks.map((c: any) => c.id).sort()).toEqual(["call_001", "call_002"])
		})

		it("should not yield tool_call_end when finish_reason is not tool_calls", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: { content: "Some text response" },
								finish_reason: "stop",
							},
						],
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			const endChunks = chunks.filter((chunk) => chunk.type === "tool_call_end")
			expect(endChunks).toHaveLength(0)
		})

		it("should yield a tool_call_partial with undefined name and arguments when function is absent", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [{ delta: { tool_calls: [{ index: 0, id: "call_fn" }] } }],
					},
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// A first-chunk tool call may carry only its id; the optional chaining
			// on function must yield undefined fields instead of throwing.
			expect(chunks).toEqual([
				{ type: "tool_call_partial", index: 0, id: "call_fn", name: undefined, arguments: undefined },
			])
		})

		it("should emit the tool_call_end after the trailing content, not before it", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{ index: 0, id: "call_seq", function: { name: "seq_tool", arguments: "{}" } },
									],
								},
							},
						],
					},
					{ choices: [{ delta: { content: "between" } }] },
					{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// The end event must only be emitted when finish_reason arrives;
			// emitting it on finish-less chunks would reorder this sequence.
			expect(chunks).toEqual([
				{ type: "tool_call_partial", index: 0, id: "call_seq", name: "seq_tool", arguments: "{}" },
				{ type: "text", text: "between" },
				{ type: "tool_call_end", id: "call_seq" },
			])
		})

		it("should clear the tracked tool call ids after emitting tool_call_end", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									tool_calls: [
										{ index: 0, id: "call_dup", function: { name: "dup_tool", arguments: "{}" } },
									],
								},
							},
						],
					},
					{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
					{ choices: [{ delta: { content: "more" } }] },
					{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
				]),
			)

			const stream = handler.createMessage("system prompt", [])
			const chunks = await collectStream(stream)

			// Without the clear(), the second tool_calls finish would re-emit the end event for
			// the already-finalized call. Assert the whole sequence so a dropped trailing "more" or
			// a dropped initial tool_call_partial cannot hide behind a type filter, and the second
			// finish contributes no extra event.
			expect(chunks.map((chunk) => chunk.type)).toEqual(["tool_call_partial", "tool_call_end", "text"])
			expect(chunks.at(-1)).toMatchObject({ type: "text", text: "more" })
			expect(chunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
				{ type: "tool_call_end", id: "call_dup" },
			])
		})
	})
})

describe("BaseOpenAiCompatibleProvider cancellation ordering (PR 1311 reviewer rows)", () => {
	let handler: TestOpenAiCompatibleProvider

	beforeEach(() => {
		clearAllMocks()
		handler = new TestOpenAiCompatibleProvider("test-api-key")
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("releases reasoning, content and tool events from one chunk when nothing cancels", async () => {
		// Positive control for the fixture below: with no cancellation this single chunk
		// yields all three event kinds, so an empty post-abort list is the guards' doing
		// and not the fixture withholding content.
		mockCreate.mockImplementationOnce(() =>
			asyncStreamFrom([
				{
					choices: [
						{
							delta: {
								content: "<think>plan\n</think>\ntail",
								tool_calls: [
									{ index: 0, id: "call_gate", function: { name: "gate_tool", arguments: "{}" } },
								],
							},
							finish_reason: "tool_calls",
						},
					],
				},
			]),
		)

		const chunks = await collectStream(handler.createMessage("system prompt", []))
		expect(chunks.map((chunk) => chunk.type)).toEqual(["reasoning", "text", "tool_call_partial", "tool_call_end"])
	})

	it("releases none of the remaining yields from a chunk once the caller aborts", async () => {
		// The chunk above carries reasoning, content and a tool call plus its finish reason.
		// Cancelling after the first yield must suppress the content and both tool events
		// already parsed out of this same chunk, and the stream must reject with the abort
		// contract rather than end normally after the buffered events.
		mockCreate.mockImplementationOnce(() =>
			asyncStreamFrom([
				{
					choices: [
						{
							delta: {
								content: "<think>plan\n</think>\ntail",
								tool_calls: [
									{ index: 0, id: "call_gate", function: { name: "gate_tool", arguments: "{}" } },
								],
							},
							finish_reason: "tool_calls",
						},
					],
				},
			]),
		)

		const controller = new AbortController()
		const gen = handler.createMessage("system prompt", [], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})
		const first = await gen.next()
		expect(first.done).toBe(false)
		expect(first.value).toMatchObject({ type: "reasoning", text: "plan\n" })

		controller.abort()

		const leaked: unknown[] = []
		const result = await captureError(
			(async () => {
				for await (const chunk of gen) {
					leaked.push(chunk)
				}
			})(),
		)

		expect(leaked).toEqual([])
		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The TestProvider request was aborted")
	})

	it("hands the captured usage record to the caller before raising the cancellation", async () => {
		let releaseSecond!: () => void
		const secondGate = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		mockCreate.mockImplementationOnce(() =>
			(async function* () {
				yield {
					choices: [{ delta: { content: "hello " } }],
					usage: { prompt_tokens: 3, completion_tokens: 5 },
				}
				await secondGate
				yield { choices: [{ delta: { content: "world" } }] }
			})(),
		)

		const controller = new AbortController()
		const gen = handler.createMessage("system prompt", [], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})
		const first = await gen.next()
		expect(first.value).toMatchObject({ type: "text", text: "hello " })

		controller.abort()
		releaseSecond()

		// The full post-abort list, unfiltered: the captured usage record must reach the
		// caller and the deferred chunk must not.
		const postAbort: unknown[] = []
		const result = await captureError(
			(async () => {
				for await (const chunk of gen) {
					postAbort.push(chunk)
				}
			})(),
		)

		expect(postAbort).toMatchObject([{ type: "usage", inputTokens: 3, outputTokens: 5 }])
		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The TestProvider request was aborted")
	})

	it("records usage from a frame buffered behind a cancellation", async () => {
		// The usage-bearing frame is parked behind a gate when the caller cancels: the
		// counters behind that frame are spent, so the final accounting yield must carry
		// them even though the loop breaks before processing the frame.
		let releaseSecond = () => {}
		const secondGate = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		mockCreate.mockImplementationOnce(() =>
			(async function* () {
				yield { choices: [{ delta: { content: "hello " } }] }
				await secondGate
				yield {
					choices: [{ delta: { content: "leaked" }, index: 0 }],
					usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
				}
			})(),
		)

		const controller = new AbortController()
		const gen = handler.createMessage("system prompt", [], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})
		const first = await gen.next()
		expect(first.value).toMatchObject({ type: "text", text: "hello " })

		controller.abort()
		releaseSecond()

		const postAbort: unknown[] = []
		const result = await captureError(
			(async () => {
				for await (const chunk of gen) {
					postAbort.push(chunk)
				}
			})(),
		)

		expect(postAbort).toHaveLength(1)
		expect(postAbort).toMatchObject([{ type: "usage", inputTokens: 11, outputTokens: 7 }])
		expect(result.name).toBe("AbortError")
	})

	it("rejects with the abort contract when cancellation lands at the last buffered yield", async () => {
		// A single-chunk final() flush: the caller cancels while holding that last chunk, so
		// the next pull must raise the contract error instead of ending the stream normally.
		const controller = new AbortController()
		mockCreate.mockImplementationOnce(() =>
			(async function* () {
				yield { choices: [{ delta: { content: "<think>partial</thi" }, index: 0 }] }
			})(),
		)
		const gen = handler.createMessage("system prompt", [], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})
		const collected: Array<{ type: string }> = []
		const result = await captureError(
			(async () => {
				for await (const chunk of gen) {
					collected.push(chunk)
					if (collected.length === 2) {
						controller.abort()
					}
				}
			})(),
		)
		expect(collected.map((chunk) => chunk.type)).toEqual(["reasoning", "reasoning"])
		expect(result.name).toBe("AbortError")
	})

	it("records the captured usage before an iterator error instead of bypassing it", async () => {
		// No cancellation at all: an async iterator that fails on the next pull used to
		// discard the usage record captured from the first chunk, because the catch
		// normalized the error before the usage yield was reached.
		mockCreate.mockImplementationOnce(() =>
			(async function* () {
				yield {
					choices: [{ delta: { content: "hello " } }],
					usage: { prompt_tokens: 1, completion_tokens: 2 },
				}
				throw new Error("upstream died")
			})(),
		)

		const collected: unknown[] = []
		const result = await captureError(
			(async () => {
				for await (const chunk of handler.createMessage("system prompt", [])) {
					collected.push(chunk)
				}
			})(),
		)

		expect(collected).toMatchObject([
			{ type: "text", text: "hello " },
			{ type: "usage", inputTokens: 1, outputTokens: 2 },
		])
		expect(result.message).toBe("TestProvider completion error: upstream died")
	})

	it("rejects when the iterator rejects with undefined instead of completing", async () => {
		// A rejection whose reason is `undefined` is still a failure. Tracking the failure only
		// through the captured value made the post-loop check read "no error", so the stream
		// completed normally after the partial output it had already emitted.
		mockCreate.mockImplementationOnce(() =>
			(async function* () {
				yield { choices: [{ delta: { content: "partial " } }] }
				throw undefined
			})(),
		)

		const collected: unknown[] = []
		const result = await captureError(
			(async () => {
				for await (const chunk of handler.createMessage("system prompt", [])) {
					collected.push(chunk)
				}
			})(),
		)

		expect(collected).toMatchObject([{ type: "text", text: "partial " }])
		expect(result.message).toBe("TestProvider completion error: undefined")
	})

	it("discards a completePrompt response that arrives after the caller aborted", async () => {
		// The create() call resolves normally while the caller's abort lands in the same
		// window: the post-await re-check must discard the response and raise the abort
		// contract instead of returning its content as a completed prompt.
		const controller = new AbortController()
		mockCreate.mockImplementationOnce(async () => {
			controller.abort()
			return { choices: [{ message: { content: "answer" } }] }
		})

		await expect(handler.completePrompt("prompt", { abortSignal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
			message: "The TestProvider request was aborted",
		})
	})

	// The thinking assignment needs supportsReasoningBinary and enableReasoningEffort together,
	// which no fixture in this file combined, so neither arm of its guard had a row running.
	class BinaryReasoningProvider extends BaseOpenAiCompatibleProvider<"binary-model"> {
		constructor(options?: { enableReasoningEffort?: boolean }) {
			const models: Record<"binary-model", ModelInfo> = {
				"binary-model": { ...TEST_MODEL_INFO, supportsReasoningBinary: true },
			}

			super({
				providerName: "BinaryProvider",
				baseURL: "https://binary.example.com/v1",
				defaultProviderModelId: "binary-model",
				providerModels: models,
				apiKey: "test-api-key",
				...options,
			})
		}
	}

	describe("thinking for binary-reasoning models", () => {
		// Each half of that guard is a condition of its own, so each half gets a row of its own: the
		// negative side has to keep thinking out of the request when only one condition holds.
		class UnsupportedReasoningProvider extends BaseOpenAiCompatibleProvider<"plain-model"> {
			constructor(options?: { enableReasoningEffort?: boolean }) {
				const models: Record<"plain-model", ModelInfo> = {
					"plain-model": { ...TEST_MODEL_INFO, supportsReasoningBinary: false },
				}

				super({
					providerName: "PlainProvider",
					baseURL: "https://plain.example.com/v1",
					defaultProviderModelId: "plain-model",
					providerModels: models,
					apiKey: "test-api-key",
					...options,
				})
			}
		}

		it("sends thinking when streaming with reasoning enabled", async () => {
			const reasoningHandler = new BinaryReasoningProvider({ enableReasoningEffort: true })
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ choices: [{ delta: { content: "answer" } }] }]))

			await collectStream(reasoningHandler.createMessage("system prompt", []))

			expect(mockCreate.mock.calls[0][0].thinking).toEqual({ type: "enabled" })
		})

		it("sends thinking when completing a prompt with reasoning enabled", async () => {
			const reasoningHandler = new BinaryReasoningProvider({ enableReasoningEffort: true })
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "done" } }] })

			await expect(reasoningHandler.completePrompt("hello")).resolves.toBe("done")

			expect(mockCreate.mock.calls[0][0].thinking).toEqual({ type: "enabled" })
		})

		it("keeps thinking out of the streamed request when reasoning effort is off", async () => {
			const plainHandler = new BinaryReasoningProvider({ enableReasoningEffort: false })
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ choices: [{ delta: { content: "answer" } }] }]))

			const chunks = await collectStream(plainHandler.createMessage("system prompt", []))

			expect(chunks).toEqual([{ type: "text", text: "answer" }])
			expect(mockCreate.mock.calls[0][0]).not.toHaveProperty("thinking")
		})

		it("keeps thinking out of the streamed request when the model cannot signal binary reasoning", async () => {
			const plainHandler = new UnsupportedReasoningProvider({ enableReasoningEffort: true })
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ choices: [{ delta: { content: "answer" } }] }]))

			const chunks = await collectStream(plainHandler.createMessage("system prompt", []))

			expect(chunks).toEqual([{ type: "text", text: "answer" }])
			expect(mockCreate.mock.calls[0][0]).not.toHaveProperty("thinking")
		})

		it("keeps thinking out of a completed request when reasoning effort is off", async () => {
			const plainHandler = new BinaryReasoningProvider({ enableReasoningEffort: false })
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "done" } }] })

			await expect(plainHandler.completePrompt("hello")).resolves.toBe("done")

			expect(mockCreate.mock.calls[0][0]).not.toHaveProperty("thinking")
		})

		it("keeps thinking out of a completed request when the model cannot signal binary reasoning", async () => {
			const plainHandler = new UnsupportedReasoningProvider({ enableReasoningEffort: true })
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "done" } }] })

			await expect(plainHandler.completePrompt("hello")).resolves.toBe("done")

			expect(mockCreate.mock.calls[0][0]).not.toHaveProperty("thinking")
		})
	})
	// The base_resp envelope is how MiniMax-class providers report a failure inside a 200
	// response, and no row in this repo ever carried one, so neither check executed. The
	// stream throw leaves createMessage directly, while the completePrompt throw is caught
	// by its own catch and rewrapped, which is why the two messages differ.
	describe("provider error envelope (base_resp)", () => {
		it("turns a base_resp carried by a streamed chunk into a provider API error", async () => {
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([{ base_resp: { status_code: 1004, status_msg: "insufficient balance" } }]),
			)

			const stream = handler.createMessage("system prompt", [])
			const failure = await collectStream(stream).catch((error: unknown) => error)

			expect(failure).toBeInstanceOf(Error)
			expect((failure as Error).message).toBe("TestProvider API Error (1004): insufficient balance")
		})

		it("rewraps a base_resp carried by a completed response through the error handler", async () => {
			mockCreate.mockResolvedValueOnce({
				choices: [{ message: { content: "ignored" } }],
				base_resp: { status_code: 1004, status_msg: "insufficient balance" },
			})

			const failure = await handler.completePrompt("hello").catch((error: unknown) => error)

			expect(failure).toBeInstanceOf(Error)
			expect((failure as Error).message).toBe(
				"TestProvider completion error: TestProvider API Error (1004): insufficient balance",
			)
		})

		it("falls back to a named unknown error when the streamed base_resp has no message", async () => {
			// Both rows above carry a status_msg, so the right-hand side of that fallback never ran: emptying
			// the fallback string passed mutation as a logged known-survivor shape. A code with no message is
			// also the shape a provider returns for an unmapped code, so this row pins the contract, not a
			// string.
			mockCreate.mockImplementationOnce(() => asyncStreamFrom([{ base_resp: { status_code: 2003 } }]))

			const stream = handler.createMessage("system prompt", [])
			const failure = await collectStream(stream).catch((error: unknown) => error)

			expect(failure).toBeInstanceOf(Error)
			expect((failure as Error).message).toBe("TestProvider API Error (2003): Unknown error")
		})

		it("falls back to a named unknown error when a completed base_resp has no message", async () => {
			mockCreate.mockResolvedValueOnce({
				choices: [{ message: { content: "ignored" } }],
				base_resp: { status_code: 2003 },
			})

			const failure = await handler.completePrompt("hello").catch((error: unknown) => error)

			expect(failure).toBeInstanceOf(Error)
			expect((failure as Error).message).toBe(
				"TestProvider completion error: TestProvider API Error (2003): Unknown error",
			)
		})

		it("streams normally when the streamed base_resp carries the success status code", async () => {
			// Every other row here carries a non-zero code, so nothing pinned the boundary the second half
			// of the guard exists for: a check that rejects any base_resp at all would pass this file today.
			// A success envelope carries 0, and it carries no status_msg here either, so a fallback string
			// would have to show up for this row to fail.
			mockCreate.mockImplementationOnce(() =>
				asyncStreamFrom([
					{
						base_resp: { status_code: 0 },
						choices: [{ delta: { content: "answer" }, finish_reason: "stop" }],
					},
				]),
			)

			const chunks = await collectStream(handler.createMessage("system prompt", []))

			expect(chunks).toEqual([{ type: "text", text: "answer" }])
		})

		it("completes the prompt when the completed base_resp carries the success status code", async () => {
			mockCreate.mockResolvedValueOnce({
				choices: [{ message: { content: "done" } }],
				base_resp: { status_code: 0 },
			})

			await expect(handler.completePrompt("hello")).resolves.toBe("done")
		})
	})
})
