// npx vitest run src/api/providers/__tests__/opencode-go.spec.ts

// Mock vscode first to avoid import errors
vitest.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue?: unknown) => defaultValue,
		}),
	},
}))

import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import {
	opencodeGoDefaultModelId,
	opencodeGoModels,
	isOpencodeGoAnthropicFormatModel,
	isOpencodeGoResponsesFormatModel,
} from "@roo-code/types"

import { OpencodeGoHandler } from "../opencode-go"
import { getModels } from "../fetchers/modelCache"
import { ApiHandlerOptions } from "../../../shared/api"
import { Package } from "../../../shared/package"
import type { ApiStreamChunk, ApiStreamUsageChunk } from "../../transform/stream"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"

vitest.mock("openai")
vitest.mock("delay", () => ({
	default: vitest.fn(function () {
		return Promise.resolve()
	}),
}))
vitest.mock("../fetchers/modelCache", () => ({
	getModels: vitest.fn().mockImplementation(function () {
		return Promise.resolve({
			// Use the native registry entry so capability flags (reasoning
			// effort, preserveReasoning, prompt cache) are exercised.
			"glm-5.1": { ...opencodeGoModels["glm-5.1"] },
			// Anthropic-format model used to exercise the /v1/messages path.
			"qwen3.7-max": { ...opencodeGoModels["qwen3.7-max"] },
			"qwen3.8-max": { ...opencodeGoModels["qwen3.8-max"] },
			"qwen4-max": { ...opencodeGoModels["qwen4-max"] },
			// Responses-format models (Zoo-Code-Org/Zoo-Code#1431 and issue #1979).
			"gpt-5.6-luna": { ...opencodeGoModels["gpt-5.6-luna"] },
			"gpt-6-luna": { ...opencodeGoModels["gpt-6-luna"] },
			"grok-4.6": { ...opencodeGoModels["grok-4.6"] },
			"muse-spark-1.3-contributor": { ...opencodeGoModels["muse-spark-1.3-contributor"] },
			"muse-spark-1.2-contributor": { ...opencodeGoModels["muse-spark-1.2-contributor"] },
		})
	}),
	refreshModels: vitest.fn().mockImplementation(function () {
		return Promise.resolve({
			"glm-5.1": { ...opencodeGoModels["glm-5.1"] },
			"qwen3.7-max": { ...opencodeGoModels["qwen3.7-max"] },
			"qwen3.8-max": { ...opencodeGoModels["qwen3.8-max"] },
			"qwen4-max": { ...opencodeGoModels["qwen4-max"] },
			"gpt-5.6-luna": { ...opencodeGoModels["gpt-5.6-luna"] },
			"gpt-6-luna": { ...opencodeGoModels["gpt-6-luna"] },
			"grok-4.6": { ...opencodeGoModels["grok-4.6"] },
			"muse-spark-1.3-contributor": { ...opencodeGoModels["muse-spark-1.3-contributor"] },
			"muse-spark-1.2-contributor": { ...opencodeGoModels["muse-spark-1.2-contributor"] },
		})
	}),
	getModelsFromCache: vitest.fn().mockReturnValue(undefined),
}))

const mockCreate = vitest.fn()
const mockAnthropicCreate = vitest.fn()
const mockResponsesCreate = vitest.fn()

;(OpenAI as any).mockImplementation(function () {
	return {
		chat: { completions: { create: mockCreate } },
		responses: { create: mockResponsesCreate },
	}
})

vitest.mock("@anthropic-ai/sdk", () => ({
	Anthropic: vitest.fn(function () {
		return {
			messages: {
				create: mockAnthropicCreate,
			},
		}
	}),
}))

const isUsageChunk = (chunk: ApiStreamChunk): chunk is ApiStreamUsageChunk => chunk.type === "usage"

