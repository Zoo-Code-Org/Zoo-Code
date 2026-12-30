// npx vitest run api/providers/__tests__/base-openai-compatible-provider.spec.ts

import { Anthropic } from "@anthropic-ai/sdk"

import { type ModelInfo, openAiModelInfoSaneDefaults } from "@roo-code/types"

import { BaseOpenAiCompatibleProvider } from "../base-openai-compatible-provider"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"

// Create mock functions
const mockCreate = vi.fn()

// Mock OpenAI module
vi.mock("openai", () => ({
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

			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: "some/custom-model-not-in-list" }))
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
