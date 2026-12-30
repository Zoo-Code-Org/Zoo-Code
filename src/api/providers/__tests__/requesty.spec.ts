// npx vitest run api/providers/__tests__/requesty.spec.ts

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}))

const MOCK_TIMEOUT_MS = 300_000

import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { providerIdentifiers, requestyDefaultModelInfo } from "@roo-code/types"
import type { ModelRecord } from "@roo-code/types"

import { getModels } from "../fetchers/modelCache"
import { RequestyHandler } from "../requesty"
import { Package } from "../../../shared/package"
import { ApiHandlerCreateMessageMetadata } from "../../index"
import { makeApiHandlerOptions, makeCreateMessageMetadata } from "../../../test-utils/api"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"
import { withSettleGuard } from "../../../test-utils/settle-guard"
import { flushMacrotasks } from "../../../test-utils/timers"

const mockCreate = vitest.fn()

vitest.mock("openai", () => {
	return {
		default: vitest.fn().mockImplementation(function () {
			return {
				chat: {
					completions: {
						create: mockCreate,
					},
				},
			}
		}),
	}
})

vitest.mock("delay", () => ({
	default: vitest.fn(function () {
		return Promise.resolve()
	}),
}))

vitest.mock("../fetchers/modelCache", () => ({
	getModels: vitest.fn().mockImplementation(function () {
		return Promise.resolve({
			"coding/claude-4-sonnet": {
				maxTokens: 8192,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude 4 Sonnet",
			},
			"anthropic/claude-fable-5": {
				maxTokens: 128000,
				contextWindow: 1000000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningBudget: true,
				supportsReasoningBinary: true,
				supportsTemperature: false,
				inputPrice: 10,
				outputPrice: 50,
				cacheWritesPrice: 12.5,
				cacheReadsPrice: 1,
				description: "Claude Fable 5",
			},
			"anthropic/claude-fable-5.1": {
				maxTokens: 128000,
				contextWindow: 1000000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningBudget: true,
				supportsReasoningBinary: true,
				supportsTemperature: false,
				inputPrice: 10,
				outputPrice: 50,
				cacheWritesPrice: 12.5,
				cacheReadsPrice: 0.25,
				description: "Claude Fable 5.1",
			},
			"anthropic/claude-sonnet-5": {
				maxTokens: 128000,
				contextWindow: 1000000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningBudget: true,
				supportsReasoningBinary: true,
				supportsTemperature: false,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude Sonnet 5",
			},
			"anthropic/claude-sonnet-5-5": {
				maxTokens: 128000,
				contextWindow: 1000000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningBudget: true,
				supportsReasoningBinary: true,
				supportsTemperature: false,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude Sonnet 5.5",
			},
			"anthropic/claude-opus-5": {
				maxTokens: 128000,
				contextWindow: 1000000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningBudget: true,
				supportsReasoningBinary: true,
				supportsTemperature: false,
				inputPrice: 5,
				outputPrice: 25,
				cacheWritesPrice: 6.25,
				cacheReadsPrice: 0.5,
				description: "Claude Opus 5",
			},
		})
	}),
	refreshModels: vitest.fn(async (options, handler) => {
		const { getModels } = await import("../fetchers/modelCache")
		return getModels(options, handler)
	}),
}))