describe("OpencodeGoHandler", () => {
	const mockOptions: ApiHandlerOptions = {
		opencodeGoApiKey: "test-key",
		opencodeGoModelId: "glm-5.1",
	}

	beforeEach(() => {
		clearAllMocks()
		mockCreate.mockClear()
		mockAnthropicCreate.mockClear()
		mockResponsesCreate.mockClear()
	})

	it("initializes the OpenAI client with the Opencode Go base URL and key", () => {
		const handler = new OpencodeGoHandler(mockOptions)
		expect(handler).toBeInstanceOf(OpencodeGoHandler)
		expect(OpenAI).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://opencode.ai/zen/go/v1",
				apiKey: "test-key",
				defaultHeaders: expect.objectContaining({ "User-Agent": `ZooCode/${Package.version}` }),
			}),
		)
	})

	it("initializes an Anthropic client rooted at /zen/go (SDK appends /v1/messages)", () => {
		new OpencodeGoHandler(mockOptions)
		expect(Anthropic).toHaveBeenCalledWith(
			expect.objectContaining({
				// The Anthropic SDK posts to `/v1/messages`, so the base URL must
				// NOT include the trailing `/v1` used by the OpenAI client.
				baseURL: "https://opencode.ai/zen/go",
				apiKey: "test-key",
				defaultHeaders: expect.objectContaining({ "User-Agent": `ZooCode/${Package.version}` }),
			}),
		)
	})

	describe("fetchModel", () => {
		it("returns the configured model info with native capability flags", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const result = await handler.fetchModel()
			expect(result.id).toBe("glm-5.1")
			// Native registry values for glm-5.1.
			expect(result.info.maxTokens).toBe(131_072)
			expect(result.info.contextWindow).toBe(204_800)
			expect(result.info.supportsPromptCache).toBe(true)
			expect(result.info.supportsReasoningEffort).toEqual(["disable", "medium"])
			expect(result.info.preserveReasoning).toBe(true)
			expect(result.info.supportsMaxTokens).toBe(true)
		})

		it("falls back to the default model id when none is configured", async () => {
			const handler = new OpencodeGoHandler({ opencodeGoApiKey: "test-key" })
			const result = await handler.fetchModel()
			expect(result.id).toBe(opencodeGoDefaultModelId)
		})
	})

	describe("createMessage", () => {
		beforeEach(() => {
			mockCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									content: "Hello",
									reasoning_content: "thinking…",
									tool_calls: [
										{
											index: 0,
											id: "call_1",
											function: { name: "read_file", arguments: '{"path":' },
										},
									],
								},
								index: 0,
							},
						],
						usage: null,
					},
					{
						choices: [{ delta: {}, index: 0 }],
						usage: {
							prompt_tokens: 12,
							completion_tokens: 7,
							total_tokens: 19,
							prompt_tokens_details: { cached_tokens: 4 },
						},
					},
				]),
			)
		})

		it("streams text, reasoning, tool-call and usage chunks", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("You are helpful.", messages))

			expect(chunks).toContainEqual({ type: "text", text: "Hello" })
			expect(chunks).toContainEqual({ type: "reasoning", text: "thinking…" })
			expect(chunks).toContainEqual({
				type: "tool_call_partial",
				index: 0,
				id: "call_1",
				name: "read_file",
				arguments: '{"path":',
			})
			expect(chunks).toContainEqual({
				type: "usage",
				inputTokens: 12,
				outputTokens: 7,
				cacheReadTokens: 4,
			})
		})

		it("yields one usage event with the last chunk totals when chunks repeat usage", async () => {
			// DeepSeek-style stream: several chunks repeat the request's full
			// usage totals (issue 1365). Only the last one may be recorded.
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "Hel" }, index: 0 }],
						usage: {
							prompt_tokens: 4,
							completion_tokens: 2,
							total_tokens: 6,
							prompt_tokens_details: { cached_tokens: 1 },
						},
					},
					{
						choices: [{ delta: { content: "lo" }, index: 0 }],
						usage: {
							prompt_tokens: 4,
							completion_tokens: 5,
							total_tokens: 9,
							prompt_tokens_details: { cached_tokens: 1 },
						},
					},
					{
						choices: [{ delta: {}, index: 0 }],
						usage: {
							prompt_tokens: 4,
							completion_tokens: 7,
							total_tokens: 11,
							prompt_tokens_details: { cached_tokens: 2 },
						},
					},
					// A trailing chunk without usage must not clear the stash:
					// the last non-null totals still win.
					{ choices: [{ delta: {}, index: 0 }], usage: null },
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))
			const usageChunks = chunks.filter(isUsageChunk)

			expect(usageChunks).toStrictEqual([{ type: "usage", inputTokens: 4, outputTokens: 7, cacheReadTokens: 2 }])
		})

		it("emits no usage event when no chunk carries usage", async () => {
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "Hi" }, index: 0 }], usage: null },
					{ choices: [{ delta: {}, index: 0 }], usage: null },
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			// The post-loop guard must run its false branch too: a stream
			// without usage totals emits nothing, not a zeroed event.
			expect(chunks.filter(isUsageChunk)).toStrictEqual([])
		})

		it("emits the stashed usage before a mid-stream error propagates", async () => {
			// A stream that dies after a usage chunk must still account the
			// failed request: the stored usage reaches Task before the error.
			const failure = new Error("stream died")
			mockCreate.mockImplementationOnce(async () =>
				(async function* () {
					yield {
						choices: [{ delta: { content: "Hel" }, index: 0 }],
						usage: {
							prompt_tokens: 4,
							completion_tokens: 2,
							total_tokens: 6,
							prompt_tokens_details: { cached_tokens: 1 },
						},
					}
					throw failure
				})(),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks: ApiStreamChunk[] = []
			let caught: unknown
			try {
				for await (const chunk of handler.createMessage("sys", messages)) {
					chunks.push(chunk)
				}
			} catch (error) {
				caught = error
			}

			// The error still surfaces, and exactly one usage event was
			// delivered before it, with the stashed chunk totals.
			expect(caught).toBe(failure)
			expect(chunks.filter(isUsageChunk)).toStrictEqual([
				{ type: "usage", inputTokens: 4, outputTokens: 2, cacheReadTokens: 1 },
			])
		})

		it("emits an exact zeroed usage event for a partial usage object", async () => {
			// A partial usage object ({} is truthy, so it is stashed) must
			// normalize to exact zeros via the `|| 0` fallbacks, never
			// undefined tokens into the Task accumulator.
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([{ choices: [{ delta: { content: "Hi" }, index: 0 }], usage: {} }]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks.filter(isUsageChunk)).toStrictEqual([
				{ type: "usage", inputTokens: 0, outputTokens: 0, cacheReadTokens: undefined },
			])
		})

		it("still throws the stream error when no chunk carried usage", async () => {
			// The rethrow must not be gated on having a stashed usage: with
			// no usage the error still propagates and no usage event appears.
			const failure = new Error("died before usage")
			mockCreate.mockImplementationOnce(async () =>
				(async function* () {
					yield { choices: [{ delta: { content: "Hel" }, index: 0 }], usage: null }
					throw failure
				})(),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks: ApiStreamChunk[] = []
			let caught: unknown
			try {
				for await (const chunk of handler.createMessage("sys", messages)) {
					chunks.push(chunk)
				}
			} catch (error) {
				caught = error
			}

			expect(caught).toBe(failure)
			expect(chunks.filter(isUsageChunk)).toStrictEqual([])
		})

		it.each([0, ""] satisfies unknown[])(
			"rethrows a falsy thrown value after emitting the stashed usage (%j)",
			async (falsy) => {
				// The error path must not gate on the thrown value's
				// truthiness: the stashed usage is emitted, then the exact
				// falsy value propagates.
				mockCreate.mockImplementationOnce(async () =>
					(async function* () {
						yield {
							choices: [{ delta: { content: "Hel" }, index: 0 }],
							usage: {
								prompt_tokens: 4,
								completion_tokens: 2,
								total_tokens: 6,
								prompt_tokens_details: { cached_tokens: 1 },
							},
						}
						throw falsy
					})(),
				)

				const handler = new OpencodeGoHandler(mockOptions)
				const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

				const chunks: ApiStreamChunk[] = []
				let caught: unknown
				let didThrow = false
				try {
					for await (const chunk of handler.createMessage("sys", messages)) {
						chunks.push(chunk)
					}
				} catch (error) {
					didThrow = true
					caught = error
				}

				expect(didThrow).toBe(true)
				expect(caught).toStrictEqual(falsy)
				expect(chunks.filter(isUsageChunk)).toStrictEqual([
					{ type: "usage", inputTokens: 4, outputTokens: 2, cacheReadTokens: 1 },
				])
			},
		)

		it("emits no trailing usage when the consumer cancels mid-stream", async () => {
			// Parity pin (thread 4923175116): on consumer return() the
			// generator stops at the suspended loop yield, so the post-loop
			// usage yield never runs. base-openai-compatible-provider.ts
			// behaves the same way (stash in loop, yield after the loop).
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "Hel" }, index: 0 }],
						usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
					},
					{
						choices: [{ delta: { content: "lo" }, index: 0 }],
						usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
					},
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			const stream = handler.createMessage("sys", messages)
			const iterator = stream[Symbol.asyncIterator]()

			// Read both text deltas, then cancel while the generator is
			// suspended inside its loop: nothing after the loop — including
			// the stashed-usage yield — may run, and no usage event may have
			// been delivered along the way.
			const collected: ApiStreamChunk[] = []
			for (let i = 0; i < 2; i++) {
				const next = await iterator.next()
				expect(next.done).toBe(false)
				if (!next.done) collected.push(next.value)
			}
			expect(collected.map((c) => c.type)).toStrictEqual(["text", "text"])

			await iterator.return(undefined)

			const after = await iterator.next()
			expect(after.done).toBe(true)
			expect(collected.filter(isUsageChunk)).toStrictEqual([])
		})

		// Procedure 10 property test (docs/architecture/tla/AGENTS.md): from the
		// OneRequestOneUsageTotal sentence — at most one usage event per request,
		// equal to the last usage — over every usage placement shape.
		it.each([
			{
				name: "none",
				chunks: [
					{ choices: [{ delta: { content: "a" }, index: 0 }], usage: null },
					{ choices: [{ delta: {}, index: 0 }], usage: null },
				],
				expected: [] as {
					type: "usage"
					inputTokens: number
					outputTokens: number
					cacheReadTokens: undefined
				}[],
			},
			{
				name: "final only",
				chunks: [
					{ choices: [{ delta: { content: "a" }, index: 0 }], usage: null },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
					},
				],
				expected: [{ type: "usage", inputTokens: 12, outputTokens: 7, cacheReadTokens: undefined }],
			},
			{
				name: "every chunk",
				chunks: [
					{
						choices: [{ delta: { content: "a" }, index: 0 }],
						usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
					},
					{
						choices: [{ delta: { content: "b" }, index: 0 }],
						usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
					},
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 4, completion_tokens: 7, total_tokens: 11 },
					},
				],
				expected: [{ type: "usage", inputTokens: 4, outputTokens: 7, cacheReadTokens: undefined }],
			},
			{
				name: "mixed",
				chunks: [
					{ choices: [{ delta: { content: "a" }, index: 0 }], usage: null },
					{
						choices: [{ delta: { content: "b" }, index: 0 }],
						usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
					},
					{ choices: [{ delta: {}, index: 0 }], usage: null },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 9, completion_tokens: 8, total_tokens: 17 },
					},
				],
				expected: [{ type: "usage", inputTokens: 9, outputTokens: 8, cacheReadTokens: undefined }],
			},
		])("yields at most one usage event equal to the last usage ($name placement)", async ({ chunks, expected }) => {
			mockCreate.mockImplementationOnce(async () => asyncStreamFrom(chunks))

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const result = await collectStream(handler.createMessage("sys", messages))

			expect(result.filter(isUsageChunk)).toStrictEqual(expected)
		})

		it("requests a streaming completion with usage included and native max tokens", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs).toMatchObject({
				model: "glm-5.1",
				stream: true,
				stream_options: { include_usage: true },
				// glm-5.1 maxTokens (131_072) is clamped to 20% of its 204_800
				// context window => 40_960.
				max_completion_tokens: 40_960,
				temperature: expect.any(Number),
			})
		})

		it("sends the stable conversation ID to chat completions", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages, { taskId: "conversation-123" }))

			expect(mockCreate.mock.calls[0][1]?.headers).toMatchObject({
				"x-opencode-session": "conversation-123",
			})
		})

		it("falls back to a stable per-instance session ID when no taskId is provided", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const sessionId = mockCreate.mock.calls[0][1]?.headers["x-opencode-session"]
			expect(sessionId).toEqual(expect.any(String))

			// The same handler instance reuses its session ID across requests.
			await collectStream(handler.createMessage("sys", messages))
			expect(mockCreate.mock.calls[1][1]?.headers["x-opencode-session"]).toBe(sessionId)
		})

		it("forwards the model's default reasoning_effort for reasoning-capable models", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			await collectStream(handler.createMessage("sys", messages))

			// glm-5.1 advertises supportsReasoningEffort with a default of "medium".
			const callArgs = mockCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs).toMatchObject({
				model: "glm-5.1",
				reasoning_effort: "medium",
			})
		})

		it("omits reasoning_effort when the user disables reasoning", async () => {
			const handler = new OpencodeGoHandler({ ...mockOptions, reasoningEffort: "disable" })
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.reasoning_effort).toBeUndefined()
		})

		it("uses convertToR1Format for preserveReasoning models to keep interleaved thinking", async () => {
			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: [{ type: "text", text: "Hi" }],
				},
			]
			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockCreate.mock.calls[0][0] as { messages: Array<{ role: string }> }
			// The system prompt is prepended, then the R1-converted user message.
			expect(callArgs.messages[0]).toEqual({ role: "system", content: "sys" })
			// convertToR1Format keeps a single user turn as one user message.
			expect(callArgs.messages.filter((m) => m.role === "user")).toHaveLength(1)
		})

		it("streams reasoning chunks from delta.reasoning_content", async () => {
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: { reasoning_content: "thinking..." }, index: 0 }] },
					{ choices: [{ delta: { content: "answer" }, index: 0 }] },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks).toContainEqual({ type: "reasoning", text: "thinking..." })
		})

		it("falls back to delta.reasoning when reasoning_content is absent", async () => {
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: { reasoning: "router-style thought" }, index: 0 }] },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks).toContainEqual({ type: "reasoning", text: "router-style thought" })
		})

		it("prefers delta.reasoning_content over delta.reasoning when both are present", async () => {
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{
						choices: [
							{
								delta: {
									reasoning_content: "primary thought",
									reasoning: "fallback thought",
								},
								index: 0,
							},
						],
					},
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			const reasoningChunks = chunks.filter((chunk) => chunk.type === "reasoning")
			expect(reasoningChunks).toEqual([{ type: "reasoning", text: "primary thought" }])
		})

		it("uses convertToOpenAiMessages for non-preserveReasoning models", async () => {
			// kimi-k2.6 has no preserveReasoning flag, so messages bypass
			// convertToR1Format and go through the plain OpenAI converter.
			vitest.mocked(getModels).mockImplementationOnce(async () => ({
				"kimi-k2.6": { ...opencodeGoModels["kimi-k2.6"] },
			}))
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "Hi" }, index: 0 }] },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				]),
			)

			const handler = new OpencodeGoHandler({ ...mockOptions, opencodeGoModelId: "kimi-k2.6" })
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockCreate.mock.calls[0][0] as { messages: Array<{ role: string }> }
			expect(callArgs.messages[0]).toEqual({ role: "system", content: "sys" })
			// A single user turn stays a single user message after OpenAI conversion.
			expect(callArgs.messages.filter((m) => m.role === "user")).toHaveLength(1)
		})

		it("preserves reasoning across a tool-call continuation for MiMo V2.6 Flash", async () => {
			// Xiaomi's deep-thinking guide requires the reasoning from the assistant
			// turn to be passed back on the tool-call continuation. MiMo V2.6 must
			// therefore convert through convertToR1Format (preserveReasoning) and
			// keep the reasoning -> tool_call -> tool_result history intact.
			vitest.mocked(getModels).mockImplementationOnce(async () => ({
				"mimo-v2.6-flash": { ...opencodeGoModels["mimo-v2.6-flash"] },
			}))
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "Done" }, index: 0 }] },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					},
				]),
			)

			const handler = new OpencodeGoHandler({ ...mockOptions, opencodeGoModelId: "mimo-v2.6-flash" })
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "Read the config file" },
				{
					role: "assistant",
					content: [
						{ type: "text", text: "I will read it." },
						{ type: "tool_use", id: "call_mimo_1", name: "read_file", input: { path: "config.json" } },
					],
					reasoning_content: "The user wants the config contents.",
				} as Anthropic.Messages.MessageParam,
				{
					role: "user",
					content: [
						{ type: "tool_result", tool_use_id: "call_mimo_1", content: '{"a":1}' },
						{ type: "text", text: "<environment_details>cwd: /repo</environment_details>" },
					],
				},
			]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockCreate.mock.calls[0][0] as {
				model: string
				messages: Array<Record<string, unknown>>
			}
			expect(callArgs.model).toBe("mimo-v2.6-flash")

			// Index 0 is the system prompt; the converted history follows it.
			expect(callArgs.messages[0]).toEqual({ role: "system", content: "sys" })
			const [, userMessage, assistantMessage, toolMessage] = callArgs.messages
			expect(userMessage).toEqual({ role: "user", content: "Read the config file" })
			// The assistant turn keeps both its reasoning and its tool call.
			expect(assistantMessage).toMatchObject({
				role: "assistant",
				reasoning_content: "The user wants the config contents.",
			})
			expect(assistantMessage.tool_calls).toEqual([
				{
					id: "call_mimo_1",
					type: "function",
					function: { name: "read_file", arguments: '{"path":"config.json"}' },
				},
			])
			// The tool result follows as a tool message, with the trailing
			// environment details merged in so no user turn drops the reasoning.
			expect(toolMessage).toEqual({
				role: "tool",
				tool_call_id: "call_mimo_1",
				content: '{"a":1}\n\n<environment_details>cwd: /repo</environment_details>',
			})
			expect(callArgs.messages.filter((message) => message.role === "user")).toHaveLength(1)
		})

		it("emits a usage chunk with zeroed tokens when the stream reports no usage", async () => {
			mockCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: { content: "Hi" }, index: 0 }] },
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
					},
				]),
			)

			const handler = new OpencodeGoHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks).toContainEqual({ type: "usage", inputTokens: 0, outputTokens: 0 })
		})

		it("honors includeMaxTokens/modelMaxTokens override for max_completion_tokens", async () => {
			const handler = new OpencodeGoHandler({ ...mockOptions, includeMaxTokens: true, modelMaxTokens: 999 })
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_completion_tokens).toBe(999)
		})
	})

	describe("completePrompt", () => {
		it("returns the message content for a non-streaming completion", async () => {
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "the answer" } }] })
			const handler = new OpencodeGoHandler(mockOptions)
			expect(await handler.completePrompt("ping")).toBe("the answer")
			const callArgs = mockCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs).toMatchObject({
				model: "glm-5.1",
				stream: false,
				// glm-5.1 maxTokens (131_072) clamped to 20% of 204_800 => 40_960.
				max_completion_tokens: 40_960,
				reasoning_effort: "medium",
			})
		})

		it("wraps errors with an Opencode Go-specific message", async () => {
			mockCreate.mockRejectedValue(new Error("boom"))
			const handler = new OpencodeGoHandler(mockOptions)
			await expect(handler.completePrompt("ping")).rejects.toThrow("Opencode Go completion error: boom")
		})

		it("rethrows non-Error values unchanged", async () => {
			mockCreate.mockRejectedValue("not an error")
			const handler = new OpencodeGoHandler(mockOptions)
			await expect(handler.completePrompt("ping")).rejects.toBe("not an error")
		})

		it("returns an empty string when no content is returned", async () => {
			mockCreate.mockResolvedValue({ choices: [] })
			const handler = new OpencodeGoHandler(mockOptions)
			expect(await handler.completePrompt("ping")).toBe("")
		})

		it("honors includeMaxTokens/modelMaxTokens override for max_completion_tokens", async () => {
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "ok" } }] })
			const handler = new OpencodeGoHandler({ ...mockOptions, includeMaxTokens: true, modelMaxTokens: 4321 })
			await handler.completePrompt("ping")
			const callArgs = mockCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_completion_tokens).toBe(4321)
		})

		it("sends the per-instance session ID on non-streaming completions", async () => {
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "ok" } }] })
			const handler = new OpencodeGoHandler(mockOptions)

			await handler.completePrompt("ping")
			const sessionId = mockCreate.mock.calls[0][1]?.headers["x-opencode-session"]
			expect(sessionId).toEqual(expect.any(String))

			// completePrompt has no taskId metadata, so the per-instance ID is
			// reused across calls on the same handler.
			await handler.completePrompt("ping")
			expect(mockCreate.mock.calls[1][1]?.headers["x-opencode-session"]).toBe(sessionId)
		})
	})

	describe("Anthropic-format models (qwen3.7-max)", () => {
		// qwen3.7-max is only reachable via the Anthropic Messages endpoint
		// (/v1/messages); sending it to /v1/chat/completions is what produces
		// "401 Model qwen3.7-max is not supported for format oa-compat".
		const anthropicOptions: ApiHandlerOptions = {
			opencodeGoApiKey: "test-key",
			opencodeGoModelId: "qwen3.7-max",
		}

		beforeEach(() => {
			mockAnthropicCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{
						type: "message_start",
						message: {
							usage: {
								input_tokens: 10,
								output_tokens: 0,
								cache_creation_input_tokens: 2,
								cache_read_input_tokens: 3,
							},
						},
					},
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "text", text: "" },
					},
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
					{
						type: "content_block_start",
						index: 1,
						content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} },
					},
					{
						type: "content_block_delta",
						index: 1,
						delta: { type: "input_json_delta", partial_json: '{"path":' },
					},
					{ type: "content_block_stop", index: 1 },
					{ type: "message_delta", usage: { output_tokens: 5 } },
					{ type: "message_stop" },
				]),
			)
		})

		it("routes the request through the Anthropic /v1/messages client, not chat completions", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs).toMatchObject({
				model: "qwen3.7-max",
				stream: true,
				system: expect.arrayContaining([expect.objectContaining({ type: "text", text: "sys" })]),
			})
			// The OpenAI chat completions endpoint must NOT be used for this model.
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("sends the stable conversation ID to the Anthropic messages endpoint", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages, { taskId: "conversation-123" }))

			expect(mockAnthropicCreate.mock.calls[0][1]?.headers).toMatchObject({
				"x-opencode-session": "conversation-123",
			})
		})

		it("falls back to a stable per-instance session ID when no taskId is provided", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const sessionId = mockAnthropicCreate.mock.calls[0][1]?.headers["x-opencode-session"]
			expect(sessionId).toEqual(expect.any(String))

			// The same handler instance reuses its session ID across requests.
			await collectStream(handler.createMessage("sys", messages))
			expect(mockAnthropicCreate.mock.calls[1][1]?.headers["x-opencode-session"]).toBe(sessionId)
		})

		it("streams text, tool-call, usage and cost chunks from the Anthropic stream", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks).toContainEqual({ type: "text", text: "Hello" })
			expect(chunks).toContainEqual({
				type: "tool_call_partial",
				index: 1,
				id: "toolu_1",
				name: "read_file",
				arguments: undefined,
			})
			expect(chunks).toContainEqual({
				type: "tool_call_partial",
				index: 1,
				id: undefined,
				name: undefined,
				arguments: '{"path":',
			})
			// message_start usage (with cache tokens) ...
			expect(chunks).toContainEqual({
				type: "usage",
				inputTokens: 10,
				outputTokens: 0,
				cacheWriteTokens: 2,
				cacheReadTokens: 3,
			})
			// ... message_delta output tokens ...
			expect(chunks).toContainEqual({ type: "usage", inputTokens: 0, outputTokens: 5 })
			// ... and a final cost chunk. Assert totalCost > 0 (not just
			// defined) so CI catches the output-token accumulation regression —
			// without accumulation the cost would be computed from
			// outputTokens: 0 and report ~$0.
			expect(chunks.some((c) => c.type === "usage" && typeof c.totalCost === "number" && c.totalCost > 0)).toBe(
				true,
			)
		})

		it("applies cache-control breakpoints when the model supports prompt caching", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "first" },
				{ role: "assistant", content: "ok" },
				{ role: "user", content: "second" },
			]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as {
				system: Array<{ cache_control?: unknown }>
				messages: Array<{ content: unknown }>
			}
			// qwen3.7-max advertises supportsPromptCache, so the system prompt
			// gets an ephemeral cache_control breakpoint.
			expect(callArgs.system[0].cache_control).toEqual({ type: "ephemeral" })
		})

		it("completePrompt uses the Anthropic messages endpoint and returns text content", async () => {
			mockAnthropicCreate.mockResolvedValue({
				content: [{ type: "text", text: "the answer" }],
			})

			const handler = new OpencodeGoHandler(anthropicOptions)
			expect(await handler.completePrompt("ping")).toBe("the answer")
			const callArgs = mockAnthropicCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs).toMatchObject({
				model: "qwen3.7-max",
				stream: false,
				messages: [{ role: "user", content: "ping" }],
				max_tokens: 16_384,
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it.each(
			["qwen3.7-max", "qwen3.8-max", "qwen4-max"].flatMap((modelId) =>
				[
					{ includeMaxTokens: false, modelMaxTokens: undefined, expected: 16_384 },
					{ includeMaxTokens: true, modelMaxTokens: undefined, expected: 16_384 },
					{ includeMaxTokens: true, modelMaxTokens: 2048, expected: 2048 },
					{ includeMaxTokens: true, modelMaxTokens: 16_384, expected: 16_384 },
					{ includeMaxTokens: true, modelMaxTokens: 16_385, expected: 16_384 },
					{ includeMaxTokens: true, modelMaxTokens: 262_144, expected: 16_384 },
				].map((settings) => ({ modelId, ...settings })),
			),
		)(
			"uses $expected tokens for $modelId single completions with slider value $modelMaxTokens",
			async ({ modelId, expected, ...settings }) => {
				mockAnthropicCreate.mockResolvedValue({ content: [{ type: "text", text: "ok" }] })
				const handler = new OpencodeGoHandler({ ...anthropicOptions, ...settings, opencodeGoModelId: modelId })

				expect(await handler.completePrompt("ping")).toBe("ok")
				expect(mockAnthropicCreate.mock.calls[0][0]).toMatchObject({
					model: modelId,
					max_tokens: expected,
					stream: false,
				})
			},
		)

		it.each([
			{ includeMaxTokens: false, modelMaxTokens: undefined, expected: 200_000 },
			{ includeMaxTokens: true, modelMaxTokens: 262_144, expected: 262_144 },
		])("uses $expected tokens for Qwen4 Max streaming", async ({ expected, ...settings }) => {
			const handler = new OpencodeGoHandler({
				...anthropicOptions,
				opencodeGoModelId: "qwen4-max",
				...settings,
			})

			await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))
			expect(mockAnthropicCreate.mock.calls[0][0]).toMatchObject({
				model: "qwen4-max",
				max_tokens: expected,
				stream: true,
			})
		})

		it("completePrompt sends the per-instance session ID via the Anthropic client default headers", async () => {
			mockAnthropicCreate.mockResolvedValue({
				content: [{ type: "text", text: "ok" }],
			})

			const handler = new OpencodeGoHandler(anthropicOptions)
			await handler.completePrompt("ping")

			// completePrompt passes no per-request options; the session header
			// is a default header on the Anthropic client (streaming overrides
			// it with taskId when available).
			expect(mockAnthropicCreate.mock.calls[0][1]).toBeUndefined()
			expect(Anthropic).toHaveBeenCalledWith(
				expect.objectContaining({
					defaultHeaders: expect.objectContaining({ "x-opencode-session": expect.any(String) }),
				}),
			)
		})

		it("completePrompt rethrows non-Error values unchanged from the Anthropic path", async () => {
			mockAnthropicCreate.mockRejectedValue("not an error")
			const handler = new OpencodeGoHandler(anthropicOptions)
			await expect(handler.completePrompt("ping")).rejects.toBe("not an error")
		})

		it("completePrompt returns an empty string when no text content is returned", async () => {
			mockAnthropicCreate.mockResolvedValue({ content: [{ type: "tool_use", id: "x", name: "n", input: {} }] })
			const handler = new OpencodeGoHandler(anthropicOptions)
			expect(await handler.completePrompt("ping")).toBe("")
		})

		it("omits tools and tool_choice from the Anthropic request when no tools are provided", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as Record<string, unknown>
			// Disable-tools path: with no tools, neither field is sent so the
			// gateway doesn't force a tool-use-only turn.
			expect(callArgs.tools).toBeUndefined()
			expect(callArgs.tool_choice).toBeUndefined()
		})

		it("includes tools and tool_choice in the Anthropic request when tools are provided", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			const tools: OpenAI.Chat.ChatCompletionTool[] = [
				{
					type: "function",
					function: {
						name: "read_file",
						description: "read a file",
						parameters: { type: "object", properties: {} },
					},
				},
			]

			await collectStream(handler.createMessage("sys", messages, { taskId: "test-task", tools }))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as Record<string, unknown>
			expect(Array.isArray(callArgs.tools)).toBe(true)
			expect((callArgs.tools as unknown[]).length).toBe(1)
			expect(callArgs.tool_choice).toBeDefined()
		})

		it("skips cache-control breakpoints when the Anthropic-format model does not support prompt caching", async () => {
			vitest.mocked(getModels).mockImplementationOnce(async () => ({
				"qwen3.7-max": { ...opencodeGoModels["qwen3.7-max"], supportsPromptCache: false },
			}))

			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "first" },
				{ role: "assistant", content: "ok" },
				{ role: "user", content: "second" },
			]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as {
				system: Array<{ cache_control?: unknown }>
				messages: Array<{ cache_control?: unknown }>
			}
			expect(callArgs.system[0].cache_control).toBeUndefined()
			expect(callArgs.messages.every((m) => m.cache_control === undefined)).toBe(true)
		})

		it("applies cache-control to the last block of array-content user messages", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: [{ type: "text", text: "first" }] },
				{ role: "assistant", content: "ok" },
				{
					role: "user",
					content: [
						{ type: "text", text: "part-a" },
						{ type: "text", text: "part-b" },
					],
				},
			]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as { messages: Array<{ content: any }> }
			const lastUserMsg = callArgs.messages[callArgs.messages.length - 1]
			const blocks = lastUserMsg.content as any[]
			// Only the final content block of the last user message is cached.
			expect(blocks[blocks.length - 1].cache_control).toEqual({ type: "ephemeral" })
			expect(blocks[0].cache_control).toBeUndefined()
		})

		it("leaves messages unchanged when there are no user messages to cache", async () => {
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "assistant", content: "only assistant" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as {
				messages: Array<{ cache_control?: unknown }>
			}
			expect(callArgs.messages.every((m) => m.cache_control === undefined)).toBe(true)
		})

		it("streams thinking content blocks and thinking deltas", async () => {
			mockAnthropicCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } },
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "thinking", thinking: "initial thought" },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "thinking_delta", thinking: " more" },
					},
					{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "answer" } },
					{
						type: "content_block_start",
						index: 2,
						content_block: { type: "thinking", thinking: "second thought" },
					},
					{ type: "message_delta", usage: { output_tokens: 3 } },
					{ type: "message_stop" },
				]),
			)

			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			// index 0 thinking block (no leading newline separator at index 0).
			expect(chunks).toContainEqual({ type: "reasoning", text: "initial thought" })
			expect(chunks).toContainEqual({ type: "reasoning", text: " more" })
			// index 1 text block gets a leading newline separator.
			expect(chunks).toContainEqual({ type: "text", text: "\n" })
			expect(chunks).toContainEqual({ type: "text", text: "answer" })
			// index 2 thinking block gets a leading newline separator.
			expect(chunks).toContainEqual({ type: "reasoning", text: "\n" })
			expect(chunks).toContainEqual({ type: "reasoning", text: "second thought" })
		})

		it("honors includeMaxTokens/modelMaxTokens override for the streaming Anthropic max_tokens", async () => {
			const handler = new OpencodeGoHandler({
				...anthropicOptions,
				includeMaxTokens: true,
				modelMaxTokens: 8192,
			})
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockAnthropicCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_tokens).toBe(8192)
		})

		it("falls back to the model max_tokens when includeMaxTokens is on but modelMaxTokens is unset", async () => {
			const handler = new OpencodeGoHandler({ ...anthropicOptions, includeMaxTokens: true })
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			// qwen3.7-max maxTokens (65_536) clamped to 20% of 1M context => 65_536.
			const callArgs = mockAnthropicCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_tokens).toBe(65_536)
		})

		it("accumulates output tokens across message_delta events into the final cost", async () => {
			mockAnthropicCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
					{ type: "message_delta", usage: { output_tokens: 4 } },
					{ type: "message_delta", usage: { output_tokens: 6 } },
					{ type: "message_stop" },
				]),
			)

			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			const costChunk = chunks.find((c) => c.type === "usage" && "totalCost" in c && c.totalCost !== undefined)
			if (!costChunk || costChunk.type !== "usage") {
				throw new Error("Expected usage chunk with cost")
			}
			// qwen3.7-max: input $2.5/M, output $7.5/M. Accumulated output
			// tokens (4 + 6 = 10) must feed the cost calc — without the
			// accumulation fix this would only reflect the 10 input tokens
			// (0.000025) instead of input + output (0.0001).
			expect(costChunk.totalCost).toBeCloseTo((10 * 2.5 + 10 * 7.5) / 1_000_000, 10)
		})

		it("does not yield a cost chunk when the stream reports no token usage", async () => {
			mockAnthropicCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
					{ type: "message_delta", usage: { output_tokens: 0 } },
					{ type: "message_stop" },
				]),
			)

			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks.some((c) => c.type === "usage" && c.totalCost !== undefined)).toBe(false)
		})

		it("completePrompt wraps Anthropic errors with an Opencode Go-specific message", async () => {
			mockAnthropicCreate.mockRejectedValue(new Error("boom"))
			const handler = new OpencodeGoHandler(anthropicOptions)
			await expect(handler.completePrompt("ping")).rejects.toThrow("Opencode Go completion error: boom")
		})

		it("wraps pre-stream Anthropic errors from createMessage with an Opencode Go-specific message", async () => {
			// Pre-stream failures (401, 429, network) reject the create() call
			// before any chunk is emitted; they must be wrapped consistently
			// with completePrompt rather than propagating raw.
			mockAnthropicCreate.mockRejectedValue(new Error("rate limited"))
			const handler = new OpencodeGoHandler(anthropicOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			await expect(async () => {
				await collectStream(handler.createMessage("sys", messages))
			}).rejects.toThrow("Opencode Go completion error: rate limited")
		})
	})

	describe("Responses-format models (gpt-5.6-luna, gpt-6-luna)", () => {
		// gpt-5.6-luna is Responses-only on the Go gateway: its chat-completions
		// adapter fails with an opaque HTTP 500 (Zoo-Code-Org/Zoo-Code#1431),
		// so the handler must route it through /v1/responses and never fall
		// back to chat completions.
		const lunaOptions: ApiHandlerOptions = {
			opencodeGoApiKey: "test-key",
			opencodeGoModelId: "gpt-5.6-luna",
		}
		const gpt6LunaOptions: ApiHandlerOptions = {
			opencodeGoApiKey: "test-key",
			opencodeGoModelId: "gpt-6-luna",
		}

		beforeEach(() => {
			mockResponsesCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{ type: "response.output_text.delta", delta: "Hello" },
					{ type: "response.reasoning_summary_text.delta", delta: "thinking" },
					{
						type: "response.completed",
						response: {
							usage: {
								input_tokens: 10,
								output_tokens: 5,
							},
						},
					},
				]),
			)
		})

		it("forwards the abort signal to the streaming Responses request", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const controller = new AbortController()
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(
				handler.createMessage("sys", messages, { taskId: "test-task", abortSignal: controller.signal }),
			)

			expect(mockResponsesCreate.mock.calls[0][1]).toEqual({
				signal: controller.signal,
				headers: { "x-opencode-session": "test-task" },
			})
		})

		it("falls back to a stable per-instance session ID when no taskId is provided", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const requestOptions = mockResponsesCreate.mock.calls[0][1] as { headers: Record<string, string> }
			const sessionId = requestOptions.headers["x-opencode-session"]
			expect(sessionId).toEqual(expect.any(String))

			// The same handler instance reuses its session ID across requests.
			await collectStream(handler.createMessage("sys", messages))
			const secondOptions = mockResponsesCreate.mock.calls[1][1] as { headers: Record<string, string> }
			expect(secondOptions.headers["x-opencode-session"]).toBe(sessionId)
		})

		it("closes the Responses iterator when the consumer stops early", async () => {
			const iterator = {
				next: vitest.fn().mockResolvedValueOnce({
					done: false,
					value: { type: "response.output_text.delta", delta: "partial" },
				}),
				return: vitest.fn().mockResolvedValue({ done: true, value: undefined }),
				[Symbol.asyncIterator]() {
					return this
				},
			}
			mockResponsesCreate.mockResolvedValue(iterator)
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			const responseStream = handler.createMessage("sys", messages)

			await expect(responseStream.next()).resolves.toEqual({
				done: false,
				value: { type: "text", text: "partial" },
			})
			await responseStream.return(undefined)

			expect(iterator.return).toHaveBeenCalledTimes(2)
		})

		it("preserves the stream error when iterator cleanup fails", async () => {
			const circular: { self?: unknown } = {}
			circular.self = circular
			const iterator = {
				next: vitest.fn().mockResolvedValueOnce({
					done: false,
					value: {
						type: "response.output_item.done",
						item: { type: "function_call", call_id: "call_1", name: "read_file", arguments: circular },
					},
				}),
				return: vitest.fn().mockRejectedValue(new Error("cleanup failed")),
				[Symbol.asyncIterator]() {
					return this
				},
			}
			mockResponsesCreate.mockResolvedValue(iterator)
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await expect(collectStream(handler.createMessage("sys", messages))).rejects.toThrow("circular")
			expect(iterator.return).toHaveBeenCalled()
		})

		it("stops an in-flight Responses iterator when its abort signal rejects the read", async () => {
			const controller = new AbortController()
			// The iterator's own listener and the request-level listener race to reject the same
			// promise, so the double is one object and the assertion below pins which rejection
			// propagated. opencode-go hands the caller's signal straight to the SDK and never
			// normalises it into a provider AbortError, so there is no provider message to assert
			// on this path: identity is the strongest statement that is true here.
			const abortDouble = new Error("request aborted")
			let rejectNext: ((reason?: unknown) => void) | undefined
			const iterator = {
				next: vitest.fn().mockImplementation(
					() =>
						new Promise((_resolve, reject) => {
							rejectNext = reject
							controller.signal.addEventListener("abort", () => reject(abortDouble), {
								once: true,
							})
						}),
				),
				return: vitest.fn().mockResolvedValue({ done: true, value: undefined }),
				[Symbol.asyncIterator]() {
					return this
				},
			}
			mockResponsesCreate.mockImplementation(async (_body: unknown, options: { signal?: AbortSignal }) => {
				options.signal?.addEventListener("abort", () => rejectNext?.(abortDouble), {
					once: true,
				})
				return iterator
			})
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			const responseStream = handler.createMessage("sys", messages, {
				taskId: "test-task",
				abortSignal: controller.signal,
			})
			const nextPromise = responseStream.next()
			await vitest.waitFor(() => expect(mockResponsesCreate).toHaveBeenCalled())
			controller.abort()

			await expect(nextPromise).rejects.toBe(abortDouble)
			expect(iterator.return).toHaveBeenCalled()
		})

		it("rethrows non-Error Responses streaming failures unchanged", async () => {
			mockResponsesCreate.mockRejectedValue("stream failure")
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await expect(collectStream(handler.createMessage("sys", messages))).rejects.toBe("stream failure")
		})

		it("routes the request through responses.create, not chat completions or Anthropic messages", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			expect(mockResponsesCreate).toHaveBeenCalledTimes(1)
			expect(mockCreate).not.toHaveBeenCalled()
			expect(mockAnthropicCreate).not.toHaveBeenCalled()
		})

		it("routes gpt-6-luna streaming through responses.create only", async () => {
			const handler = new OpencodeGoHandler(gpt6LunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks).toContainEqual({ type: "text", text: "Hello" })
			expect(mockResponsesCreate).toHaveBeenCalledWith(
				expect.objectContaining({ model: "gpt-6-luna", stream: true }),
				expect.anything(),
			)
			expect(mockCreate).not.toHaveBeenCalled()
			expect(mockAnthropicCreate).not.toHaveBeenCalled()
		})

		it("streams text and reasoning chunks from the Responses event stream", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			expect(chunks).toContainEqual({ type: "text", text: "Hello" })
			expect(chunks).toContainEqual({ type: "reasoning", text: "thinking" })
		})

		it("sends the system prompt as top-level instructions with stream/store flags", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.model).toBe("gpt-5.6-luna")
			expect(callArgs.instructions).toBe("sys")
			expect(callArgs.stream).toBe(true)
			expect(callArgs.store).toBe(false)
			const input = callArgs.input as unknown[]
			expect(input.some((item) => (item as { role?: string }).role === "system")).toBe(false)
			// No custom temperature is set, so the provider default is not sent.
			expect(callArgs.temperature).toBeUndefined()
			// No tools were provided, so no tools/tool_choice are sent.
			expect(callArgs.tools).toBeUndefined()
		})

		it("converts messages to the Responses input shape for a tool_use/tool_result round-trip", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "List the files" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } }],
				},
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file contents" }],
				},
			]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.input).toEqual([
				{ role: "user", content: [{ type: "input_text", text: "List the files" }] },
				{ type: "function_call", call_id: "toolu_1", name: "read_file", arguments: '{"path":"a.ts"}' },
				{ type: "function_call_output", call_id: "toolu_1", output: "file contents" },
			])
		})

		it("flattens Chat Completions-shaped tools into Responses function tools", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			const tools: OpenAI.Chat.ChatCompletionTool[] = [
				{
					type: "function",
					function: {
						name: "read_file",
						description: "read a file",
						parameters: { type: "object", properties: { path: { type: "string" } } },
					},
				},
			]

			await collectStream(handler.createMessage("sys", messages, { taskId: "test-task", tools }))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.tools).toEqual([
				{
					type: "function",
					name: "read_file",
					description: "read a file",
					parameters: expect.objectContaining({
						type: "object",
						additionalProperties: false,
						required: ["path"],
					}),
					strict: true,
				},
			])
			expect(callArgs.tool_choice).toBe("auto")
			expect(callArgs.parallel_tool_calls).toBe(true)
		})

		it("streams tool-call partials and emits unstreamed calls from output_item.done", async () => {
			mockResponsesCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{
						type: "response.function_call_arguments.delta",
						call_id: "call_1",
						name: "read_file",
						delta: '{"path":',
						index: 0,
					},
					{
						type: "response.output_item.done",
						item: {
							type: "function_call",
							call_id: "call_1",
							name: "read_file",
							arguments: '{"path":"a.ts"}',
						},
					},
					{
						type: "response.output_item.done",
						item: { type: "function_call", call_id: "call_2", name: "list_files", arguments: "{}" },
					},
				]),
			)

			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			const partials = chunks.filter((c) => c.type === "tool_call_partial")
			expect(partials).toHaveLength(1)
			expect(partials[0]).toMatchObject({ id: "call_1", name: "read_file", arguments: '{"path":' })

			// call_1 was streamed via deltas, so output_item.done must not
			// duplicate it; call_2 only appeared in output_item.done.
			const completes = chunks.filter((c) => c.type === "tool_call")
			expect(completes).toHaveLength(1)
			expect(completes[0]).toMatchObject({ id: "call_2", name: "list_files", arguments: "{}" })
		})

		it("emits a usage chunk with cache tokens and cost from response.completed", async () => {
			mockResponsesCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{
						type: "response.completed",
						response: {
							usage: {
								input_tokens: 100,
								output_tokens: 50,
								input_tokens_details: { cached_tokens: 40 },
								output_tokens_details: { reasoning_tokens: 20 },
							},
						},
					},
				]),
			)

			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const chunks = await collectStream(handler.createMessage("sys", messages))

			const usageChunk = chunks.find((c) => c.type === "usage")
			if (!usageChunk || usageChunk.type !== "usage") {
				throw new Error("Expected usage chunk")
			}
			expect(usageChunk.inputTokens).toBe(100)
			expect(usageChunk.outputTokens).toBe(50)
			expect(usageChunk.cacheReadTokens).toBe(40)
			expect(usageChunk.reasoningTokens).toBe(20)
			// Luna Go pricing: https://opencode.ai/docs/zen/#pricing
			// input $0.20/M, output $1.20/M, cache reads $0.02/M.
			// 60 non-cached input + 40 cached reads + 50 output tokens (under 272k).
			expect(usageChunk.totalCost).toBeCloseTo((60 * 0.2 + 40 * 0.02 + 50 * 1.2) / 1_000_000, 10)
		})

		it("supports named and string tool choices and disables parallel calls", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			const tools: OpenAI.Chat.ChatCompletionTool[] = [
				{ type: "function", function: { name: "read_file", parameters: { type: "object" } } },
			]

			await collectStream(
				handler.createMessage("sys", messages, {
					taskId: "test-task",
					tools,
					tool_choice: { type: "function", function: { name: "read_file" } },
					parallelToolCalls: false,
				}),
			)
			let callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.tool_choice).toEqual({ type: "function", name: "read_file" })
			expect(callArgs.parallel_tool_calls).toBe(false)

			mockResponsesCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
				]),
			)
			await collectStream(
				handler.createMessage("sys", messages, {
					taskId: "test-task",
					tools,
					tool_choice: "required",
				}),
			)
			callArgs = mockResponsesCreate.mock.calls[1][0] as Record<string, unknown>
			expect(callArgs.tool_choice).toBe("required")
		})

		it("omits max_output_tokens when no max token limit is available", async () => {
			mockResponsesCreate.mockImplementationOnce(async () =>
				asyncStreamFrom([
					{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
				]),
			)
			vitest.mocked(getModels).mockResolvedValueOnce({
				"gpt-5.6-luna": { ...opencodeGoModels["gpt-5.6-luna"], maxTokens: undefined },
			})
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_output_tokens).toBeUndefined()
		})

		it.each(["cache_creation_input_tokens", "cache_write_tokens"] as const)(
			"normalizes %s as cache-write usage and includes it in the total cost",
			async (cacheWriteField) => {
				mockResponsesCreate.mockImplementationOnce(async () =>
					asyncStreamFrom([
						{
							type: "response.completed",
							response: {
								usage: {
									input_tokens: 100,
									output_tokens: 50,
									[cacheWriteField]: 20,
								},
							},
						},
					]),
				)
				const handler = new OpencodeGoHandler(lunaOptions)
				const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))
				const usageChunk = chunks.find((chunk) => chunk.type === "usage")
				if (!usageChunk || usageChunk.type !== "usage") throw new Error("Expected usage chunk")
				expect(usageChunk.cacheWriteTokens).toBe(20)
				expect(usageChunk.totalCost).toBeCloseTo((80 * 0.2 + 50 * 1.2 + 20 * 0.25) / 1_000_000, 10)
			},
		)

		it("maps the model default reasoning effort to reasoning.effort", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.reasoning).toEqual({ effort: "medium" })
		})

		it("omits reasoning when the user disables reasoning effort", async () => {
			const handler = new OpencodeGoHandler({ ...lunaOptions, reasoningEffort: "disable" })
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.reasoning).toBeUndefined()
		})

		it("maps max tokens to max_output_tokens (GPT-5 models bypass the 20% clamp)", async () => {
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_output_tokens).toBe(128_000)
		})

		it("honors includeMaxTokens/modelMaxTokens override for max_output_tokens", async () => {
			const handler = new OpencodeGoHandler({ ...lunaOptions, includeMaxTokens: true, modelMaxTokens: 5_000 })
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await collectStream(handler.createMessage("sys", messages))

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_output_tokens).toBe(5_000)
		})

		it.each([{ output_text: "" }, {}])(
			"returns an empty string when completePrompt output_text is empty or absent",
			async (response) => {
				mockResponsesCreate.mockResolvedValue(response)
				const handler = new OpencodeGoHandler(lunaOptions)

				await expect(handler.completePrompt("ping")).resolves.toBe("")
			},
		)

		it("rethrows non-Error completePrompt failures unchanged", async () => {
			mockResponsesCreate.mockRejectedValue("completion failure")
			const handler = new OpencodeGoHandler(lunaOptions)

			await expect(handler.completePrompt("ping")).rejects.toBe("completion failure")
		})

		it("rejects non-streaming Responses completion when the abort signal fires", async () => {
			const controller = new AbortController()
			// One double object here too. The Responses completion path wraps every failure
			// (`opencode-go.ts:439` throws `Opencode Go completion error: <message>`), so the
			// abort surfaces as a new Error carrying the double's text behind the provider prefix,
			// not as the double and not as an AbortError. The assertion below pins that whole
			// message; a bare "abort" substring would also match a raw SDK error.
			const abortDouble = new Error("request aborted")
			const request = new Promise<never>((_resolve, reject) => {
				controller.signal.addEventListener("abort", () => reject(abortDouble), { once: true })
			})
			mockResponsesCreate.mockReturnValue(request)
			const handler = new OpencodeGoHandler(lunaOptions)
			const completion = handler.completePrompt("ping", { abortSignal: controller.signal })

			await vitest.waitFor(() => expect(mockResponsesCreate).toHaveBeenCalled())
			controller.abort()

			await expect(completion).rejects.toMatchObject({
				name: "Error",
				message: `Opencode Go completion error: ${abortDouble.message}`,
			})
		})

		it("completePrompt calls responses.create and returns output_text", async () => {
			mockResponsesCreate.mockResolvedValue({ output_text: "Hello!" })
			const handler = new OpencodeGoHandler(lunaOptions)

			const result = await handler.completePrompt("ping")

			expect(result).toBe("Hello!")
			expect(mockCreate).not.toHaveBeenCalled()
			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.model).toBe("gpt-5.6-luna")
			expect(callArgs.store).toBe(false)
			// completePrompt has no system prompt, so no instructions are sent.
			expect(callArgs.instructions).toBeUndefined()
			expect(callArgs.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "ping" }] }])
			expect(callArgs.temperature).toBeUndefined()
		})

		it("completePrompt routes gpt-6-luna through responses.create only", async () => {
			mockResponsesCreate.mockResolvedValue({ output_text: "Luna 6 response" })
			const handler = new OpencodeGoHandler(gpt6LunaOptions)

			expect(await handler.completePrompt("ping")).toBe("Luna 6 response")

			expect(mockResponsesCreate).toHaveBeenCalledWith(
				expect.objectContaining({ model: "gpt-6-luna", store: false }),
				expect.anything(),
			)
			expect(mockCreate).not.toHaveBeenCalled()
			expect(mockAnthropicCreate).not.toHaveBeenCalled()
		})

		it("forwards Responses-specific max_output_tokens and reasoning in completePrompt", async () => {
			mockResponsesCreate.mockResolvedValue({ output_text: "Hello!" })
			const handler = new OpencodeGoHandler({ ...lunaOptions, includeMaxTokens: true, modelMaxTokens: 7_500 })

			await handler.completePrompt("ping")

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.max_output_tokens).toBe(7_500)
			expect(callArgs.reasoning).toEqual({ effort: "medium" })
		})

		it("omits reasoning in completePrompt when reasoning effort is disabled", async () => {
			mockResponsesCreate.mockResolvedValue({ output_text: "Hello!" })
			const handler = new OpencodeGoHandler({ ...lunaOptions, reasoningEffort: "disable" })

			await handler.completePrompt("ping")

			const callArgs = mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			expect(callArgs.reasoning).toBeUndefined()
		})

		it("forwards the abort signal to the non-streaming Responses request", async () => {
			mockResponsesCreate.mockResolvedValue({ output_text: "Hello!" })
			const handler = new OpencodeGoHandler(lunaOptions)
			const controller = new AbortController()

			await handler.completePrompt("ping", { abortSignal: controller.signal })

			expect(mockResponsesCreate.mock.calls[0][1]).toEqual({
				signal: controller.signal,
				headers: { "x-opencode-session": expect.any(String) },
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("completePrompt sends the per-instance session ID to the Responses endpoint", async () => {
			mockResponsesCreate.mockResolvedValue({ output_text: "Hello!" })
			const handler = new OpencodeGoHandler(lunaOptions)

			await handler.completePrompt("ping")

			expect(mockResponsesCreate.mock.calls[0][1]?.headers).toMatchObject({
				"x-opencode-session": expect.any(String),
			})
		})

		it("completePrompt wraps errors with an Opencode Go-specific message", async () => {
			mockResponsesCreate.mockRejectedValue(new Error("boom"))
			const handler = new OpencodeGoHandler(lunaOptions)
			await expect(handler.completePrompt("ping")).rejects.toThrow("Opencode Go completion error: boom")
		})

		it("wraps pre-stream responses.create errors from createMessage with an Opencode Go-specific message", async () => {
			mockResponsesCreate.mockRejectedValue(new Error("internal server error"))
			const handler = new OpencodeGoHandler(lunaOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]
			await expect(async () => {
				await collectStream(handler.createMessage("sys", messages))
			}).rejects.toThrow("Opencode Go completion error: internal server error")
		})

		describe("temperature (Zoo-Code-Org/Zoo-Code#2055)", () => {
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const streamRequest = async (options: ApiHandlerOptions) => {
				await collectStream(new OpencodeGoHandler(options).createMessage("sys", messages))
				return mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			}

			const completeRequest = async (options: ApiHandlerOptions) => {
				mockResponsesCreate.mockResolvedValue({ output_text: "Hello!" })
				await new OpencodeGoHandler(options).completePrompt("ping")
				return mockResponsesCreate.mock.calls[0][0] as Record<string, unknown>
			}

			const paths = [
				["streaming", streamRequest],
				["non-streaming", completeRequest],
			] as const

			describe.each(paths)("%s request", (_path, sendRequest) => {
				it.each([
					["grok-4.6", undefined],
					["muse-spark-1.3-contributor", undefined],
					["muse-spark-1.2-contributor", undefined],
					["gpt-5.6-luna", "none"],
					["gpt-6-luna", "none"],
				] as const)("forwards a custom temperature for %s (effort %s)", async (modelId, reasoningEffort) => {
					const callArgs = await sendRequest({
						opencodeGoApiKey: "test-key",
						opencodeGoModelId: modelId,
						modelTemperature: 0.37,
						...(reasoningEffort && { reasoningEffort }),
					})

					// The value keeps the UI's 0.01 resolution.
					expect(callArgs.temperature).toBe(0.37)
				})

				it.each([
					["grok-4.6", "low"],
					["grok-4.6", "high"],
					["muse-spark-1.3-contributor", "minimal"],
					["muse-spark-1.2-contributor", "high"],
				] as const)(
					"forwards a custom temperature for %s with explicit effort %s",
					async (modelId, reasoningEffort) => {
						const callArgs = await sendRequest({
							opencodeGoApiKey: "test-key",
							opencodeGoModelId: modelId,
							modelTemperature: 0.37,
							reasoningEffort,
						})

						// Grok and Muse support does not depend on reasoning effort.
						expect(callArgs.reasoning).toEqual({ effort: reasoningEffort })
						expect(callArgs.temperature).toBe(0.37)
					},
				)

				it("omits temperature for a stale none effort when reasoning effort is switched off", async () => {
					// A saved "none" does not reach the wire while the toggle is off,
					// so the configuration is unverified and temperature is omitted.
					const callArgs = await sendRequest({
						...lunaOptions,
						modelTemperature: 0.5,
						reasoningEffort: "none",
						enableReasoningEffort: false,
					})

					expect(callArgs).not.toHaveProperty("reasoning")
					expect(callArgs).not.toHaveProperty("temperature")
				})

				it.each([
					["gpt-5.6-luna", "low"],
					["gpt-5.6-luna", "max"],
					["gpt-6-luna", "medium"],
					["gpt-6-luna", "xhigh"],
					["gpt-6-luna", "disable"],
				] as const)("omits a saved temperature for %s with effort %s", async (modelId, reasoningEffort) => {
					const callArgs = await sendRequest({
						opencodeGoApiKey: "test-key",
						opencodeGoModelId: modelId,
						modelTemperature: 0.5,
						reasoningEffort,
					})

					expect(callArgs).not.toHaveProperty("temperature")
				})

				it("omits temperature 1 for a GPT Luna model with a non-none effort", async () => {
					// Temperature 1 is the only value the gateway accepted with
					// reasoning, but it is the model default, so it is omitted.
					const callArgs = await sendRequest({
						opencodeGoApiKey: "test-key",
						opencodeGoModelId: "gpt-5.6-luna",
						modelTemperature: 1,
						reasoningEffort: "high",
					})

					expect(callArgs).not.toHaveProperty("temperature")
				})

				it("omits a saved temperature for a GPT Luna model on its default effort", async () => {
					const callArgs = await sendRequest({ ...gpt6LunaOptions, modelTemperature: 0.5 })

					expect(callArgs.reasoning).toEqual({ effort: "medium" })
					expect(callArgs).not.toHaveProperty("temperature")
				})

				it.each([undefined, null])(
					"omits temperature when no custom value is set (%s)",
					async (modelTemperature) => {
						const callArgs = await sendRequest({
							opencodeGoApiKey: "test-key",
							opencodeGoModelId: "grok-4.6",
							modelTemperature,
						})

						expect(callArgs).not.toHaveProperty("temperature")
					},
				)

				it("forwards temperature 0 as an explicit custom value", async () => {
					const callArgs = await sendRequest({
						opencodeGoApiKey: "test-key",
						opencodeGoModelId: "grok-4.6",
						modelTemperature: 0,
					})

					expect(callArgs.temperature).toBe(0)
				})
			})
		})

		it("classifies documented Responses models as Responses-format and other models as not", () => {
			expect(isOpencodeGoResponsesFormatModel("gpt-5.6-luna")).toBe(true)
			expect(isOpencodeGoResponsesFormatModel("gpt-6-luna")).toBe(true)
			expect(isOpencodeGoResponsesFormatModel("grok-4.5")).toBe(false)
			expect(isOpencodeGoResponsesFormatModel("grok-4.6")).toBe(true)
			expect(isOpencodeGoResponsesFormatModel("muse-spark-1.3-contributor")).toBe(true)
			expect(isOpencodeGoResponsesFormatModel("muse-spark-1.2-contributor")).toBe(true)
			expect(isOpencodeGoResponsesFormatModel("glm-5.3")).toBe(false)
			expect(isOpencodeGoResponsesFormatModel("qwen3.7-max")).toBe(false)
			expect(isOpencodeGoResponsesFormatModel("some-unknown-model")).toBe(false)
		})
	})

	describe("isOpencodeGoAnthropicFormatModel", () => {
		it("classifies Qwen and MiniMax Go models as Anthropic-format", () => {
			expect(isOpencodeGoAnthropicFormatModel("qwen3.8-flash")).toBe(true)
			expect(isOpencodeGoAnthropicFormatModel("qwen3.7-max")).toBe(true)
			expect(isOpencodeGoAnthropicFormatModel("qwen3.7-plus")).toBe(true)
			expect(isOpencodeGoAnthropicFormatModel("qwen3.6-plus")).toBe(true)
			expect(isOpencodeGoAnthropicFormatModel("minimax-m3")).toBe(true)
			expect(isOpencodeGoAnthropicFormatModel("minimax-m2.7")).toBe(true)
			expect(isOpencodeGoAnthropicFormatModel("minimax-m2.5")).toBe(true)
		})

		it("classifies OpenAI-compatible Go models as non-Anthropic-format", () => {
			expect(isOpencodeGoAnthropicFormatModel("glm-5.3")).toBe(false)
			expect(isOpencodeGoAnthropicFormatModel("kimi-k2.6")).toBe(false)
			expect(isOpencodeGoAnthropicFormatModel("deepseek-v4-pro")).toBe(false)
			expect(isOpencodeGoAnthropicFormatModel("mimo-v2.5")).toBe(false)
			expect(isOpencodeGoAnthropicFormatModel("qwen3.5-plus")).toBe(false)
		})

		it("defaults unknown model IDs to the OpenAI-compatible format", () => {
			expect(isOpencodeGoAnthropicFormatModel("some-unknown-model")).toBe(false)
		})
	})
})
