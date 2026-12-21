// npx vitest run api/providers/__tests__/base-openai-compatible-provider.spec.ts

import { getEventListeners } from "node:events"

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
	// Named export consumed by the provider for abort-error normalization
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
		it("should hand the client a per-request signal that follows the caller's abort", async () => {
			const controller = new AbortController()
			// The double records the request options it received, and the assertions below go by
			// non-identity plus forwarding while the request is live: the provider hands the SDK a
			// disposable bridge signal rather than the caller's own, and comparing by identity would
			// pin the leak the bridge exists to remove. A chunk is yielded so the generator is still
			// suspended - the request still live - when the caller aborts.
			let sentOptions: { signal?: AbortSignal } | undefined
			mockCreate.mockImplementationOnce((_params: unknown, options: { signal?: AbortSignal }) => {
				sentOptions = options
				return asyncStreamFrom([{ choices: [{ delta: { content: "a" } }] }])
			})

			const stream = handler.createMessage("system prompt", [], {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			const first = await stream.next()
			controller.abort()

			expect(first.value).toMatchObject({ type: "text", text: "a" })
			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }), {
				signal: expect.any(AbortSignal),
			})
			expect(sentOptions?.signal).toBeDefined()
			expect(sentOptions?.signal).not.toBe(controller.signal)
			expect(sentOptions?.signal?.aborted).toBe(true)
		})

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
			// The iterator reports that it has reached its own gate. Without that report the
			// pending assertion below also holds when the collection never got as far as the
			// second pull, which is the interleaving this test is about.
			let markParked = () => {}
			const parkedAtSecondGate = new Promise<void>((resolve) => {
				markParked = resolve
			})
			// The second chunk is deferred: it only becomes available after the caller
			// aborts, and its pull is started BEFORE the abort below, so the loop's next
			// for-await pull is a suspension point only the top-of-loop break can decide
			// on. Removing the break leaks "world"; removing the post-loop check ends the
			// stream normally instead of rejecting.
			mockCreate.mockImplementationOnce(() =>
				(async function* () {
					yield { choices: [{ delta: { content: "hello " } }] }
					markParked()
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
			// Wait for the report instead of assuming the interleaving: once the generator has
			// parked, the abort below lands while a pull is genuinely in flight, which is the case
			// the leak and contract assertions are about. The "still pending" race this row carried
			// is gone rather than repaired: racing the collection against an immediately resolved
			// promise answers "pending" whatever the collection did - measured on Node v25.9.0 it
			// returned "pending" for a fulfilled, a rejected and a pending promise alike - and the
			// only oracle that can tell settlement from suspension is a timer, which this suite
			// bans (no fixed sleeps). The parked signal is the evidence; the assertions below carry
			// the test.
			await parkedAtSecondGate
			controller.abort()
			releaseSecond()

			// Anything yielded after the abort is a leak: the deferred second chunk
			// must not come through an aborted stream - only the top-of-loop break
			// stops the loop from processing content pulled after the abort. Record
			// every event, not just text: a non-text event leaking after the cancel
			// would otherwise slip past a text-only filter.
			const result = await captureError(collected)

			expect(leaked).toEqual([])
			expect(result.name).toBe("AbortError")
			expect(result.message).toBe("The TestProvider request was aborted")
			expect(result.message.endsWith("aborted")).toBe(true)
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

		it("should report a terminal base_resp frame that arrived after the caller stopped", async () => {
			// A frame the provider already produced is its own terminal verdict. The abort break
			// must not swallow it: a consumer that keeps pulling after a near-simultaneous stop
			// has to receive the provider rejection, not an AbortError for a request the provider
			// rejected. The gate makes the ordering deterministic - the frame is delivered strictly
			// after the abort, never racing it.
			let releaseFrame = () => {}
			const frameGate = new Promise<void>((resolve) => {
				releaseFrame = resolve
			})
			let markPulled = () => {}
			const parkedAtFrameGate = new Promise<void>((resolve) => {
				markPulled = resolve
			})
			mockCreate.mockImplementationOnce(() =>
				(async function* () {
					yield { choices: [{ delta: { content: "hello " } }] }
					markPulled()
					await frameGate
					yield { choices: [], base_resp: { status_code: 1041, status_msg: "Overloaded" } }
				})(),
			)

			const controller = new AbortController()
			const gen = handler.createMessage("system prompt", [], {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			expect((await gen.next()).value).toEqual({ type: "text", text: "hello " })

			const collected = collectStream(gen)
			await parkedAtFrameGate
			controller.abort()
			releaseFrame()

			const result = await captureError(collected)
			expect(result.message).toBe("TestProvider API Error (1041): Overloaded")
			expect(result.name).not.toBe("AbortError")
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

		it("should hand the completePrompt request a per-request signal and release it on completion", async () => {
			const controller = new AbortController()
			let sentOptions: { signal?: AbortSignal } | undefined
			mockCreate.mockImplementationOnce((_params: unknown, options: { signal?: AbortSignal }) => {
				sentOptions = options
				return Promise.resolve({ choices: [{ message: { content: "response" } }] })
			})

			const result = await handler.completePrompt("test prompt", { abortSignal: controller.signal })

			expect(result).toBe("response")
			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "test-model" }), {
				signal: expect.any(AbortSignal),
			})
			expect(sentOptions?.signal).toBeDefined()
			expect(sentOptions?.signal).not.toBe(controller.signal)
			// The request has completed by this point, so the bridge listener must already be gone from
			// the caller's signal: that count is what a long task pays for every completed request.
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
		})

		it("should merge the completePrompt abort signal and timeoutMs into one request signal", async () => {
			const controller = new AbortController()
			// Emulate the OpenAI SDK: the pending request rejects when its signal aborts, so the
			// assertions below observe the request while it is still in flight.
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

			const requestPromise = handler.completePrompt("test prompt", {
				abortSignal: controller.signal,
				timeoutMs: 5000,
			})
			const resultPromise = captureError(requestPromise)
			await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled())

			const requestOptions = capturedOptions
			// The request signal is the request's own - not the caller's - and it still follows the
			// caller's stop, which is what keeps the SDK's per-request listener off the caller.
			expect(requestOptions?.signal).toBeInstanceOf(AbortSignal)
			expect(requestOptions?.signal).not.toBe(controller.signal)
			expect(requestOptions?.signal?.aborted).toBe(false)
			// A positive timeoutMs must be forwarded as the per-request SDK timeout.
			expect(requestOptions?.timeout).toBe(5000)
			// A timeout-only merged signal would still pass the assertions above;
			// aborting the caller's controller proves caller cancellation survives.
			controller.abort()
			expect(requestOptions?.signal?.aborted).toBe(true)

			const result = await resultPromise
			expect(result.name).toBe("AbortError")
		})

		it("should settle a completePrompt whose deadline expires while the SDK waits out a retry", async () => {
			// A 429 carrying Retry-After makes the SDK sleep before its next signal check, so a
			// completion that only awaits the SDK promise can stay pending past its own deadline
			// for the whole sleep. The await is raced against the merged request signal; the signal
			// still goes to the SDK so a request that is genuinely in flight is cancelled too.
			let sentOptions: { signal?: AbortSignal; timeout?: number } | undefined
			mockCreate.mockImplementationOnce(
				(_params: unknown, options?: { signal?: AbortSignal; timeout?: number }) => {
					sentOptions = options
					// The backoff: a request promise that never settles and ignores its own signal.
					return new Promise<never>(() => {})
				},
			)

			const startedAt = Date.now()
			const completion = handler.completePrompt("test prompt", { timeoutMs: 25 })
			const resultPromise = captureError(completion)
			await vi.waitFor(() => expect(mockCreate).toHaveBeenCalled())

			expect(sentOptions?.timeout).toBe(25)
			expect(sentOptions?.signal).toBeInstanceOf(AbortSignal)
			const result = await resultPromise
			// The deadline, not a caller stop, ended the wait, so the failure keeps the timeout
			// contract with the SDK abort shape as its cause: the pre-empt is an SDK abort error
			// precisely so that classification does not depend on the SDK waking up.
			expect(result.name).toBe("TimeoutError")
			expect(result.message).toBe("The TestProvider completion request timed out")
			expect(result.cause).toBeInstanceOf(APIUserAbortError)
			expect(sentOptions?.signal?.aborted).toBe(true)
			// A Retry-After backoff runs to tens of seconds while the deadline is 25 ms, so settling
			// near the deadline is what shows the wait was not the SDK's sleep.
			expect(Date.now() - startedAt).toBeLessThan(3_000)
		})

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

			// Without the clear(), the second tool_calls finish would re-emit the
			// end event for the already-finalized call.
			const endChunks = chunks.filter((chunk) => chunk.type === "tool_call_end")
			expect(endChunks).toEqual([{ type: "tool_call_end", id: "call_dup" }])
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
					choices: [{ delta: {}, index: 0 }],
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
	// response, and no row in this repo ever carried one, so neither check executed. Both routes
	// now pass the envelope error through their own catch unchanged, so the two routes report the
	// same message and a caller stop cannot relabel that verdict as a cancellation.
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

		it("surfaces a completed base_resp verdict without re-prefixing the provider name", async () => {
			// The completed route handed the envelope error to handleOpenAIRequestError, which wrapped
			// it as "TestProvider completion error: ..." and stated the provider name twice.
			mockCreate.mockResolvedValueOnce({
				choices: [{ message: { content: "ignored" } }],
				base_resp: { status_code: 1004, status_msg: "insufficient balance" },
			})

			const failure = await handler.completePrompt("hello").catch((error: unknown) => error)

			expect(failure).toBeInstanceOf(Error)
			expect((failure as Error).message).toBe("TestProvider API Error (1004): insufficient balance")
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
			expect((failure as Error).message).toBe("TestProvider API Error (2003): Unknown error")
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

		it("reports a completed base_resp verdict when the caller stopped while the response arrived", async () => {
			// The entry throwIfAborted rejects a caller that stopped before the request on both routes,
			// so the interleaving that can still lose the verdict is the one where the stop lands while
			// the response is arriving: options.abortSignal reports the stop, and the request-local
			// bridge signal never saw it. Structural double: completePrompt reads only aborted,
			// addEventListener and removeEventListener off the caller signal, and the flip below is the
			// stop landing in that window.
			const caller = { aborted: false }
			const stoppedSignal = {
				get aborted() {
					return caller.aborted
				},
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			} as unknown as AbortSignal

			mockCreate.mockImplementationOnce(() => {
				caller.aborted = true
				return Promise.resolve({
					choices: [{ message: { content: "ignored" } }],
					base_resp: { status_code: 1041, status_msg: "Overloaded" },
				})
			})

			const failure = await captureError(handler.completePrompt("hello", { abortSignal: stoppedSignal }))

			expect(failure.name).not.toBe("AbortError")
			expect(failure.message).toBe("TestProvider API Error (1041): Overloaded")
		})

		it("resolves the content when a completed response carries no base_resp", async () => {
			// The success path beside the row above: reordering the guard must not swallow a plain
			// completion, and no envelope member means no verdict to report.
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "answer" } }] })

			await expect(handler.completePrompt("hello")).resolves.toBe("answer")
		})

		it("keeps the abort contract when a stopped completion carries no verdict", async () => {
			// Counterpart of the row above: with no terminal provider verdict in hand, the caller's
			// stop is still the failure the caller asked for, with the Task.ts abort contract.
			const controller = new AbortController()
			// Emulate the SDK: the pending request rejects when its signal aborts, so the stop below,
			// and not the request itself, settles the completion.
			mockCreate.mockImplementationOnce(
				() =>
					new Promise<never>((_resolve, reject) => {
						controller.signal.addEventListener("abort", () => reject(new APIUserAbortError()), {
							once: true,
						})
					}),
			)

			const requestPromise = handler.completePrompt("test prompt", { abortSignal: controller.signal })

			controller.abort()

			const failure = await captureError(requestPromise)

			expect(failure.name).toBe("AbortError")
			expect(failure.message).toBe("The TestProvider request was aborted")
		})
	})
})