describe("RequestyHandler", () => {
	it.each(["https://custom.example:bad/v1", "not-a-url", "ftp://custom.example/v1"])(
		"keeps an invalid %s handler inert before cache or authenticated client access",
		async (requestyBaseUrl) => {
			vi.mocked(OpenAI).mockClear()
			vi.mocked(getModels).mockClear()
			const handler = new RequestyHandler({ requestyBaseUrl, requestyApiKey: "custom-key" })
			expect(handler.getModel()).toBeDefined()
			await expect(handler.ensureModelFetched()).rejects.toThrow("Invalid Requesty base URL setting")
			await expect(handler.fetchModel()).rejects.toThrow("Invalid Requesty base URL")
			await expect(
				handler.fetchModels({
					provider: providerIdentifiers.requesty,
					baseUrl: requestyBaseUrl,
					apiKey: "custom-key",
				}),
			).rejects.toThrow("Invalid Requesty base URL")
			await expect(handler.createMessage("system", []).next()).rejects.toThrow("Invalid Requesty base URL")
			await expect(handler.completePrompt("prompt")).rejects.toThrow("Invalid Requesty base URL")
			expect(getModels).not.toHaveBeenCalled()
			expect(OpenAI).not.toHaveBeenCalled()
		},
	)

	it("keeps the constructed URL and key pair when the caller mutates its options", async () => {
		const options = { requestyBaseUrl: "https://original.example.invalid/v1", requestyApiKey: "original-key" }
		const handler = new RequestyHandler(options)
		options.requestyBaseUrl = "https://changed.example.invalid/v1"
		options.requestyApiKey = "changed-key"
		await handler.fetchModel()
		expect(getModels).toHaveBeenLastCalledWith(
			expect.objectContaining({ baseUrl: "https://original.example.invalid/v1", apiKey: "original-key" }),
			handler,
		)
		expect(OpenAI).toHaveBeenLastCalledWith(
			expect.objectContaining({ baseURL: "https://original.example.invalid/v1", apiKey: "original-key" }),
		)
	})

	const mockOptions = makeApiHandlerOptions({
		requestyApiKey: "test-key",
		requestyModelId: "coding/claude-4-sonnet",
	})

	// Wait on the per-request signal the SDK double was handed. The assertion stays outside the
	// promise executor, so a missing signal fails as an assertion instead of a rejection raised
	// from inside a generator body; the three doubles that settle through the signal share it.
	function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
		expect(signal).toBeInstanceOf(AbortSignal)
		// The expectation above throws first; this only narrows the type for the code below.
		if (!(signal instanceof AbortSignal)) {
			throw new Error("waitForAbort requires the signal the SDK was handed")
		}
		if (signal.aborted) {
			return Promise.resolve()
		}
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
	}

	beforeEach(() => clearAllMocks())

	it("initializes with correct options", () => {
		const handler = new RequestyHandler(mockOptions)
		expect(handler).toBeInstanceOf(RequestyHandler)

		expect(OpenAI).toHaveBeenCalledWith({
			baseURL: "https://router.requesty.ai/v1",
			apiKey: mockOptions.requestyApiKey,
			defaultHeaders: {
				"HTTP-Referer": "https://github.com/Zoo-Code-Org/Zoo-Code",
				"X-Title": "Zoo Code",
				"User-Agent": `ZooCode/${Package.version}`,
			},
			timeout: MOCK_TIMEOUT_MS,
		})
	})

	it("can use a base URL instead of the default", () => {
		const handler = new RequestyHandler({ ...mockOptions, requestyBaseUrl: "https://custom.requesty.ai/v1" })
		expect(handler).toBeInstanceOf(RequestyHandler)

		expect(OpenAI).toHaveBeenCalledWith({
			baseURL: "https://custom.requesty.ai/v1",
			apiKey: mockOptions.requestyApiKey,
			defaultHeaders: {
				"HTTP-Referer": "https://github.com/Zoo-Code-Org/Zoo-Code",
				"X-Title": "Zoo Code",
				"User-Agent": `ZooCode/${Package.version}`,
			},
			timeout: MOCK_TIMEOUT_MS,
		})
	})

	describe("fetchModel", () => {
		it("returns correct model info when options are provided", async () => {
			const handler = new RequestyHandler(mockOptions)
			const result = await handler.fetchModel()

			expect(result).toMatchObject({
				id: mockOptions.requestyModelId,
				info: {
					maxTokens: 8192,
					contextWindow: 200000,
					supportsImages: true,
					supportsPromptCache: true,
					inputPrice: 3,
					outputPrice: 15,
					cacheWritesPrice: 3.75,
					cacheReadsPrice: 0.3,
					description: "Claude 4 Sonnet",
				},
			})
		})

		it("returns default model info when options are not provided", async () => {
			const handler = new RequestyHandler({})
			const result = await handler.fetchModel()

			expect(result).toMatchObject({
				id: mockOptions.requestyModelId,
				info: {
					maxTokens: 8192,
					contextWindow: 200000,
					supportsImages: true,
					supportsPromptCache: true,
					inputPrice: 3,
					outputPrice: 15,
					cacheWritesPrice: 3.75,
					cacheReadsPrice: 0.3,
					description: "Claude 4 Sonnet",
				},
			})
		})
	})

	describe("createMessage", () => {
		it("generates correct stream chunks", async () => {
			const handler = new RequestyHandler(mockOptions)

			const mockStream = asyncStreamFrom([
				{
					id: mockOptions.requestyModelId,
					choices: [{ delta: { content: "test response" } }],
				},
				{
					id: "test-id",
					choices: [{ delta: {} }],
					usage: {
						prompt_tokens: 10,
						completion_tokens: 20,
						prompt_tokens_details: {
							caching_tokens: 5,
							cached_tokens: 2,
						},
					},
				},
			])

			mockCreate.mockResolvedValue(mockStream)

			const systemPrompt = "test system prompt"
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user" as const, content: "test message" }]

			const chunks = await collectStream(handler.createMessage(systemPrompt, messages))

			// Verify stream chunks
			expect(chunks).toHaveLength(2) // One text chunk and one usage chunk
			expect(chunks[0]).toEqual({ type: "text", text: "test response" })
			expect(chunks[1]).toEqual({
				type: "usage",
				inputTokens: 10,
				outputTokens: 20,
				cacheWriteTokens: 5,
				cacheReadTokens: 2,
				totalCost: expect.any(Number),
			})

			// Verify OpenAI client was called with correct parameters
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					max_tokens: 8192,
					messages: [
						{
							role: "system",
							content: "test system prompt",
						},
						{
							role: "user",
							content: "test message",
						},
					],
					model: "coding/claude-4-sonnet",
					stream: true,
					stream_options: { include_usage: true },
					temperature: 0,
				}),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
		})

		// Each effort the Requesty allow-list accepts must be forwarded. With only "high" covered,
		// dropping "low" or "medium" from the allow-list in requesty.ts kept this suite green.
		it.each(["low", "medium", "high"] as const)(
			"forwards the settings reasoningEffort %s to the Requesty request",
			async (reasoningEffort) => {
				const { getModels } = await import("../fetchers/modelCache")
				vitest.mocked(getModels).mockImplementationOnce(async () => ({
					"coding/claude-4-sonnet": {
						maxTokens: 8192,
						contextWindow: 200000,
						supportsImages: true,
						supportsPromptCache: true,
						supportsReasoningEffort: true,
						inputPrice: 3,
						outputPrice: 15,
						description: "Claude 4 Sonnet",
					},
				}))
				mockCreate.mockResolvedValue(asyncStreamFrom([{ id: "c1", choices: [{ delta: { content: "ok" } }] }]))
				const handler = new RequestyHandler(
					makeApiHandlerOptions({
						requestyApiKey: "test-key",
						requestyModelId: "coding/claude-4-sonnet",
						reasoningEffort,
					}),
				)

				const chunks = await collectStream(
					handler.createMessage("test system", [{ role: "user", content: "test" }]),
				)
				expect(chunks).toHaveLength(1)
				expect(mockCreate).toHaveBeenCalledTimes(1)
				expect(mockCreate).toHaveBeenCalledWith(
					expect.objectContaining({ model: "coding/claude-4-sonnet", reasoning_effort: reasoningEffort }),
					expect.anything(),
				)
			},
		)

		it("omits reasoning_effort when the settings effort is outside the model's supported set", async () => {
			const { getModels } = await import("../fetchers/modelCache")
			vitest.mocked(getModels).mockImplementationOnce(async () => ({
				"coding/claude-4-sonnet": {
					maxTokens: 8192,
					contextWindow: 200000,
					supportsImages: true,
					supportsPromptCache: true,
					supportsReasoningEffort: ["minimal", "low", "medium", "high"],
					inputPrice: 3,
					outputPrice: 15,
					description: "Claude 4 Sonnet",
				},
			}))
			mockCreate.mockResolvedValue(asyncStreamFrom([{ id: "c1", choices: [{ delta: { content: "ok" } }] }]))
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "coding/claude-4-sonnet",
					reasoningEffort: "minimal",
				}),
			)

			const chunks = await collectStream(
				handler.createMessage("test system", [{ role: "user", content: "test" }]),
			)
			expect(chunks).toHaveLength(1)
			expect(mockCreate).toHaveBeenCalledTimes(1)
			// "minimal" is declared by the model fixture so it survives shouldUseReasoningEffort and
			// reaches the handler, where the Requesty allowed-effort filter must drop it. With the
			// older ["low", "medium", "high"] fixture the shared gate rejected "minimal" first, so deleting
			// that filter left this test green.
			expect(mockCreate.mock.calls[0][0]).not.toHaveProperty("reasoning_effort")
		})

		it("forwards the task metadata into the requesty-specific request block", async () => {
			mockCreate.mockResolvedValue(asyncStreamFrom([{ id: "c1", choices: [{ delta: { content: "ok" } }] }]))
			const handler = new RequestyHandler(mockOptions)

			const chunks = await collectStream(
				handler.createMessage("test system", [{ role: "user", content: "test" }], {
					taskId: "task-123",
					mode: "plan",
				}),
			)
			expect(chunks).toHaveLength(1)
			expect(mockCreate).toHaveBeenCalledTimes(1)
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					requesty: { trace_id: "task-123", extra: { mode: "plan" } },
				}),
				expect.anything(),
			)
		})

		it("tolerates chunks with empty choices before the first delta", async () => {
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{ id: "c1", choices: [] },
					{ id: "c2", choices: [{ delta: { content: "after empty" } }] },
				]),
			)
			const handler = new RequestyHandler(mockOptions)

			const chunks = await collectStream(
				handler.createMessage("test system", [{ role: "user", content: "test" }]),
			)
			expect(chunks).toEqual([{ type: "text", text: "after empty" }])
		})

		it("streams tool_call_partial chunks when the tool call has no function payload", async () => {
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{
						id: "c1",
						choices: [
							{
								delta: {
									tool_calls: [
										{ index: 2, id: "call_123" },
										{ index: 0, id: "call_456" },
									],
								},
							},
						],
					},
				]),
			)
			const handler = new RequestyHandler(mockOptions)

			const chunks = await collectStream(
				handler.createMessage("test system", [{ role: "user", content: "test" }]),
			)
			expect(chunks).toEqual([
				{ type: "tool_call_partial", index: 2, id: "call_123" },
				{ type: "tool_call_partial", index: 0, id: "call_456" },
			])
		})

		it("emits the usage chunk once when a final chunk carries no usage", async () => {
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{ id: "c1", choices: [{ delta: { content: "text" } }] },
					{ id: "c2", choices: [{ delta: {} }], usage: { prompt_tokens: 3, completion_tokens: 4 } },
					{ id: "c3", choices: [{ delta: {} }] },
				]),
			)
			const handler = new RequestyHandler(mockOptions)

			const chunks = await collectStream(
				handler.createMessage("test system", [{ role: "user", content: "test" }]),
			)
			expect(chunks).toHaveLength(2)
			expect(chunks[0]).toEqual({ type: "text", text: "text" })
			expect(chunks[1]).toMatchObject({ type: "usage", inputTokens: 3, outputTokens: 4 })
		})

		it("does not emit a usage chunk when the stream reports no usage", async () => {
			mockCreate.mockResolvedValue(
				asyncStreamFrom([{ id: "c1", choices: [{ delta: { content: "only text" } }] }]),
			)
			const handler = new RequestyHandler(mockOptions)

			const chunks = await collectStream(
				handler.createMessage("test system", [{ role: "user", content: "test" }]),
			)
			expect(chunks).toEqual([{ type: "text", text: "only text" }])
		})

		it.each([true, false, undefined])("maps Sonnet 5.5 reasoning enabled=%s into the request", async (enabled) => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-sonnet-5-5",
					enableReasoningEffort: enabled,
				}),
			)
			mockCreate.mockResolvedValue(asyncStreamFrom([]))
			await collectStream(handler.createMessage("test", [{ role: "user", content: "test" }]))
			// The merged branch hands the caller's signal to Requesty as the second create argument,
			// so the matcher has to cover both arguments; the mapping under test is main's, unchanged.
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "anthropic/claude-sonnet-5-5",
					thinking: enabled ? { type: "adaptive", display: "summarized" } : { type: "between_tools" },
					temperature: undefined,
				}),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
		})

		it("uses adaptive thinking for Claude Fable 5 when reasoning is enabled", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-fable-5",
					enableReasoningEffort: true,
					modelMaxTokens: 32768,
				}),
			)

			const mockStream = asyncStreamFrom([
				{
					id: "test-id",
					choices: [{ delta: {} }],
					usage: { prompt_tokens: 10, completion_tokens: 20 },
				},
			])

			mockCreate.mockResolvedValue(mockStream)

			const generator = handler.createMessage("test system prompt", [{ role: "user" as const, content: "test" }])
			await generator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "anthropic/claude-fable-5",
					max_tokens: 32768,
					thinking: { type: "adaptive", display: "summarized" },
					temperature: undefined,
				}),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
		})

		it("uses adaptive thinking for Claude Fable 5.1 when reasoning is enabled", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-fable-5.1",
					enableReasoningEffort: true,
					modelMaxTokens: 32768,
				}),
			)

			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{
						id: "test-id",
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 10, completion_tokens: 20 },
					},
				]),
			)

			const generator = handler.createMessage("test system prompt", [{ role: "user" as const, content: "test" }])
			await generator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "anthropic/claude-fable-5.1",
					max_tokens: 32768,
					thinking: { type: "adaptive", display: "summarized" },
					temperature: undefined,
				}),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
		})

		it("uses adaptive thinking for Claude Sonnet 5 when reasoning is enabled", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-sonnet-5",
					enableReasoningEffort: true,
					modelMaxTokens: 32768,
				}),
			)

			const mockStream = asyncStreamFrom([
				{
					id: "test-id",
					choices: [{ delta: {} }],
					usage: { prompt_tokens: 10, completion_tokens: 20 },
				},
			])

			mockCreate.mockResolvedValue(mockStream)

			const generator = handler.createMessage("test system prompt", [{ role: "user" as const, content: "test" }])
			await generator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "anthropic/claude-sonnet-5",
					max_tokens: 32768,
					thinking: { type: "adaptive", display: "summarized" },
					temperature: undefined,
				}),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
		})

		it("uses adaptive thinking for Claude Opus 5 when reasoning is enabled", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-opus-5",
					enableReasoningEffort: true,
					modelMaxTokens: 32768,
				}),
			)

			const mockStream = asyncStreamFrom([
				{
					id: "test-id",
					choices: [{ delta: {} }],
					usage: { prompt_tokens: 10, completion_tokens: 20 },
				},
			])

			mockCreate.mockResolvedValue(mockStream)

			const generator = handler.createMessage("test system prompt", [{ role: "user" as const, content: "test" }])
			await generator.next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					model: "anthropic/claude-opus-5",
					max_tokens: 32768,
					thinking: { type: "adaptive", display: "summarized" },
					temperature: undefined,
				}),
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			)
		})

		it("handles API errors", async () => {
			const handler = new RequestyHandler(mockOptions)
			const mockError = new Error("API Error")
			mockCreate.mockRejectedValue(mockError)

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("API Error")
		})

		it("streams reasoning chunks from delta.reasoning_content", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{ id: "1", choices: [{ delta: { reasoning_content: "thinking..." } }] },
					{ id: "1", choices: [{ delta: { content: "answer" } }] },
					{
						id: "1",
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 1, completion_tokens: 1 },
					},
				]),
			)

			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "hi" }]))

			expect(chunks).toContainEqual({ type: "reasoning", text: "thinking..." })
		})

		it("falls back to delta.reasoning when reasoning_content is absent", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{ id: "1", choices: [{ delta: { reasoning: "router-style thought" } }] },
					{
						id: "1",
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 1, completion_tokens: 1 },
					},
				]),
			)

			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "hi" }]))

			expect(chunks).toContainEqual({ type: "reasoning", text: "router-style thought" })
		})

		it("prefers delta.reasoning_content over delta.reasoning when both are present", async () => {
			const handler = new RequestyHandler(mockOptions)

			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{
						id: "1",
						choices: [
							{
								delta: {
									reasoning_content: "primary thought",
									reasoning: "fallback thought",
								},
							},
						],
					},
					{
						id: "1",
						choices: [{ delta: {} }],
						usage: { prompt_tokens: 1, completion_tokens: 1 },
					},
				]),
			)

			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "hi" }]))

			const reasoningChunks = chunks.filter((chunk) => chunk.type === "reasoning")

			expect(reasoningChunks).toEqual([{ type: "reasoning", text: "primary thought" }])
		})

		describe("native tool support", () => {
			const systemPrompt = "test system prompt"
			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user" as const, content: "What's the weather?" },
			]

			const mockTools: OpenAI.Chat.ChatCompletionTool[] = [
				{
					type: "function",
					function: {
						name: "get_weather",
						description: "Get the current weather",
						parameters: {
							type: "object",
							properties: {
								location: { type: "string" },
							},
							required: ["location"],
						},
					},
				},
			]

			beforeEach(() => {
				mockCreate.mockResolvedValue(
					asyncStreamFrom([
						{
							id: "test-id",
							choices: [{ delta: { content: "test response" } }],
						},
					]),
				)
			})

			it("should include tools in request when tools are provided", async () => {
				const metadata: ApiHandlerCreateMessageMetadata = {
					taskId: "test-task",
					tools: mockTools,
					tool_choice: "auto",
				}

				const handler = new RequestyHandler(mockOptions)
				const iterator = handler.createMessage(systemPrompt, messages, metadata)
				await iterator.next()

				expect(mockCreate).toHaveBeenCalledWith(
					expect.objectContaining({
						tools: expect.arrayContaining([
							expect.objectContaining({
								type: "function",
								function: expect.objectContaining({
									name: "get_weather",
									description: "Get the current weather",
								}),
							}),
						]),
						tool_choice: "auto",
					}),
					expect.objectContaining({ signal: expect.any(AbortSignal) }),
				)
			})

			it("should handle tool_call_partial chunks in streaming response", async () => {
				mockCreate.mockResolvedValue(
					asyncStreamFrom([
						{
							id: "test-id",
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "call_123",
												function: {
													name: "get_weather",
													arguments: '{"location":',
												},
											},
										],
									},
								},
							],
						},
						{
							id: "test-id",
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												function: {
													arguments: '"New York"}',
												},
											},
										],
									},
								},
							],
						},
						{
							id: "test-id",
							choices: [{ delta: {} }],
							usage: { prompt_tokens: 10, completion_tokens: 20 },
						},
					]),
				)

				const metadata: ApiHandlerCreateMessageMetadata = {
					taskId: "test-task",
					tools: mockTools,
				}

				const handler = new RequestyHandler(mockOptions)
				const chunks = await collectStream(handler.createMessage(systemPrompt, messages, metadata))

				// Expect two tool_call_partial chunks and one usage chunk
				expect(chunks).toHaveLength(3)
				expect(chunks[0]).toEqual({
					type: "tool_call_partial",
					index: 0,
					id: "call_123",
					name: "get_weather",
					arguments: '{"location":',
				})
				expect(chunks[1]).toEqual({
					type: "tool_call_partial",
					index: 0,
					id: undefined,
					name: undefined,
					arguments: '"New York"}',
				})
				expect(chunks[2]).toMatchObject({
					type: "usage",
					inputTokens: 10,
					outputTokens: 20,
				})
			})
		})
		it("rejects with AbortError when the external signal is pre-aborted", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValue(asyncStreamFrom([{ id: "1", choices: [{ delta: { content: "response" } }] }]))

			const controller = new AbortController()
			controller.abort()
			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })

			await expect(
				handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata).next(),
			).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			// The fast-fail guard must reject before model discovery starts.
			const { getModels } = await import("../fetchers/modelCache")
			expect(vitest.mocked(getModels)).not.toHaveBeenCalled()
			// A pre-abort that still issued the completion would pass this test without this line.
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("rejects with AbortError when the external signal aborts during deferred model discovery", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Model discovery is deferred: capture the resolver and settle it only at the end of
			// the test, so the abort deterministically lands while the lookup is still pending.
			// The barrier below (instead of a fixed sleep) synchronizes on the lookup starting.
			let resolveModelLookup!: (models: ModelRecord) => void
			const deferredModelLookup = new Promise<ModelRecord>((resolve) => {
				resolveModelLookup = resolve
			})
			let notifyLookupStarted!: () => void
			const lookupStarted = new Promise<void>((resolve) => {
				notifyLookupStarted = resolve
			})
			const { getModels } = await import("../fetchers/modelCache")
			vitest.mocked(getModels).mockImplementationOnce(() => {
				notifyLookupStarted()
				return deferredModelLookup
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const nextPromise = generator.next()
			// Defensive: the fast-fail path may reject before the barrier below settles,
			// which would otherwise surface as an unhandled rejection.
			void nextPromise.catch(() => {})
			await withSettleGuard(lookupStarted)
			controller.abort()

			await expect(withSettleGuard(nextPromise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()

			// Settle the abandoned lookup so it cannot outlive the test.
			resolveModelLookup({})
		})

		it("forwards the per-request cancellation scope to the model lookup and the completion request", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValue(asyncStreamFrom([{ id: "c1", choices: [{ delta: { content: "ok" } }] }]))

			let discoverySignal: AbortSignal | undefined
			const { getModels } = await import("../fetchers/modelCache")
			vitest.mocked(getModels).mockImplementationOnce((options) => {
				discoverySignal = options.signal
				return Promise.resolve({
					"coding/claude-4-sonnet": {
						maxTokens: 8192,
						contextWindow: 200000,
						supportsImages: true,
						supportsPromptCache: true,
						inputPrice: 3,
						outputPrice: 15,
						description: "Claude 4 Sonnet",
					},
				})
			})

			const controller = new AbortController()
			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })

			await collectStream(handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata))

			// The lookup gets this request's per-request scope rather than nothing: modelCache joins
			// each caller through its own abort view, which detaches only this waiter and releases the
			// shared fetch when the last waiter leaves (see the signal-isolation suite below). Without
			// the scope an abort here would leave the catalog request running to modelCache's own bound
			// even though this caller stopped waiting for it.
			expect(discoverySignal).toBeInstanceOf(AbortSignal)
			expect(discoverySignal).not.toBe(controller.signal)
			// One scope covers both phases: the SDK completion is driven by the same signal.
			const sdkOptions = mockCreate.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined
			expect(sdkOptions?.signal).toBe(discoverySignal)
		})

		it("aborts the in-flight stream and rejects with AbortError when the external signal aborts", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			let requestSignal: AbortSignal | undefined
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				requestSignal = options?.signal
				// Emulate the OpenAI SDK: the first chunk arrives, then the in-flight
				// response body rejects once the request signal aborts.
				return (async function* () {
					yield { id: "1", choices: [{ delta: { content: "first" } }] }
					await waitForAbort(requestSignal)
					const abortError = new Error("The user aborted a request")
					abortError.name = "AbortError"
					throw abortError
				})()
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const chunks: unknown[] = []
			const iteration = (async () => {
				for await (const chunk of generator) {
					chunks.push(chunk)
					if (chunk.type === "text") {
						// Abort while the stream is still in flight.
						controller.abort()
					}
				}
			})()

			await expect(withSettleGuard(iteration)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			expect(chunks).toContainEqual({ type: "text", text: "first" })
			// The provider must forward its own per-request signal, not the caller's signal:
			// the per-request controller isolates this request from the external signal.
			expect(requestSignal).toBeInstanceOf(AbortSignal)
			expect(requestSignal).not.toBe(controller.signal)
		})
		it("does not yield text or tool calls after the signal aborts mid-chunk (pre-yield guards)", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			// A single chunk carrying reasoning + content + a tool call: each part's yield
			// is a suspension point, so an abort can land between any two of them within
			// the same chunk.
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{
						id: "c1",
						choices: [
							{
								delta: {
									reasoning_content: "reasoning",
									content: "content",
									tool_calls: [
										{
											index: 0,
											id: "1",
											type: "function",
											function: { name: "f", arguments: "{}" },
										},
									],
								},
							},
						],
					},
				]),
			)

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value?.type).toBe("reasoning")
			// Abort after the reasoning yield: the text and tool-call yields of the same
			// chunk must not be emitted.
			controller.abort()

			await expect(generator.next()).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})
		it("does not yield tool calls after the signal aborts between the content and tool-call yields of one chunk", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			// Content + tool calls without reasoning: the content yield comes first, so
			// the abort lands between it and the tool-call yield.
			mockCreate.mockResolvedValue(
				asyncStreamFrom([
					{
						id: "c1",
						choices: [
							{
								delta: {
									content: "content",
									tool_calls: [
										{
											index: 0,
											id: "1",
											type: "function",
											function: { name: "f", arguments: "{}" },
										},
									],
								},
							},
						],
					},
				]),
			)

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value?.type).toBe("text")
			controller.abort()

			await expect(generator.next()).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})
		it("does not process buffered chunks after an abort and surfaces AbortError instead of completing the stream", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			let pulls = 0
			mockCreate.mockImplementationOnce(async (_params: unknown, _options?: { signal?: AbortSignal }) => {
				return (async function* () {
					pulls++
					yield { id: "c1", choices: [{ delta: { reasoning_content: "first" } }] }
					pulls++
					// Reasoning shape: its yield is the first yield of the iteration and
					// carries no pre-yield guard, so only the top-of-loop break prevents
					// it from leaking.
					yield { id: "c2", choices: [{ delta: { reasoning_content: "buffered" } }] }
					pulls++
					yield { id: "c3", choices: [{ delta: { content: "third" } }] }
				})()
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value?.type).toBe("reasoning")
			controller.abort()

			await expect(generator.next()).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			// The for-await mechanism pulls the already-buffered chunk before the
			// top-of-loop check runs; the break must ensure it is not processed and
			// that no chunk beyond it is pulled.
			expect(pulls).toBe(2)
		})
		it("rejects with AbortError when the stream ends normally after a mid-stream abort (swallowed AbortError)", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Simulate openai@5.23.2: the SDK stream iterator swallows the mid-stream
			// AbortError and returns normally instead of throwing, so the catch in
			// createMessage never runs. The per-request signal (second argument) is the
			// one the SDK observes.
			let requestSignal: AbortSignal | undefined
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				requestSignal = options?.signal
				return (async function* () {
					yield { id: "1", choices: [{ delta: { content: "partial" } }] }
					// Wait for the abort instead of polling: the iterator ends gracefully
					// (no throw) once the request signal aborts.
					await waitForAbort(requestSignal)
				})()
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value).toEqual({ type: "text", text: "partial" })
			// Abort mid-stream, after the first chunk has been yielded.
			controller.abort()

			// The stream ended normally, but createMessage must still reject with AbortError.
			await expect(withSettleGuard(generator.next())).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})
		it("does not emit buffered chunks after a mid-stream abort (iterator keeps delivering)", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Simulate openai@5.23.2 delivering a buffered chunk after the abort has already
			// fired, then ending the iterator normally (no throw).
			let requestSignal: AbortSignal | undefined
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				requestSignal = options?.signal
				return (async function* () {
					yield { id: "1", choices: [{ delta: { content: "partial" } }] }
					// Wait for the abort instead of polling: the buffered chunk is delivered
					// once the request signal aborts.
					await waitForAbort(requestSignal)
					yield { id: "2", choices: [{ delta: { content: "after-abort" } }] }
				})()
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value).toEqual({ type: "text", text: "partial" })
			// Abort mid-stream, after the first chunk has been yielded.
			controller.abort()

			// The buffered second chunk must not be emitted, and the generator must reject
			// with the provider AbortError.
			await expect(withSettleGuard(generator.next())).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})
		it("rejects with AbortError when the external signal aborts during request creation", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Synchronize on request startup (instead of a fixed sleep) so the abort
			// deterministically lands while the request is in flight.
			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				notifyCreateStarted()
				// Emulate the OpenAI SDK: the pending request rejects when the signal aborts.
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				const abortError = new Error("The user aborted a request")
				abortError.name = "AbortError"
				throw abortError
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const nextPromise = generator.next()
			// Defensive: the fast-fail path may reject before the barrier below settles,
			// which would otherwise surface as an unhandled rejection.
			void nextPromise.catch(() => {})
			await withSettleGuard(createStarted)
			controller.abort()

			await expect(withSettleGuard(nextPromise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})

		it("rejects with AbortError when the SDK call never settles behind its retry backoff", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// openai@5.23.2 sleeps through the retry backoff (or a server retry-after-ms) without
			// observing the signal, so the promise create() returns can still be pending a minute
			// after the caller cancelled. Emulate exactly that: a create() that was handed the
			// request signal and never settles.
			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			mockCreate.mockImplementationOnce(() => {
				notifyCreateStarted()
				return new Promise<never>(() => {})
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)
			const nextPromise = generator.next()
			void nextPromise.catch(() => {})
			await withSettleGuard(createStarted)
			controller.abort()

			// Without the race at requesty.ts the awaited SDK promise stays pending and this guard
			// rejects with its own timeout instead of the provider AbortError.
			await expect(withSettleGuard(nextPromise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})

		it("rejects with AbortError when aborted while suspended at the final usage yield", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			mockCreate.mockImplementationOnce(async () => {
				return asyncStreamFrom([
					{ id: "1", choices: [{ delta: { content: "hello" } }] },
					{
						id: "2",
						choices: [],
						usage: { prompt_tokens: 10, completion_tokens: 5 },
					},
				])
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value).toEqual({ type: "text", text: "hello" })

			const usage = await generator.next()
			expect(usage.value?.type).toBe("usage")

			controller.abort()

			await expect(generator.next()).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})

		it("rethrows non-abort creation errors from createMessage", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockImplementationOnce(async () => {
				throw new Error("boom")
			})

			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }])

			await expect(collectStream(generator)).rejects.toThrow("boom")
		})

		it("removes the external abort listener when the stream completes", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			const addSpy = vi.spyOn(controller.signal, "addEventListener")
			const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
			mockCreate.mockImplementationOnce(async () => {
				return asyncStreamFrom([{ id: "1", choices: [{ delta: { content: "done" } }] }])
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			await collectStream(generator)

			// The cleanup path must remove the exact listener that was registered, not just any
			// function: removing a different reference would leave the original abort listener
			// attached to the signal. First require the registration to have happened at all,
			// so a missing registration cannot silently degrade to an undefined comparison.
			expect(addSpy).toHaveBeenCalledTimes(1)
			const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
			expect(typeof registeredListener).toBe("function")
			expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
			addSpy.mockRestore()
			removeSpy.mockRestore()
		})

		it("removes the external abort listener when the stream fails without an abort", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			const addSpy = vi.spyOn(controller.signal, "addEventListener")
			const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
			mockCreate.mockImplementationOnce(async () => {
				throw new Error("boom")
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			await expect(collectStream(generator)).rejects.toThrow("boom")

			// The failure path must clean up just like the success path: the exact registered
			// listener is removed even when the request rejects without any abort firing.
			expect(addSpy).toHaveBeenCalledTimes(1)
			const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
			expect(typeof registeredListener).toBe("function")
			expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
			addSpy.mockRestore()
			removeSpy.mockRestore()
		})

		it("removes the external abort listener when the generator is closed early", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			const addSpy = vi.spyOn(controller.signal, "addEventListener")
			const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
			mockCreate.mockImplementationOnce(async () => {
				return asyncStreamFrom([
					{ id: "1", choices: [{ delta: { content: "first" } }] },
					{ id: "2", choices: [{ delta: { content: "second" } }] },
				])
			})

			const metadata = makeCreateMessageMetadata({ abortSignal: controller.signal })
			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }], metadata)

			const first = await generator.next()
			expect(first.value).toEqual({ type: "text", text: "first" })
			await generator.return(undefined)

			// Early consumer close must detach the exact abort listener that was registered.
			expect(addSpy).toHaveBeenCalledTimes(1)
			const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
			expect(typeof registeredListener).toBe("function")
			expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
			addSpy.mockRestore()
			removeSpy.mockRestore()
		})

		it("rethrows non-abort stream errors from createMessage", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockImplementationOnce(async () => {
				return (async function* () {
					yield { id: "1", choices: [{ delta: { content: "first" } }] }
					throw new Error("stream broke")
				})()
			})

			const generator = handler.createMessage("sys", [{ role: "user", content: "hi" }])

			await expect(collectStream(generator)).rejects.toThrow("stream broke")
		})
	})

	describe("completePrompt", () => {
		// The createMessage tests leave behind a persistent stream mock plus queued
		// one-shot implementations; reset so each completePrompt test starts from a clean
		// mock (its own mockSetup below is authoritative).
		beforeEach(() => {
			mockCreate.mockReset()
		})

		it("returns correct response", async () => {
			const handler = new RequestyHandler(mockOptions)
			const mockResponse = { choices: [{ message: { content: "test completion" } }] }

			mockCreate.mockResolvedValue(mockResponse)

			const result = await handler.completePrompt("test prompt")

			expect(result).toBe("test completion")

			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: mockOptions.requestyModelId,
					max_tokens: 8192,
					messages: [{ role: "system", content: "test prompt" }],
					temperature: 0,
				},
				{},
			)
		})

		it("omits temperature for Claude Fable 5 in completePrompt", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-fable-5",
				}),
			)
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "test completion" } }] })

			await handler.completePrompt("test prompt")

			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: "anthropic/claude-fable-5",
					max_tokens: 8192,
					messages: [{ role: "system", content: "test prompt" }],
					temperature: undefined,
				},
				{},
			)
		})

		it("omits temperature for Claude Sonnet 5 in completePrompt", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-sonnet-5",
				}),
			)
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "test completion" } }] })

			await handler.completePrompt("test prompt")

			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: "anthropic/claude-sonnet-5",
					max_tokens: 8192,
					messages: [{ role: "system", content: "test prompt" }],
					temperature: undefined,
				},
				{},
			)
		})

		it("omits temperature for Claude Opus 5 in completePrompt", async () => {
			const handler = new RequestyHandler(
				makeApiHandlerOptions({
					requestyApiKey: "test-key",
					requestyModelId: "anthropic/claude-opus-5",
				}),
			)
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "test completion" } }] })

			await handler.completePrompt("test prompt")

			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: "anthropic/claude-opus-5",
					max_tokens: 8192,
					messages: [{ role: "system", content: "test prompt" }],
					temperature: undefined,
				},
				{},
			)
		})

		it("handles API errors", async () => {
			const handler = new RequestyHandler(mockOptions)
			const mockError = new Error("API Error")
			mockCreate.mockRejectedValue(mockError)

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("API Error")
		})

		it("handles unexpected errors", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockRejectedValue(new Error("Unexpected error"))

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("Unexpected error")
		})
		it.each([
			// Ceiled up: 1500.5 ms is a usable timeout and toSdkTimeoutMs rounds it to 1501.
			// Without the conversion the SDK would receive 1500.5 and the assertion below fails.
			{ input: 1500.5, expected: 1501 },
			// Clamped down: 3e9 exceeds the platform timer ceiling, so it is capped at MAX.
			// Without the conversion the SDK would receive 3e9 and the assertion below fails.
			{ input: 3e9, expected: 2147483647 },
		] as const)(
			"normalises a fractional or oversized timeoutMs to the SDK timeout value $input -> $expected",
			async ({ input, expected }) => {
				// The wiring under test is toSdkTimeoutMs at the createOptions construction: whole
				// numbers alone cannot tell the conversion from a pass-through, so both a value that
				// must be ceiled and a value that must be clamped are asserted on what the SDK is
				// actually handed.
				const handler = new RequestyHandler(mockOptions)
				mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })
				await handler.completePrompt("test prompt", { timeoutMs: input })
				const options = mockCreate.mock.calls.at(-1)?.[1] as { timeout?: number } | undefined
				expect(options?.timeout).toBe(expected)
			},
		)

		it.each([
			["an external signal", { abortSignal: new AbortController().signal }],
			["a per-request timeout", { timeoutMs: 5_000 }],
		])(
			"does not classify an ordinary SDK failure as an abort when %s is configured",
			async (_label, options: { abortSignal?: AbortSignal; timeoutMs?: number }) => {
				// The catch must key on the MERGED SIGNAL BEING ABORTED, not on the signal merely
				// being configured: a real API failure with a live signal is a provider error.
				const handler = new RequestyHandler(mockOptions)
				mockCreate.mockRejectedValue(new Error("API Error"))

				const error = await handler.completePrompt("test prompt", options).catch((e: unknown) => e)

				expect(error).toBeInstanceOf(Error)
				expect((error as Error).name).not.toBe("AbortError")
				// Assert the normalised message, not a substring: "API Error" is also the message of
				// the unwrapped SDK error, so a catch that skipped handleOpenAIError would pass a
				// contains-check while the provider contract was gone.
				expect((error as Error).message).toBe("Requesty completion error: API Error")
			},
		)

		it("should pass abort signal through to client", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			let requestSignal: AbortSignal | undefined
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				notifyCreateStarted()
				requestSignal = options?.signal
				// Emulate the OpenAI SDK: the in-flight request settles through its signal.
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				return { choices: [{ message: { content: "response" } }] }
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			void promise.catch(() => {})
			await withSettleGuard(createStarted)

			expect(requestSignal).toBeDefined()
			// The SDK receives the bridged per-request signal rather than the caller's own: the SDK
			// leaves its abort listener attached after a completed request, so that listener has to
			// land on a signal that dies with the request. What the contract requires is that the
			// signal tracks the caller, which the mock above proves: it settles only through the
			// signal it was handed.
			expect(requestSignal).not.toBe(controller.signal)
			expect(requestSignal?.aborted).toBe(false)

			controller.abort()
			// The late response must be discarded, and the bridged signal must have aborted with the
			// caller's.
			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			expect(requestSignal?.aborted).toBe(true)
		})

		it("should pass timeout through to client", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			// Capture the exact timeout signal instance the provider creates so the
			// test can assert identity, not just type, for the signal it forwards.
			const timeoutSignalSpy = vitest.spyOn(AbortSignal, "timeout")
			try {
				await handler.completePrompt("test prompt", { timeoutMs: 5000 })
				// Assert the factory argument and call count too: the identity check
				// below would also pass for a signal created with the wrong duration.
				expect(timeoutSignalSpy).toHaveBeenCalledTimes(1)
				expect(timeoutSignalSpy).toHaveBeenCalledWith(5000)
				expect(mockCreate).toHaveBeenCalledWith(
					expect.objectContaining({ model: expect.any(String) }),
					expect.objectContaining({ timeout: 5000 }),
				)
				// Without a caller signal the merged signal is exactly the
				// AbortSignal.timeout instance; the SDK relies on it to reject with a
				// DOM-standard AbortError when the timeout fires.
				const clientOptions = mockCreate.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined
				const expectedSignal = timeoutSignalSpy.mock.results[0]?.value
				expect(expectedSignal).toBeInstanceOf(AbortSignal)
				expect(clientOptions?.signal).toBe(expectedSignal)
			} finally {
				// Restore on every exit path: a failed assertion above must not leave
				// the static spy installed for the remaining tests in this file.
				timeoutSignalSpy.mockRestore()
			}
		})

		it("should work without options (backward compatible)", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			const result = await handler.completePrompt("test prompt")
			expect(result).toBe("response")
		})

		it("rejects with AbortError when the signal is pre-aborted", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			const controller = new AbortController()
			controller.abort()

			await expect(
				handler.completePrompt("test prompt", { abortSignal: controller.signal }),
			).rejects.toMatchObject({
				name: "AbortError",
				message: "This operation was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()
			// Pre-flight cancellation must skip model lookup entirely: the
			// getModels mock must remain uncalled, not just the SDK create call.
			const { getModels } = await import("../fetchers/modelCache")
			expect(vitest.mocked(getModels)).not.toHaveBeenCalled()
		})

		it("rejects with AbortError when the signal aborts during model lookup", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Model discovery is deferred and never settles: with rejectOnAbort racing the
			// lookup, the abort must end the request before the lookup resolves.
			let notifyLookupStarted!: () => void
			const lookupStarted = new Promise<void>((resolve) => {
				notifyLookupStarted = resolve
			})
			const deferredModelLookup = new Promise<ModelRecord>(() => {})
			const { getModels } = await import("../fetchers/modelCache")
			vitest.mocked(getModels).mockImplementationOnce(() => {
				notifyLookupStarted()
				return deferredModelLookup
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			// Defensive: the fast-fail path may reject before the barrier below settles,
			// which would otherwise surface as an unhandled rejection.
			void promise.catch(() => {})
			await withSettleGuard(lookupStarted)
			controller.abort()

			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("forwards the request signal to the model lookup", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			const { getModels } = await import("../fetchers/modelCache")
			let lookupSignal: AbortSignal | undefined
			let notifyLookupStarted!: () => void
			const lookupStarted = new Promise<void>((resolve) => {
				notifyLookupStarted = resolve
			})
			vitest.mocked(getModels).mockImplementationOnce((options) => {
				lookupSignal = options.signal
				notifyLookupStarted()
				return new Promise<ModelRecord>(() => {})
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			void promise.catch(() => {})
			await withSettleGuard(lookupStarted)
			expect(lookupSignal).toBeDefined()
			expect(lookupSignal?.aborted).toBe(false)
			controller.abort()

			await expect(withSettleGuard(promise)).rejects.toMatchObject({ name: "AbortError" })
			expect(lookupSignal?.aborted).toBe(true)
		})

		it("does not leak an unhandled rejection when the lookup rejects after abort", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			const { getModels } = await import("../fetchers/modelCache")
			let notifyLookupStarted!: () => void
			const lookupStarted = new Promise<void>((resolve) => {
				notifyLookupStarted = resolve
			})
			let rejectLookup!: (error: Error) => void
			vitest.mocked(getModels).mockImplementationOnce(() => {
				notifyLookupStarted()
				return new Promise<ModelRecord>((_resolve, reject) => {
					rejectLookup = reject
				})
			})

			const unhandled: unknown[] = []
			const onUnhandledRejection = (reason: unknown) => unhandled.push(reason)
			process.on("unhandledRejection", onUnhandledRejection)
			try {
				const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
				void promise.catch(() => {})
				await withSettleGuard(lookupStarted)
				controller.abort()
				await expect(withSettleGuard(promise)).rejects.toMatchObject({
					name: "AbortError",
					message: "The Requesty request was aborted",
				})

				// The lookup fails after the request already settled as aborted.
				rejectLookup(new Error("late lookup failure"))
				// Node reports an unhandled rejection only after the queue drains, and a rejection
				// that ends up handled has no observable state to poll, so drain the queue through
				// the shared helper instead of sleeping.
				await flushMacrotasks()
				expect(unhandled).toHaveLength(0)
			} finally {
				process.off("unhandledRejection", onUnhandledRejection)
			}
		})

		it("applies timeoutMs to model lookup with no caller signal at all", async () => {
			// The comment above completePrompt claims timeoutMs covers model lookup too. With no
			// caller signal the only cancellation source is the timeout this method configures, so
			// the lookup race must be driven by that merged signal: a never-settling getModels has
			// to be ended by the 20ms deadline rather than hanging. Red if the lookup race is
			// driven by the bridged caller signal instead (undefined here), which leaves the
			// lookup awaited forever and the settle guard fires first.
			const handler = new RequestyHandler(mockOptions)
			const { getModels } = await import("../fetchers/modelCache")
			vitest.mocked(getModels).mockImplementationOnce(() => new Promise<ModelRecord>(() => {}))
			const promise = handler.completePrompt("test prompt", { timeoutMs: 20 })
			void promise.catch(() => {})
			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("applies timeoutMs to model lookup while a live caller signal stays untouched", async () => {
			// The case above proves the deadline can end a pending lookup with no caller in the picture.
			// This one proves it still does when a caller signal *is* present: the lookup must die on the
			// merged request signal, not on the caller's, and the caller's own signal must still read as
			// live afterwards. Red if the timeout is dropped whenever a caller signal exists (the lookup
			// then hangs and the settle guard fires), which no other case here distinguishes.
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			const { getModels } = await import("../fetchers/modelCache")
			vitest.mocked(getModels).mockImplementationOnce(() => new Promise<ModelRecord>(() => {}))
			const promise = handler.completePrompt("test prompt", {
				abortSignal: controller.signal,
				timeoutMs: 20,
			})
			void promise.catch(() => {})
			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			const lookupSignal = vitest.mocked(getModels).mock.calls.at(-1)?.[0].signal
			expect(lookupSignal).toBeInstanceOf(AbortSignal)
			expect(lookupSignal?.aborted, "the timeout must cancel the model lookup").toBe(true)
			expect(controller.signal.aborted, "the timeout must not surface through the caller signal").toBe(false)
			expect(mockCreate, "the lookup must not fall through into a completion").not.toHaveBeenCalled()
		})

		it("rethrows non-abort model lookup failures from completePrompt", async () => {
			const handler = new RequestyHandler(mockOptions)
			const { getModels } = await import("../fetchers/modelCache")
			const lookupError = new Error("lookup failed")
			vitest.mocked(getModels).mockImplementationOnce(() => {
				return Promise.reject(lookupError)
			})

			// The handler rethrows this exact object, and the fixture owns it: pin the identity rather
			// than the message text, which a rebuilt copy of the same failure would also satisfy.
			await expect(handler.completePrompt("test prompt")).rejects.toBe(lookupError)
		})

		it("normalizes raw AbortError lookup failures to the provider AbortError", async () => {
			const handler = new RequestyHandler(mockOptions)
			const { getModels } = await import("../fetchers/modelCache")
			const rawAbort = new Error("The user aborted a request")
			rawAbort.name = "AbortError"
			vitest.mocked(getModels).mockImplementationOnce(() => {
				return Promise.reject(rawAbort)
			})

			await expect(handler.completePrompt("test prompt")).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})

		it("rejects with AbortError when aborted mid-flight", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Deterministic synchronization: the mock notifies the
			// test when the request actually starts, so the abort lands mid-flight (after model
			// lookup) instead of winning the race at model discovery on a slow runner.
			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				notifyCreateStarted()
				// Emulate the OpenAI SDK: the in-flight request rejects when the signal aborts.
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				const abortError = new Error("The user aborted a request")
				abortError.name = "AbortError"
				throw abortError
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			// Defensive: the fast-fail path may reject before the barrier below settles,
			// which would otherwise surface as an unhandled rejection.
			void promise.catch(() => {})
			// Abort only once create() has actually started (after model lookup).
			await withSettleGuard(createStarted)
			controller.abort()

			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})
		it("rejects with AbortError when only a timeout is provided and it elapses", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				// Emulate the OpenAI SDK: the in-flight request rejects when the signal times out.
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				const timeoutError = new Error("TimeoutError: Request timed out.")
				timeoutError.name = "TimeoutError"
				throw timeoutError
			})

			await expect(handler.completePrompt("test prompt", { timeoutMs: 50 })).rejects.toMatchObject({
				name: "AbortError",
				// Pin the complete contract: the timeout must be normalized to the
				// provider abort message, not merely to a generic AbortError name.
				message: "The Requesty request was aborted",
			})
		})

		it("does not return a late result when the response resolves after abort", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			// Emulate the OpenAI SDK: the pending request resolves once the signal aborts,
			// i.e. after the caller has already cancelled.
			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				notifyCreateStarted()
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				return { choices: [{ message: { content: "late" } }] }
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			// Defensive: the fast-fail path may reject before the barrier below settles,
			// which would otherwise surface as an unhandled rejection.
			void promise.catch(() => {})
			// Abort while the request is in flight; the resolved response is late and must
			// be discarded instead of returned.
			await withSettleGuard(createStarted)
			controller.abort()

			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})

		it("discards a completion that resolves in the same turn the caller aborts", async () => {
			// The race above settles at the abort, so the post-completion check is reached only when the
			// SDK wins the race outright: the response promise resolves, the abort lands before the
			// provider continues with the value, and the value must still be discarded. Aborting from a
			// handler on the response promise - queued one step ahead of the provider's race handler -
			// pins that interleaving without timing it.
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			mockCreate.mockImplementationOnce(() => {
				const response = Promise.resolve({ choices: [{ message: { content: "late" } }] })
				void response.then(() => {
					queueMicrotask(() => controller.abort())
				})
				return response
			})

			await expect(
				handler.completePrompt("test prompt", { abortSignal: controller.signal }),
			).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
		})

		it.each([
			["an empty message content", { choices: [{ message: { content: "" } }] }],
			["no choices at all", { choices: [] }],
		])("returns an empty string when the completion carries %s", async (_label: string, response: unknown) => {
			// The fallback is what makes completePrompt return "" rather than an empty value or a
			// TypeError, and callers render the result directly.
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValueOnce(response)

			await expect(handler.completePrompt("test prompt")).resolves.toBe("")
		})

		it("does not forward a non-positive timeout to the client", async () => {
			const handler = new RequestyHandler(mockOptions)
			mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })

			await handler.completePrompt("test prompt", { timeoutMs: 0 })
			expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: expect.any(String) }), {})
		})

		it("rejects with AbortError when both an abort signal and a timeout are provided", async () => {
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			let requestSignal: AbortSignal | undefined
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				notifyCreateStarted()
				requestSignal = options?.signal
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				const abortError = new Error("The user aborted a request")
				abortError.name = "AbortError"
				throw abortError
			})

			const promise = handler.completePrompt("test prompt", {
				abortSignal: controller.signal,
				timeoutMs: 100_000,
			})
			// Defensive: the fast-fail path may reject before the barrier below settles,
			// which would otherwise surface as an unhandled rejection.
			void promise.catch(() => {})
			// Abort only once create() has actually started (after model lookup).
			await withSettleGuard(createStarted)
			controller.abort()

			await expect(withSettleGuard(promise)).rejects.toMatchObject({ name: "AbortError" })
			// The SDK received a merged signal (not the caller's signal) plus the timeout.
			expect(requestSignal).toBeDefined()
			expect(requestSignal).not.toBe(controller.signal)
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({ model: expect.any(String) }),
				expect.objectContaining({
					timeout: 100_000,
				}),
			)
		})

		it("lets the per-request timeout abort the request while the caller signal stays live", async () => {
			// The caller signal is live and never aborted here, so only the timer may end the request.
			// The combined-options test above aborts through the controller and cannot see a merged
			// signal that drops the timeout whenever a caller signal exists; this one hangs if it does.
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			let requestSignal: AbortSignal | undefined
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				notifyCreateStarted()
				requestSignal = options?.signal
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve()
					} else {
						options?.signal?.addEventListener("abort", () => resolve(), { once: true })
					}
				})
				const abortError = new Error("The user aborted a request")
				abortError.name = "AbortError"
				throw abortError
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal, timeoutMs: 25 })
			void promise.catch(() => {})
			await withSettleGuard(createStarted)

			await expect(withSettleGuard(promise)).rejects.toMatchObject({ name: "AbortError" })
			expect(controller.signal.aborted).toBe(false)
			expect(requestSignal).toBeDefined()
			expect(requestSignal).not.toBe(controller.signal)
			expect(requestSignal?.aborted).toBe(true)
		})

		it("settles on abort while the SDK is sleeping between retries instead of waiting for the completion", async () => {
			// openai@5.23.2 runs "await sleep(timeoutMillis)" inside retryRequest before issuing the
			// next attempt, and that sleep does not observe the request signal: awaiting the SDK call
			// alone keeps completePrompt pending for the rest of the backoff (a server-provided
			// retry-after-ms may stretch it to about a minute). The race against the cancellation
			// scope must settle the caller at the abort instead, exactly as the model lookup above
			// already does.
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()

			let notifyCreateStarted!: () => void
			const createStarted = new Promise<void>((resolve) => {
				notifyCreateStarted = resolve
			})
			let releaseBackoff!: () => void
			const backoffSleep = new Promise<void>((resolve) => {
				releaseBackoff = resolve
			})
			let completionSettled = false
			mockCreate.mockImplementationOnce(async () => {
				notifyCreateStarted()
				await backoffSleep
				completionSettled = true
				return { choices: [{ message: { content: "late" } }] }
			})

			const promise = handler.completePrompt("test prompt", { abortSignal: controller.signal })
			// Defensive: the race may reject before the barrier below settles, which would otherwise
			// surface as an unhandled rejection.
			void promise.catch(() => {})
			await withSettleGuard(createStarted)
			controller.abort()

			await expect(withSettleGuard(promise)).rejects.toMatchObject({
				name: "AbortError",
				message: "The Requesty request was aborted",
			})
			// The caller settled while the SDK was still inside its retry sleep.
			expect(completionSettled).toBe(false)
			releaseBackoff()
		})

		it.each([
			{
				outcome: "completes",
				expectRejection: undefined as string | undefined,
				barrier: undefined as Promise<void> | undefined,
				start: (controller: AbortController) => {
					mockCreate.mockResolvedValueOnce({ choices: [{ message: { content: "response" } }] })
					return new RequestyHandler(mockOptions).completePrompt("test prompt", {
						abortSignal: controller.signal,
					})
				},
			},
			{
				outcome: "fails",
				expectRejection: "API Error",
				barrier: undefined as Promise<void> | undefined,
				start: (controller: AbortController) => {
					mockCreate.mockRejectedValueOnce(new Error("API Error"))
					return new RequestyHandler(mockOptions).completePrompt("test prompt", {
						abortSignal: controller.signal,
					})
				},
			},
			{
				// Aborting mid-flight is the third exit path through finally: the SDK-shaped mock
				// rejects once the signal aborts, so dispose() must detach on that path too.
				outcome: "aborts mid-flight",
				expectRejection: "The Requesty request was aborted",
				start: (controller: AbortController) => {
					let notifyStarted!: () => void
					const barrier = new Promise<void>((resolve) => {
						notifyStarted = resolve
					})
					mockCreate.mockImplementationOnce(async (_params: unknown, opts?: { signal?: AbortSignal }) => {
						notifyStarted()
						await new Promise<void>((resolve) =>
							opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
						)
						const abortError = new Error("The user aborted a request")
						abortError.name = "AbortError"
						throw abortError
					})
					return {
						pending: new RequestyHandler(mockOptions).completePrompt("test prompt", {
							abortSignal: controller.signal,
						}),
						barrier,
					}
				},
			},
		] as const)(
			"detaches the abort listener from the caller's signal when the completion $outcome",
			async (item) => {
				// The bridge registers its listener on the caller's long-lived signal, so every exit
				// path - resolve, provider error and abort - must detach it: otherwise one listener plus
				// one per-request controller is retained for every request on a reused signal. The
				// abort case adds nothing the two originals asserted about detaching; it pins that the
				// finally dispose also runs when the request ends by cancellation rather than by settling.
				const controller = new AbortController()
				const addSpy = vitest.spyOn(controller.signal, "addEventListener")
				const removeSpy = vitest.spyOn(controller.signal, "removeEventListener")
				const started = item.start(controller)
				const pending = "pending" in started ? started.pending : started
				const barrier = "pending" in started ? started.barrier : item.barrier
				void pending.catch(() => {})
				try {
					if (barrier) {
						await withSettleGuard(barrier)
						controller.abort()
					}
					if (item.expectRejection) {
						await expect(pending).rejects.toThrow(item.expectRejection)
					} else {
						await pending
					}
					const registered = addSpy.mock.calls.find(([type]) => type === "abort")?.[1]
					expect(registered).toBeDefined()
					expect(removeSpy).toHaveBeenCalledWith("abort", registered)
				} finally {
					addSpy.mockRestore()
					removeSpy.mockRestore()
				}
			},
		)

		it("does not leave the SDK's abort listener on the caller's signal after a completed request", async () => {
			// Emulate openai@5.23.2: its request path attaches an abort listener to the signal it is
			// handed and leaves it attached once the request completes. Reusing one caller signal
			// therefore retains that listener - and the per-request state it closes over - for every
			// completed request, unless the provider hands the SDK a signal that dies with the request.
			const handler = new RequestyHandler(mockOptions)
			const controller = new AbortController()
			let leakedListenerFired = false
			mockCreate.mockImplementationOnce(async (_params: unknown, options?: { signal?: AbortSignal }) => {
				options?.signal?.addEventListener(
					"abort",
					() => {
						leakedListenerFired = true
					},
					{ once: true },
				)
				return { choices: [{ message: { content: "response" } }] }
			})

			await handler.completePrompt("test prompt", { abortSignal: controller.signal })

			// Nothing the request created may still be listening on the caller's signal: aborting it
			// now must not reach the listener the SDK installed during the request.
			controller.abort()
			expect(leakedListenerFired).toBe(false)
		})
	})

	describe("model catalog", () => {
		it("reports its cache scope", () => {
			const handler = new RequestyHandler(mockOptions)
			expect(handler.getModelCacheScope()).toEqual({ urlScoped: true, keyScoped: true, authScoped: false })
		})

		it("populates this.models so getModel() stops returning the default info", async () => {
			const handler = new RequestyHandler(mockOptions)

			expect(handler.getModel().info.description).toBe(requestyDefaultModelInfo.description)

			await handler.ensureModelFetched()

			expect(handler.getModel().info.description).toBe("Claude 4 Sonnet")
			expect(handler.getModel().info.contextWindow).toBe(200000)
		})

		it("fetches the catalog with the configured API key", async () => {
			// Requesty enforces per-key model allowlists, so an unauthenticated fetch would
			// both miss the key's models and write a URL-only cache entry that another key
			// could then be served from.
			const handler = new RequestyHandler(mockOptions)

			await handler.ensureModelFetched()

			expect(getModels).toHaveBeenCalledWith(
				{
					provider: providerIdentifiers.requesty,
					apiKey: "test-key",
					baseUrl: "https://router.requesty.ai/v1",
				},
				handler,
			)
		})

		it("fetches the catalog with each handler's own API key", async () => {
			// Two handlers on the same server must resolve different key-scoped cache
			// entries, which is only possible if each passes its own key to getModels().
			const handlerA = new RequestyHandler(makeApiHandlerOptions({ requestyApiKey: "key-a" }))
			const handlerB = new RequestyHandler(makeApiHandlerOptions({ requestyApiKey: "key-b" }))

			await handlerA.ensureModelFetched()
			await handlerB.ensureModelFetched()

			const apiKeys = vitest.mocked(getModels).mock.calls.map(([options]) => options.apiKey)
			expect(apiKeys).toEqual(["key-a", "key-b"])
		})
	})
})
