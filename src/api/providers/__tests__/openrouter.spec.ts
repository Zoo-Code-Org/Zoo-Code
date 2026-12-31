// pnpm --filter roo-cline test api/providers/__tests__/openrouter.spec.ts

vitest.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue?: unknown) => defaultValue,
		}),
	},
}))

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn().mockReturnValue(300_000),
}))

const MOCK_TIMEOUT_MS = 300_000

import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI from "openai"

import { OPENROUTER_DEFAULT_PROVIDER_NAME, openRouterDefaultModelInfo, providerIdentifiers } from "@roo-code/types"
import type { ModelInfo } from "@roo-code/types"
import { ApiProviderError, extractApiProviderErrorProperties, getErrorMessage } from "@roo-code/types"

import { applyOpenRouterMoonshotK3Profile } from "../fetchers/openrouter"

import { OpenRouterHandler } from "../openrouter"
import { StreamStopError } from "../utils/stream-stop-error"
import { checkContextWindowExceededError } from "../../../core/context/context-management/context-error-handling"
import { Package } from "../../../shared/package"
import { makeApiHandlerOptions } from "../../../test-utils/api"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { collectStreamAndParseToolCalls } from "../../../test-utils/native-tool-call-stream"
import { clearAllMocks } from "../../../test-utils/reset"

vitest.mock("openai")
vitest.mock("delay", () => ({
	default: vitest.fn(function () {
		return Promise.resolve()
	}),
}))

const mockCaptureException = vitest.fn()

vitest.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureException: (...args: unknown[]) => mockCaptureException(...args),
		},
	},
}))

const { mockGetModelEndpoints } = vitest.hoisted(() => ({
	mockGetModelEndpoints: vitest.fn(),
}))

vitest.mock("../fetchers/modelEndpointCache", () => ({
	getModelEndpoints: mockGetModelEndpoints,
}))

vitest.mock("../fetchers/modelCache", () => ({
	getModels: vitest.fn().mockImplementation(function () {
		return Promise.resolve({
			"anthropic/claude-sonnet-4": {
				maxTokens: 8192,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude 3.7 Sonnet",
				thinking: false,
			},
			"anthropic/claude-sonnet-4.5": {
				maxTokens: 8192,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude 4.5 Sonnet",
				thinking: false,
			},
			"anthropic/claude-3.7-sonnet:thinking": {
				maxTokens: 128000,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
				description: "Claude 3.7 Sonnet with thinking",
			},
			"openai/gpt-4o": {
				maxTokens: 16384,
				contextWindow: 128000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 2.5,
				outputPrice: 10,
				description: "GPT-4o",
			},
			"openai/o1": {
				maxTokens: 100000,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 15,
				outputPrice: 60,
				description: "OpenAI o1",
				excludedTools: ["existing_excluded"],
				includedTools: ["existing_included"],
			},
			// Stale cache record simulating what users cached before the Moonshot K3
			// profile existed: the fabricated 0.2 context-window max_tokens and a
			// boolean supportsReasoningEffort with no default effort.
			"moonshotai/kimi-k3": {
				maxTokens: 209716,
				contextWindow: 1000000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 0.6,
				outputPrice: 3,
				description: "Kimi K3",
				supportsReasoningEffort: true,
			},
		})
	}),
	refreshModels: vitest.fn(async (options, handler) => {
		const { getModels } = await import("../fetchers/modelCache")
		return getModels(options, handler)
	}),
}))

describe("OpenRouterHandler", () => {
	const mockOptions = makeApiHandlerOptions({
		openRouterApiKey: "test-key",
		openRouterModelId: "anthropic/claude-sonnet-4",
	})

	beforeEach(() => {
		clearAllMocks()
		// Endpoint records default to "not fetched" (same as the real guard for
		// missing options); tests that exercise the specific-provider branch
		// override this per test.
		mockGetModelEndpoints.mockResolvedValue({})
	})

	it("initializes with correct options", () => {
		const handler = new OpenRouterHandler(mockOptions)
		expect(handler).toBeInstanceOf(OpenRouterHandler)

		expect(OpenAI).toHaveBeenCalledWith({
			baseURL: "https://openrouter.ai/api/v1",
			apiKey: mockOptions.openRouterApiKey,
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
			const handler = new OpenRouterHandler(mockOptions)
			const result = await handler.fetchModel()

			expect(result).toMatchObject({
				id: mockOptions.openRouterModelId,
				maxTokens: 8192,
				temperature: 0,
				reasoningEffort: undefined,
				topP: undefined,
			})
		})

		it("returns default model info when options are not provided", async () => {
			const handler = new OpenRouterHandler({})
			const result = await handler.fetchModel()
			expect(result.id).toBe("anthropic/claude-sonnet-4.5")
			expect(result.info.supportsPromptCache).toBe(true)
		})

		it("honors custom maxTokens for thinking models", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "anthropic/claude-3.7-sonnet:thinking",
					modelMaxTokens: 32_768,
					modelMaxThinkingTokens: 16_384,
				}),
			)

			const result = await handler.fetchModel()
			// With the new clamping logic, 128000 tokens (64% of 200000 context window)
			// gets clamped to 20% of context window: 200000 * 0.2 = 40000
			expect(result.maxTokens).toBe(40000)
			expect(result.reasoningBudget).toBeUndefined()
			expect(result.temperature).toBe(0)
		})

		it("does not honor custom maxTokens for non-thinking models", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					...mockOptions,
					modelMaxTokens: 32_768,
					modelMaxThinkingTokens: 16_384,
				}),
			)

			const result = await handler.fetchModel()
			expect(result.maxTokens).toBe(8192)
			expect(result.reasoningBudget).toBeUndefined()
			expect(result.temperature).toBe(0)
		})

		it("adds excludedTools and includedTools for OpenAI models", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "openai/gpt-4o",
				}),
			)

			const result = await handler.fetchModel()
			expect(result.id).toBe("openai/gpt-4o")
			expect(result.info.excludedTools).toContain("apply_diff")
			expect(result.info.excludedTools).toContain("write_to_file")
			expect(result.info.includedTools).toContain("apply_patch")
		})

		it("merges excludedTools and includedTools with existing values for OpenAI models", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "openai/o1",
				}),
			)

			const result = await handler.fetchModel()
			expect(result.id).toBe("openai/o1")
			// Should have the new exclusions
			expect(result.info.excludedTools).toContain("apply_diff")
			expect(result.info.excludedTools).toContain("write_to_file")
			// Should preserve existing exclusions
			expect(result.info.excludedTools).toContain("existing_excluded")
			// Should have the new inclusions
			expect(result.info.includedTools).toContain("apply_patch")
			// Should preserve existing inclusions
			expect(result.info.includedTools).toContain("existing_included")
		})

		it("does not add excludedTools or includedTools for non-OpenAI models", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "anthropic/claude-sonnet-4",
				}),
			)

			const result = await handler.fetchModel()
			expect(result.id).toBe("anthropic/claude-sonnet-4")
			// Should NOT have the tool exclusions/inclusions
			expect(result.info.excludedTools).toBeUndefined()
			expect(result.info.includedTools).toBeUndefined()
		})

		it("applies the Moonshot K3 profile to stale cached model info", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "moonshotai/kimi-k3",
				}),
			)

			const result = await handler.fetchModel()

			// The stale cache record carried a fabricated max_tokens (209716) and a
			// boolean supportsReasoningEffort with no default effort; the profile must
			// correct all of that before any request parameters are derived.
			expect(result.id).toBe("moonshotai/kimi-k3")
			expect(result.maxTokens).toBe(32768)
			expect(result.temperature).toBe(1)
			expect(result.reasoningEffort).toBe("high")
			expect(result.reasoning).toEqual({ effort: "high" })
			expect(result.info.maxTokens).toBe(32768)
			expect(result.info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(result.info.reasoningEffort).toBe("high")
			expect(result.info.supportsTemperature).toBe(true)
			expect(result.info.defaultTemperature).toBe(1)
		})

		it("applies the Moonshot K3 profile to a stale specific-provider endpoint record", async () => {
			// Endpoint records are cached separately from the parent model cache and
			// are selected before the profile is applied. A stale endpoint record
			// (fabricated max_tokens, boolean supportsReasoningEffort, no reasoning
			// default, no temperature default) must be corrected for the selected
			// endpoint.
			mockGetModelEndpoints.mockResolvedValue({
				moonshotai: {
					maxTokens: 209716,
					contextWindow: 1000000,
					supportsImages: true,
					supportsPromptCache: true,
					inputPrice: 0.6,
					outputPrice: 3,
					description: "Kimi K3 (Moonshot endpoint)",
					supportsReasoningEffort: true,
				},
			})

			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "moonshotai/kimi-k3",
					openRouterSpecificProvider: "moonshotai",
				}),
			)

			const result = await handler.fetchModel()

			// The selected endpoint record (not the parent model cache entry) must be
			// profiled: a regression that applied the profile before endpoint
			// selection would send the stale endpoint values.
			expect(result.id).toBe("moonshotai/kimi-k3")
			expect(result.info.maxTokens).toBe(32768)
			expect(result.info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(result.info.reasoningEffort).toBe("high")
			expect(result.info.supportsTemperature).toBe(true)
			expect(result.info.defaultTemperature).toBe(1)
			expect(result.maxTokens).toBe(32768)
			expect(result.temperature).toBe(1)
			expect(result.reasoningEffort).toBe("high")
			expect(result.reasoning).toEqual({ effort: "high" })
		})
	})

	describe("applyOpenRouterMoonshotK3Profile", () => {
		// Stale cache record shape: fabricated 0.2 context-window max_tokens and a
		// boolean supportsReasoningEffort with no default effort (pre-profile).
		const staleK3Record: ModelInfo = {
			maxTokens: 209_716,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			inputPrice: 0.6,
			outputPrice: 3,
			description: "Kimi K3 (stale cache)",
			supportsReasoningEffort: true,
		}

		it("applies the profile to the exact moonshotai/kimi-k3 id", () => {
			const result = applyOpenRouterMoonshotK3Profile("moonshotai/kimi-k3", { ...staleK3Record })

			expect(result.maxTokens).toBe(32_768)
			expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(result.reasoningEffort).toBe("high")
			expect(result.supportsTemperature).toBe(true)
			expect(result.defaultTemperature).toBe(1.0)
			// Unprofiled fields pass through from the (stale) record
			expect(result.contextWindow).toBe(1_000_000)
			expect(result.description).toBe("Kimi K3 (stale cache)")
		})

		it("applies the profile to the tilde-prefixed rolling alias", () => {
			const result = applyOpenRouterMoonshotK3Profile("~moonshotai/kimi-latest", { ...staleK3Record })

			// The catalogue keeps the ~ prefix on the rolling alias id, so the profile
			// must recognize the exact string rather than a stripped or bare alias
			expect(result.maxTokens).toBe(32_768)
			expect(result.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(result.reasoningEffort).toBe("high")
			expect(result.supportsTemperature).toBe(true)
			expect(result.defaultTemperature).toBe(1.0)
		})

		it("leaves non-K3 model records untouched", () => {
			const record: ModelInfo = { ...staleK3Record }

			expect(applyOpenRouterMoonshotK3Profile("moonshotai/kimi-k2-thinking", record)).toBe(record)
		})
	})
	describe("createMessage", () => {
		it("generates correct stream chunks", async () => {
			const handler = new OpenRouterHandler(mockOptions)

			const mockStream = asyncStreamFrom([
				{
					id: mockOptions.openRouterModelId,
					choices: [{ delta: { content: "test response" } }],
				},
				{
					id: "test-id",
					choices: [{ delta: {} }],
					usage: { prompt_tokens: 10, completion_tokens: 20, cost: 0.001 },
				},
			])

			// Mock OpenAI chat.completions.create
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)

			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const systemPrompt = "test system prompt"
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user" as const, content: "test message" }]

			const chunks = await collectStream(handler.createMessage(systemPrompt, messages))

			// Verify stream chunks
			expect(chunks).toHaveLength(2) // One text chunk and one usage chunk
			expect(chunks[0]).toEqual({ type: "text", text: "test response" })
			expect(chunks[1]).toEqual({ type: "usage", inputTokens: 10, outputTokens: 20, totalCost: 0.001 })

			// Verify OpenAI client was called with correct parameters.
			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					max_tokens: 8192,
					messages: [
						{
							content: [
								{ cache_control: { type: "ephemeral" }, text: "test system prompt", type: "text" },
							],
							role: "system",
						},
						{
							content: [{ cache_control: { type: "ephemeral" }, text: "test message", type: "text" }],
							role: "user",
						},
					],
					model: "anthropic/claude-sonnet-4",
					stream: true,
					temperature: 0,
					top_p: undefined,
				}),
				{
					headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" },
					signal: expect.any(AbortSignal),
				},
			)
		})

		it("adds cache control for supported models", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					...mockOptions,
					openRouterModelId: "anthropic/claude-3.5-sonnet",
				}),
			)

			const mockStream = asyncStreamFrom([
				{
					id: "test-id",
					choices: [{ delta: { content: "test response" } }],
				},
			])

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const messages: Anthropic.Messages.MessageParam[] = [
				{ role: "user", content: "message 1" },
				{ role: "assistant", content: "response 1" },
				{ role: "user", content: "message 2" },
			]

			await handler.createMessage("test system", messages).next()

			expect(mockCreate).toHaveBeenCalledWith(
				expect.objectContaining({
					messages: expect.arrayContaining([
						expect.objectContaining({
							role: "system",
							content: expect.arrayContaining([
								expect.objectContaining({ cache_control: { type: "ephemeral" } }),
							]),
						}),
					]),
				}),
				{
					headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" },
					signal: expect.any(AbortSignal),
				},
			)
		})

		describe("prompt cache TTL", () => {
			const mockStreamWithUsage = () =>
				asyncStreamFrom([
					{ id: "test-id", choices: [{ delta: { content: "test response" } }] },
					{ id: "test-id", choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 20 } },
				])

			const requestBody = (mockCreate: ReturnType<typeof vitest.fn>) =>
				mockCreate.mock.calls[mockCreate.mock.calls.length - 1]?.[0]

			// `openai` is mocked for this file, so the prototype is a plain object here.
			// Reaching it once keeps the casts out of each test body.
			const stubChatCreate = (mockCreate: ReturnType<typeof vitest.fn>) => {
				const proto = OpenAI.prototype as unknown as { chat: { completions: { create: unknown } } }
				proto.chat = { completions: { create: mockCreate } }
			}

			const cacheControlsIn = (body: unknown) => {
				const found: Array<Record<string, unknown>> = []
				const walk = (node: unknown) => {
					if (Array.isArray(node)) {
						node.forEach(walk)
						return
					}
					if (node && typeof node === "object") {
						for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
							if (key === "cache_control" && child && typeof child === "object") {
								found.push(child as Record<string, unknown>)
							}
							walk(child)
						}
					}
				}
				walk(JSON.parse(JSON.stringify(body)))
				return found
			}

			it("emits no ttl key when the knob is unset", async () => {
				const handler = new OpenRouterHandler(
					makeApiHandlerOptions({ ...mockOptions, openRouterModelId: "anthropic/claude-sonnet-4" }),
				)

				const mockCreate = vitest.fn().mockResolvedValue(mockStreamWithUsage())
				stubChatCreate(mockCreate)

				await collectStream(
					handler.createMessage("test system prompt", [{ role: "user", content: "test message" }]),
				)

				const body = requestBody(mockCreate)
				expect(JSON.stringify(body)).not.toContain("ttl")
				expect(cacheControlsIn(body).every((control) => control.ttl === undefined)).toBe(true)
			})

			it("fails closed when the resolved model advertises no TTL capability", async () => {
				// OpenRouter models come from a dynamic catalog that carries no TTL
				// capability data, so a 1h knob must not reach the wire (ADR-0006 I2,
				// and the ADR's stated risk for dynamic catalogs).
				const handler = new OpenRouterHandler(
					makeApiHandlerOptions({
						...mockOptions,
						openRouterModelId: "anthropic/claude-sonnet-4",
						promptCacheTtl: "1h",
					}),
				)

				expect(handler.getModel().info.promptCacheTtlSupport).toBeUndefined()

				const mockCreate = vitest.fn().mockResolvedValue(mockStreamWithUsage())
				stubChatCreate(mockCreate)

				await collectStream(
					handler.createMessage("test system prompt", [{ role: "user", content: "test message" }]),
				)

				const body = requestBody(mockCreate)
				expect(JSON.stringify(body)).not.toContain("ttl")
				expect(cacheControlsIn(body).every((control) => control.ttl === undefined)).toBe(true)
			})

			it("carries ttl 1h on every marker when the resolved model advertises it", async () => {
				const handler = new OpenRouterHandler(
					makeApiHandlerOptions({
						...mockOptions,
						openRouterModelId: "anthropic/claude-sonnet-4",
						promptCacheTtl: "1h",
					}),
				)

				// Simulate a catalog that does carry capability data.
				const model = handler.getModel()
				vitest.spyOn(handler, "getModel").mockReturnValue({
					...model,
					info: { ...model.info, promptCacheTtlSupport: ["5m", "1h"] },
				})

				const mockCreate = vitest.fn().mockResolvedValue(mockStreamWithUsage())
				stubChatCreate(mockCreate)

				await collectStream(
					handler.createMessage("test system prompt", [{ role: "user", content: "test message" }]),
				)

				const controls = cacheControlsIn(requestBody(mockCreate))
				expect(controls).toHaveLength(2)
				expect(controls.every((control) => control.ttl === "1h")).toBe(true)
			})
		})

		async function thrownStreamError(error: {
			code?: number
			message: string
			metadata?: { raw: string }
		}): Promise<unknown> {
			const handler = new OpenRouterHandler(mockOptions)
			const mockCreate = vitest.fn().mockResolvedValue(asyncStreamFrom([{ error }]))
			// The SDK double supplies only chat.completions.create.
			const prototype = OpenAI.prototype as unknown as { chat: { completions: { create: typeof mockCreate } } }
			prototype.chat = { completions: { create: mockCreate } }

			let thrown: unknown
			try {
				await handler.createMessage("test", []).next()
			} catch (error) {
				thrown = error
			}
			return thrown
		}

		it.each([
			{ code: 500, message: "failure", expected: "openrouter API Error 500: failure" },
			{ code: 429, message: "quota exceeded", expected: "openrouter API Error 429: quota exceeded" },
			{ code: undefined, message: "429 quota exceeded", expected: "429 quota exceeded" },
			{ code: undefined, message: "failure", expected: "failure" },
		])("throws the captured instance for $code and $message", async ({ code, message, expected }) => {
			const chunkError = { code, message }
			const thrown = await thrownStreamError(chunkError)
			expect(thrown).toBeInstanceOf(ApiProviderError)
			expect(thrown).toMatchObject({ name: "ApiProviderError", message: expected, status: code })
			expect(thrown).toHaveProperty("error", chunkError)
			expect(getErrorMessage(thrown)).toBe(message)
			expect(mockCaptureException).toHaveBeenCalledTimes(1)
			expect(thrown).toBe(mockCaptureException.mock.calls[0]?.[0])
		})

		it.each([
			{ code: 500, expected: "openrouter API Error 500: upstream detail" },
			{ code: 429, expected: "openrouter API Error 429: upstream detail" },
			{ code: undefined, expected: "upstream detail" },
		])("prefers metadata.raw over the outer message for code $code", async ({ code, expected }) => {
			const raw = "upstream detail"
			const chunkError = { code, message: "outer failure", metadata: { raw } }
			const thrown = await thrownStreamError(chunkError)
			expect(thrown).toMatchObject({ message: expected, status: code })
			expect(thrown).toHaveProperty("error", chunkError)
			expect(getErrorMessage(thrown)).toBe(raw)
			expect(mockCaptureException).toHaveBeenCalledTimes(1)
			expect(thrown).toBe(mockCaptureException.mock.calls[0]?.[0])
		})

		it.each([
			{ code: 400, message: "maximum context length exceeded", condense: true },
			{ code: 400, message: "invalid request", condense: false },
			{ code: 500, message: "maximum context length exceeded", condense: false },
		])("routes stream error $code $message with condense=$condense", async ({ code, message, condense }) => {
			const thrown = await thrownStreamError({ code, message })
			expect(thrown).toBeInstanceOf(ApiProviderError)
			expect(thrown).toBe(mockCaptureException.mock.calls[0]?.[0])
			expect(checkContextWindowExceededError(thrown)).toBe(condense)
		})

		it("handles API errors and captures telemetry", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = asyncStreamFrom([{ error: { message: "API Error", code: 500 } }])

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("openrouter API Error 500: API Error")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					// handleStreamingError throws the instance it captured, so the
					// payload carries the same caller-facing message.
					message: "openrouter API Error 500: API Error",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
					errorCode: 500,
					status: 500,
				}),
			)
		})

		it("emits the canonical error event for a null error-value chunk (#1302)", async () => {
			// The '"error" in chunk' guard admits a null error value (PR 2645
			// mutation report): the handler must emit the canonical error event, not a TypeError.
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = asyncStreamFrom([{ error: null }])

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const proto = OpenAI.prototype as unknown as { chat: { completions: { create: unknown } } }
			proto.chat = { completions: { create: mockCreate } }

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("Unknown error")

			expect(mockCaptureException.mock.calls.length).toBe(1)
			const captured = mockCaptureException.mock.calls[0]?.[0]
			expect(captured).toBeInstanceOf(ApiProviderError)
			expect(extractApiProviderErrorProperties(captured as ApiProviderError).provider).toBe("openrouter")
		})

		it("captures telemetry when createMessage throws an exception", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockCreate = vitest.fn().mockRejectedValue(new Error("Connection failed"))
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow()

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Connection failed",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes SDK exceptions with status 429 to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Rate limit exceeded: free-models-per-day") as any
			error.status = 429

			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("Rate limit exceeded")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Rate limit exceeded: free-models-per-day",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes SDK exceptions with 429 in message to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("429 Rate limit exceeded: free-models-per-day")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("429 Rate limit exceeded")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "429 Rate limit exceeded: free-models-per-day",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes SDK exceptions containing 'rate limit' to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Request failed due to rate limit")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("rate limit")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Request failed due to rate limit",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
				}),
			)
		})

		it("passes 429 rate limit errors from stream to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = asyncStreamFrom([{ error: { message: "Rate limit exceeded", code: 429 } }])

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			await expect(generator.next()).rejects.toThrow("openrouter API Error 429: Rate limit exceeded")

			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "openrouter API Error 429: Rate limit exceeded",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "createMessage",
					errorCode: 429,
					status: 429,
				}),
			)
		})

		it("pins error casing at both sinks for every createMessage failure path (#1302)", async () => {
			const cases = [
				{
					name: "streaming error chunk",
					setup: () => ({
						mockCreate: vitest
							.fn()
							.mockResolvedValue(asyncStreamFrom([{ error: { message: "API Error", code: 500 } }])),
						expectedMessage: "openrouter API Error 500: API Error",
					}),
				},
				{
					name: "parsed OpenRouter error body",
					setup: () => {
						const sdkError = new Error("sdk failure") as Error & {
							error: { message: string; code: number }
						}
						sdkError.error = { message: "Upstream failed", code: 502 }
						return {
							mockCreate: vitest.fn().mockRejectedValue(sdkError),
							expectedMessage: "openrouter completion error: sdk failure",
						}
					},
				},
				{
					name: "fallback error",
					setup: () => ({
						mockCreate: vitest.fn().mockRejectedValue(new Error("Connection failed")),
						expectedMessage: "openrouter completion error: Connection failed",
					}),
				},
			]

			for (const { name, setup } of cases) {
				const handler = new OpenRouterHandler(mockOptions)
				const { mockCreate, expectedMessage } = setup()
				// Structural double: the handler only calls chat.completions.create.
				const openAIPrototype = OpenAI as unknown as {
					prototype: { chat: { completions: { create: typeof mockCreate } } }
				}
				openAIPrototype.prototype.chat = { completions: { create: mockCreate } }

				// Each case must emit its own telemetry capture.
				mockCaptureException.mockClear()

				let thrown: unknown
				try {
					const generator = handler.createMessage("test", [])
					await generator.next()
				} catch (error) {
					thrown = error
				}

				// The literals are pinned on purpose: an assertion through
				// providerIdentifiers.openrouter on both sides cannot catch drift.
				expect(thrown, `${name}: expected the handler to throw`).toBeInstanceOf(Error)
				expect((thrown as Error).message, name).toBe(expectedMessage)

				expect(mockCaptureException.mock.calls.length, name).toBe(1)
				const captured = mockCaptureException.mock.calls[0]?.[0]
				expect(captured, name).toBeInstanceOf(ApiProviderError)
				const properties = extractApiProviderErrorProperties(captured as ApiProviderError)
				expect(properties.provider, name).toBe("openrouter")

				// Sinks agree: the message label uses the telemetry spelling.
				expect((thrown as Error).message.startsWith("openrouter"), name).toBe(true)
				expect((thrown as Error).message, name).not.toContain("OpenRouter")
			}
		})

		it("yields tool_call_end events when finish_reason is tool_calls", async () => {
			// Import NativeToolCallParser to set up state
			const { NativeToolCallParser } = await import("../../../core/assistant-message/NativeToolCallParser")

			const handler = new OpenRouterHandler(mockOptions)

			const mockStream = asyncStreamFrom([
				{
					id: "test-id",
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call_openrouter_test",
										function: { name: "read_file", arguments: '{"path":"test.ts"}' },
									},
								],
							},
							index: 0,
						},
					],
				},
				{
					id: "test-id",
					choices: [
						{
							delta: {},
							finish_reason: "tool_calls",
							index: 0,
						},
					],
					usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
				},
			])

			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const generator = handler.createMessage("test", [])
			const parserScope = NativeToolCallParser.createScope()
			const chunks = []

			for await (const chunk of generator) {
				// Simulate what Task.ts does: when we receive tool_call_partial,
				// process it through NativeToolCallParser to populate rawChunkTracker
				if (chunk.type === "tool_call_partial") {
					NativeToolCallParser.processRawChunk(
						{
							index: chunk.index,
							id: chunk.id,
							name: chunk.name,
							arguments: chunk.arguments,
						},
						parserScope,
					)
				}
				chunks.push(chunk)
			}

			// Should have tool_call_partial and tool_call_end
			const partialChunks = chunks.filter((chunk) => chunk.type === "tool_call_partial")
			const endChunks = chunks.filter((chunk) => chunk.type === "tool_call_end")

			expect(partialChunks).toHaveLength(1)
			expect(endChunks).toHaveLength(1)
			expect(endChunks[0].id).toBe("call_openrouter_test")
		})

		it("sends profiled max_tokens, explicit temperature 1.0, and reasoning effort for moonshotai/kimi-k3", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					openRouterApiKey: "test-key",
					openRouterModelId: "moonshotai/kimi-k3",
				}),
			)

			const mockStream = asyncStreamFrom([{ id: "test-id", choices: [{ delta: { content: "ok" } }] }])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const chatStub = { completions: { create: mockCreate } }
			// The vitest-mocked OpenAI class is structurally incompatible with the narrow
			// chat stub; the double assertion routes through unknown (instead of any) to
			// keep this file's no-explicit-any budget flat.
			const openAiPrototype = OpenAI as unknown as { prototype: { chat?: unknown } }
			const originalChat = openAiPrototype.prototype.chat
			openAiPrototype.prototype.chat = chatStub

			try {
				const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "test message" }]
				await collectStream(handler.createMessage("test system prompt", messages))

				const [requestParams] = mockCreate.mock.calls[0] as [Record<string, unknown>]
				expect(requestParams).toMatchObject({
					model: "moonshotai/kimi-k3",
					max_tokens: 32768,
					temperature: 1,
					reasoning: { effort: "high" },
				})
				// K3 is fixed at temperature 1.0 upstream (issue #1316); the request
				// must carry it explicitly.
			} finally {
				// Restore the original prototype property so this stub cannot leak
				// into later tests; clearAllMocks does not undo prototype assignment.
				openAiPrototype.prototype.chat = originalChat
			}
		})

		it("emits completion only for identified calls and clears completed IDs", async () => {
			const toolCall = (id?: string) => ({
				id: "stream",
				choices: [
					{
						delta: {
							tool_calls: [
								{ index: 0, id, function: { name: "read_file", arguments: '{"path":"test.ts"}' } },
							],
						},
						index: 0,
					},
				],
			})
			const mockCreate = vitest
				.fn()
				.mockResolvedValueOnce(
					asyncStreamFrom([
						toolCall(),
						{ id: "stream", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
					]),
				)
				.mockResolvedValueOnce(
					asyncStreamFrom([
						toolCall("call_openrouter_stop"),
						{ id: "stream", choices: [{ delta: {}, finish_reason: "stop", index: 0 }] },
					]),
				)
				.mockResolvedValueOnce(
					asyncStreamFrom([
						toolCall("call_openrouter_once"),
						{ id: "stream", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
						{ id: "stream", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
					]),
				)
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				value: { completions: { create: mockCreate } },
			})
			const handler = new OpenRouterHandler(mockOptions)

			const idlessChunks = await collectStream(handler.createMessage("idless", []))
			const stoppedChunks = await collectStream(handler.createMessage("stopped", []))
			const completedChunks = await collectStream(handler.createMessage("completed", []))

			expect(idlessChunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([])
			expect(stoppedChunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([])
			expect(completedChunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
				{ type: "tool_call_end", id: "call_openrouter_once" },
			])
		})

		it("isolates overlapping tool-call finalization between provider streams", async () => {
			let releaseFirstStream: (() => void) | undefined
			let markFirstStreamPaused: (() => void) | undefined
			const firstStreamRelease = new Promise<void>((resolve) => {
				releaseFirstStream = resolve
			})
			const firstStreamPaused = new Promise<void>((resolve) => {
				markFirstStreamPaused = resolve
			})
			const firstStream = async function* () {
				yield {
					id: "stream-a",
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call_openrouter_a",
										function: { name: "read_file", arguments: '{"path":"a' },
									},
								],
							},
							index: 0,
						},
					],
				}
				markFirstStreamPaused?.()
				await firstStreamRelease
				yield {
					id: "stream-a",
					choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }],
				}
			}
			const secondStream = asyncStreamFrom([
				{
					id: "stream-b",
					choices: [
						{
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call_openrouter_b",
										function: { name: "read_file", arguments: '{"path":"b' },
									},
								],
							},
							index: 0,
						},
					],
				},
				{ id: "stream-b", choices: [{ delta: {}, finish_reason: "tool_calls", index: 0 }] },
			])
			const mockCreate = vitest.fn().mockResolvedValueOnce(firstStream()).mockResolvedValueOnce(secondStream)
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				value: { completions: { create: mockCreate } },
			})
			const handler = new OpenRouterHandler(mockOptions)

			const firstChunksPromise = collectStreamAndParseToolCalls(handler.createMessage("first", []))
			await firstStreamPaused
			const secondChunks = await collectStreamAndParseToolCalls(handler.createMessage("second", []))
			releaseFirstStream?.()
			const firstChunks = await firstChunksPromise

			expect(secondChunks.chunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
				{ type: "tool_call_end", id: "call_openrouter_b" },
			])
			expect(firstChunks.chunks.filter((chunk) => chunk.type === "tool_call_end")).toEqual([
				{ type: "tool_call_end", id: "call_openrouter_a" },
			])
			expect(firstChunks.parserEvents).toEqual([
				{ type: "tool_call_start", id: "call_openrouter_a", name: "read_file" },
				{ type: "tool_call_delta", id: "call_openrouter_a", name: "read_file", delta: '{"path":"a' },
			])
			expect(secondChunks.parserEvents).toEqual([
				{ type: "tool_call_start", id: "call_openrouter_b", name: "read_file" },
				{ type: "tool_call_delta", id: "call_openrouter_b", name: "read_file", delta: '{"path":"b' },
			])
		})

		it("yields and accumulates reasoning_details text fragments", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = asyncStreamFrom([
				{
					id: "reasoning-1",
					choices: [
						{
							delta: { reasoning_details: [{ type: "reasoning.text", text: "Alpha ", index: 0 }] },
							index: 0,
						},
					],
				},
				{
					id: "reasoning-1",
					choices: [
						{
							delta: { reasoning_details: [{ type: "reasoning.text", text: "beta", index: 0 }] },
							index: 0,
						},
					],
				},
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			try {
				const chunks = await collectStream(handler.createMessage("test system prompt", []))

				// Every string fragment is displayed as it arrives, in arrival order.
				expect(chunks).toEqual([
					{ type: "reasoning", text: "Alpha " },
					{ type: "reasoning", text: "beta" },
				])
				// The stored detail is one consolidated block that joins both fragments. Only the
				// accumulation this change guards is matched; the fields consolidation owns are not.
				expect(handler.getReasoningDetails()).toEqual([
					expect.objectContaining({ type: "reasoning.text", text: "Alpha beta", index: 0 }),
				])
			} finally {
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("keeps a non-string reasoning_details fragment out of the text and the stored detail", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = asyncStreamFrom([
				{
					id: "malformed-1",
					choices: [
						{
							delta: { reasoning_details: [{ type: "reasoning.text", text: "Alpha", index: 0 }] },
							index: 0,
						},
					],
				},
				// A malformed upstream fragment: the `text` field is an object instead of a string.
				// Only strings accumulate, so the stored value stays "Alpha" instead of
				// "Alpha[object Object]", which a later request would send back to the model.
				{
					id: "malformed-1",
					choices: [
						{
							delta: {
								reasoning_details: [{ type: "reasoning.text", text: { fragment: "object" }, index: 0 }],
							},
							index: 0,
						},
					],
				},
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			try {
				const chunks = await collectStream(handler.createMessage("test system prompt", []))

				// The malformed fragment is not displayable, so only the string fragment is yielded.
				expect(chunks).toEqual([{ type: "reasoning", text: "Alpha" }])
				expect(handler.getReasoningDetails()).toEqual([
					expect.objectContaining({ type: "reasoning.text", text: "Alpha", index: 0 }),
				])
			} finally {
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		// Reasoning-detail accumulation guards two sites: the fragment that creates the
		// stored entry and the fragments that append to it. Each case below mixes one malformed
		// fragment with one valid one, and asserts the emitted chunks and the stored detail in
		// full. A non-string value that reaches the stored detail is coerced on append and is
		// then replayed to the model by consolidation.
		const nonStringFragment = { fragment: "object" }
		type ReasoningGuardCase = {
			field: "text" | "summary" | "data"
			detailType: "reasoning.text" | "reasoning.summary" | "reasoning.encrypted"
			order: "first" | "later"
			expectedChunks: { type: "reasoning"; text: string }[]
		}
		// The malformed-later text case is pinned by the test above. This table covers the
		// creating fragment for all three fields and the appending fragment for the other two.
		// reasoning.encrypted displays nothing, so its emitted array stays empty.
		const reasoningGuardCases: ReasoningGuardCase[] = [
			{
				field: "text",
				detailType: "reasoning.text",
				order: "first",
				expectedChunks: [{ type: "reasoning", text: "Good" }],
			},
			{
				field: "summary",
				detailType: "reasoning.summary",
				order: "first",
				expectedChunks: [{ type: "reasoning", text: "Good" }],
			},
			{ field: "data", detailType: "reasoning.encrypted", order: "first", expectedChunks: [] },
			{
				field: "summary",
				detailType: "reasoning.summary",
				order: "later",
				expectedChunks: [{ type: "reasoning", text: "Good" }],
			},
			{ field: "data", detailType: "reasoning.encrypted", order: "later", expectedChunks: [] },
		]

		it.each(reasoningGuardCases)(
			"keeps a non-string reasoning_details $field fragment that arrives $order out of the emitted chunks and the stored detail",
			async ({ field, detailType, order, expectedChunks }) => {
				const handler = new OpenRouterHandler(mockOptions)
				const validFragment = { type: detailType, [field]: "Good", index: 0 }
				const malformedFragment = { type: detailType, [field]: nonStringFragment, index: 0 }
				const fragments =
					order === "first" ? [malformedFragment, validFragment] : [validFragment, malformedFragment]
				const mockStream = asyncStreamFrom(
					fragments.map((delta) => ({
						id: "reasoning-guard-1",
						choices: [{ delta: { reasoning_details: [delta] }, index: 0 }],
					})),
				)
				const mockCreate = vitest.fn().mockResolvedValue(mockStream)
				const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
				Object.defineProperty(OpenAI.prototype, "chat", {
					configurable: true,
					writable: true,
					value: { completions: { create: mockCreate } },
				})

				try {
					const chunks = await collectStream(handler.createMessage("test system prompt", []))

					expect(chunks).toEqual(expectedChunks)
					// The stored detail holds the string value only; the malformed fragment left no trace.
					// This array is the handler's consolidated reasoning details, built by
					// consolidateReasoningDetails at openrouter.ts:687, and a later request replays them.
					expect(handler.getReasoningDetails()).toEqual([
						expect.objectContaining({ type: detailType, index: 0, [field]: "Good" }),
					])
				} finally {
					if (originalChat) {
						Object.defineProperty(OpenAI.prototype, "chat", originalChat)
					}
				}
			},
		)

		it("yields the top-level reasoning delta when reasoning_details displayed nothing", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockStream = asyncStreamFrom([
				{ id: "reasoning-2", choices: [{ delta: { reasoning: "Thinking..." }, index: 0 }] },
				{ id: "reasoning-2", choices: [{ delta: { content: "answer" }, index: 0 }] },
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			try {
				const chunks = await collectStream(handler.createMessage("test system prompt", []))

				expect(chunks).toEqual([
					{ type: "reasoning", text: "Thinking..." },
					{ type: "text", text: "answer" },
				])
				// The top-level `reasoning` field is display-only: nothing reaches the stored details.
				expect(handler.getReasoningDetails()).toBeUndefined()
			} finally {
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("stops yielding and rejects with AbortError when the caller aborts between chunks", async () => {
			const controller = new AbortController()
			let iteratorClosed = false
			const mockStream = (async function* () {
				try {
					yield { id: "abort-1", choices: [{ delta: { content: "first" }, index: 0 }] }
					yield { id: "abort-1", choices: [{ delta: { content: "second" }, index: 0 }] }
				} finally {
					iteratorClosed = true
				}
			})()
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			try {
				const handler = new OpenRouterHandler(mockOptions)
				const generator = handler.createMessage("test system prompt", [], {
					taskId: "abort-task",
					abortSignal: controller.signal,
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "text", text: "first" })

				controller.abort()

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				// The Task.ts abort contract: name "AbortError", message ending in "aborted".
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				// A cancellation is not a provider failure: no ApiProviderError wrapper.
				expect(rejection).not.toBeInstanceOf(ApiProviderError)

				// The signal the SDK received is per-request, and the caller's stop aborts it.
				const forwarded = (mockCreate.mock.calls[0][1] as { signal: AbortSignal }).signal
				expect(forwarded).not.toBe(controller.signal)
				expect(forwarded.aborted).toBe(true)

				// Abrupt exit closes the SDK iterator, so the abandoned stream stops being read, and the
				// generator is finished: the second chunk never reached the consumer.
				expect(iteratorClosed).toBe(true)
				const settled = await generator.next()
				expect(settled.done).toBe(true)
			} finally {
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})
		// The between-chunks test above aborts after a chunk exists. These tests cover the
		// paths before the first chunk (pre-abort guard, lookup race, pending create, and
		// deferred lookup accept) plus SDK-originated aborts without a caller signal.

		it("fails fast without calling the API when the caller signal is already aborted", async () => {
			// The guard runs before model discovery, so neither the lookup nor the SDK request
			// may happen: an abort that arrived before createMessage started is settled here.
			const controller = new AbortController()
			controller.abort()
			const mockCreate = vitest.fn().mockResolvedValue(asyncStreamFrom([]))
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			try {
				const handler = new OpenRouterHandler(mockOptions)
				const generator = handler.createMessage("test system prompt", [], {
					taskId: "pre-abort-task",
					abortSignal: controller.signal,
				})

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockGetModelEndpoints).not.toHaveBeenCalled()
				expect(mockCreate).not.toHaveBeenCalled()
			} finally {
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("rejects with AbortError while the model lookup is still pending", async () => {
			// Model discovery is not signal-aware, so createMessage races it against the
			// per-request signal. The lookup is deferred here and settles only after the
			// abort, which is the order a slow endpoint fetch has in the real client.
			let resolveEndpoints: (value: unknown) => void = () => {}
			const endpointsDeferred = new Promise<unknown>((resolve) => {
				resolveEndpoints = resolve
			})
			mockGetModelEndpoints.mockReturnValue(endpointsDeferred)

			const controller = new AbortController()
			const mockCreate = vitest.fn().mockResolvedValue(asyncStreamFrom([]))
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			try {
				const handler = new OpenRouterHandler(mockOptions)
				const generator = handler.createMessage("test system prompt", [], {
					taskId: "lookup-abort-task",
					abortSignal: controller.signal,
				})
				// Starting the generator runs the body up to the lookup await, so the lookup is
				// the thing in flight when the caller aborts.
				const firstNext = generator.next()

				controller.abort()

				let rejection: unknown
				try {
					await firstNext
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				// A cancellation during discovery is still not a provider failure.
				expect(rejection).not.toBeInstanceOf(ApiProviderError)

				// The cancellation won the race, so no request was created. The lookup settles
				// only now: a late model result must not resurrect a cancelled request, and
				// the generator must be finished.
				expect(mockCreate).not.toHaveBeenCalled()
				resolveEndpoints({})
				const settled = await generator.next()
				expect(settled.done).toBe(true)
				expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1)
				expect(mockCreate).not.toHaveBeenCalled()
			} finally {
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("creates the request when a deferred model lookup settles before any cancellation", async () => {
			// The accept path through the same entry point and the same deferred lookup: a
			// slow fetch that finishes on its own must still build the request. A bridge
			// or merge that cancelled on its own would fail here, not only in the abort tests.
			let resolveEndpoints: (value: unknown) => void = () => {}
			const endpointsDeferred = new Promise<unknown>((resolve) => {
				resolveEndpoints = resolve
			})
			mockGetModelEndpoints.mockReturnValue(endpointsDeferred)

			const controller = new AbortController()
			const mockCreate = vitest.fn().mockResolvedValue(
				asyncStreamFrom([
					{
						id: mockOptions.openRouterModelId,
						choices: [{ delta: { content: "after a slow lookup" } }],
					},
				]),
			)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "lookup-accept-task",
					abortSignal: controller.signal,
				})
				const firstNext = generator.next()

				resolveEndpoints({})

				const first = await firstNext
				expect(first.value).toEqual({ type: "text", text: "after a slow lookup" })
				expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1)
				expect(mockCreate).toHaveBeenCalledTimes(1)
				// The SDK still receives a per-request signal, and a caller that never aborted
				// leaves it live for the life of the request.
				const forwarded = (mockCreate.mock.calls[0][1] as { signal: AbortSignal }).signal
				expect(forwarded).not.toBe(controller.signal)
				expect(forwarded.aborted).toBe(false)
				// Closing the generator aborts the per-request signal in finally cleanup.
				await generator.return(undefined)
				expect(forwarded.aborted).toBe(true)
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("rejects with AbortError when the caller aborts after the first chunk and the stream ends normally", async () => {
			const controller = new AbortController()
			const mockStream = asyncStreamFrom([
				{ id: "normal-end-abort-1", choices: [{ delta: { content: "first" }, index: 0 }] },
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "normal-end-abort-task",
					abortSignal: controller.signal,
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "text", text: "first" })

				controller.abort()

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockCaptureException).not.toHaveBeenCalled()
				expect((await generator.next()).done).toBe(true)
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("rejects with AbortError before the second event of the same chunk when aborted after the first yield", async () => {
			const controller = new AbortController()
			const mockStream = asyncStreamFrom([
				{
					id: "same-chunk-abort-1",
					choices: [{ delta: { reasoning: "Thinking...", content: "should not yield" }, index: 0 }],
				},
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "same-chunk-abort-task",
					abortSignal: controller.signal,
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "reasoning", text: "Thinking..." })

				controller.abort()

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockCaptureException).not.toHaveBeenCalled()
				expect((await generator.next()).done).toBe(true)
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("forwards a per-request abort signal for non-Anthropic models", async () => {
			const controller = new AbortController()
			const mockCreate = vitest
				.fn()
				.mockResolvedValue(
					asyncStreamFrom([{ id: "non-anthropic-1", choices: [{ delta: { content: "hello" }, index: 0 }] }]),
				)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(
					makeApiHandlerOptions({ ...mockOptions, openRouterModelId: "openai/gpt-4o" }),
				)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "non-anthropic-abort-task",
					abortSignal: controller.signal,
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "text", text: "hello" })

				const requestOptions = mockCreate.mock.calls[0][1] as {
					headers?: Record<string, string>
					signal: AbortSignal
				}
				expect(requestOptions.headers).toBeUndefined()
				expect(requestOptions.signal).toBeDefined()
				expect(requestOptions.signal).not.toBe(controller.signal)
				expect(requestOptions.signal.aborted).toBe(false)

				await generator.return(undefined)
				expect(requestOptions.signal.aborted).toBe(true)
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("raises StreamStopError with usage for a content_filter response when not aborted", async () => {
			const mockStream = asyncStreamFrom([
				{
					id: "stop-1",
					choices: [{ delta: { content: "partial" }, finish_reason: "content_filter", index: 0 }],
				},
				{
					id: "stop-1",
					choices: [],
					usage: { prompt_tokens: 12, completion_tokens: 5, cost: 0.002 },
				},
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "stream-stop-task",
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "text", text: "partial" })

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(StreamStopError)
				expect((rejection as StreamStopError).stopReason).toBe("content_filter")
				expect((rejection as StreamStopError).usage).toEqual({
					type: "usage",
					inputTokens: 12,
					outputTokens: 5,
					cacheReadTokens: undefined,
					cacheWriteTokens: undefined,
					reasoningTokens: undefined,
					totalCost: 0.002,
				})
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("prefers caller AbortError over a buffered StreamStopError", async () => {
			const controller = new AbortController()
			const mockStream = asyncStreamFrom([
				{
					id: "stop-abort-1",
					choices: [{ delta: { content: "partial" }, finish_reason: "content_filter", index: 0 }],
				},
				{
					id: "stop-abort-1",
					choices: [],
					usage: { prompt_tokens: 12, completion_tokens: 5, cost: 0.002 },
				},
			])
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "stream-stop-abort-task",
					abortSignal: controller.signal,
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "text", text: "partial" })

				controller.abort()

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(StreamStopError)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockCaptureException).not.toHaveBeenCalled()
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("rejects with AbortError while chat.completions.create is still pending", async () => {
			let resolveCreate: (value: unknown) => void = () => {}
			const createDeferred = new Promise<unknown>((resolve) => {
				resolveCreate = resolve
			})
			let markCreateStarted: () => void = () => {}
			const createStarted = new Promise<void>((resolve) => {
				markCreateStarted = resolve
			})

			const controller = new AbortController()
			const mockCreate = vitest.fn().mockImplementation(() => {
				markCreateStarted()
				return createDeferred
			})
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "create-abort-task",
					abortSignal: controller.signal,
				})
				const firstNext = generator.next()

				await createStarted
				controller.abort()

				let rejection: unknown
				try {
					await firstNext
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockCaptureException).not.toHaveBeenCalled()
				expect(mockCreate).toHaveBeenCalledTimes(1)

				resolveCreate(asyncStreamFrom([]))
				const settled = await generator.next()
				expect(settled.done).toBe(true)
			} finally {
				resolveCreate(asyncStreamFrom([]))
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("normalizes SDK APIUserAbortError thrown during create without a caller abort signal", async () => {
			const sdkAbortError = Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" })
			const mockCreate = vitest.fn().mockRejectedValue(sdkAbortError)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "sdk-create-abort-task",
				})

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockCaptureException).not.toHaveBeenCalled()
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})

		it("normalizes SDK APIUserAbortError thrown mid-stream without a caller abort signal", async () => {
			const sdkAbortError = Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" })
			const mockStream = (async function* () {
				yield { id: "sdk-stream-abort-1", choices: [{ delta: { content: "first" }, index: 0 }] }
				throw sdkAbortError
			})()
			const mockCreate = vitest.fn().mockResolvedValue(mockStream)
			const originalChat = Object.getOwnPropertyDescriptor(OpenAI.prototype, "chat")
			Object.defineProperty(OpenAI.prototype, "chat", {
				configurable: true,
				writable: true,
				value: { completions: { create: mockCreate } },
			})

			let generator: ReturnType<OpenRouterHandler["createMessage"]> | undefined
			try {
				const handler = new OpenRouterHandler(mockOptions)
				generator = handler.createMessage("test system prompt", [], {
					taskId: "sdk-stream-abort-task",
				})

				const first = await generator.next()
				expect(first.value).toEqual({ type: "text", text: "first" })

				let rejection: unknown
				try {
					await generator.next()
				} catch (error) {
					rejection = error
				}
				expect(rejection).toBeInstanceOf(Error)
				expect((rejection as Error).name).toBe("AbortError")
				expect((rejection as Error).message).toBe(`The ${providerIdentifiers.openrouter} request was aborted`)
				expect(rejection).not.toBeInstanceOf(ApiProviderError)
				expect(mockCaptureException).not.toHaveBeenCalled()
			} finally {
				await generator?.return(undefined)
				if (originalChat) {
					Object.defineProperty(OpenAI.prototype, "chat", originalChat)
				}
			}
		})
	})

	describe("completePrompt", () => {
		it("returns correct response", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockResponse = { choices: [{ message: { content: "test completion" } }] }

			const mockCreate = vitest.fn().mockResolvedValue(mockResponse)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			const result = await handler.completePrompt("test prompt")

			expect(result).toBe("test completion")

			expect(mockCreate).toHaveBeenCalledWith(
				{
					model: mockOptions.openRouterModelId,
					max_tokens: 8192,
					temperature: 0,
					messages: [{ role: "user", content: "test prompt" }],
					stream: false,
				},
				{ headers: { "x-anthropic-beta": "fine-grained-tool-streaming-2025-05-14" } },
			)
		})

		it("handles API errors and captures telemetry", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockError = {
				error: {
					message: "API Error",
					code: 500,
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockError)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("openrouter API Error 500: API Error")

			// Verify telemetry was captured
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "openrouter API Error 500: API Error",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
					errorCode: 500,
					status: 500,
				}),
			)
		})

		it("handles unexpected errors and captures telemetry", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Unexpected error")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("Unexpected error")

			// Verify telemetry was captured (filtering now happens inside PostHogTelemetryClient)
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Unexpected error",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes SDK exceptions with status 429 to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Rate limit exceeded: free-models-per-day") as any
			error.status = 429
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("Rate limit exceeded")

			// captureException is called, but PostHogTelemetryClient filters out 429 errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Rate limit exceeded: free-models-per-day",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes SDK exceptions with 429 in message to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("429 Rate limit exceeded: free-models-per-day")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("429 Rate limit exceeded")

			// captureException is called, but PostHogTelemetryClient filters out 429 errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "429 Rate limit exceeded: free-models-per-day",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes SDK exceptions containing 'rate limit' to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const error = new Error("Request failed due to rate limit")
			const mockCreate = vitest.fn().mockRejectedValue(error)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow("rate limit")

			// captureException is called, but PostHogTelemetryClient filters out rate limit errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "Request failed due to rate limit",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
				}),
			)
		})

		it("passes 429 rate limit errors from response to telemetry (filtering happens in PostHogTelemetryClient)", async () => {
			const handler = new OpenRouterHandler(mockOptions)
			const mockError = {
				error: {
					message: "Rate limit exceeded",
					code: 429,
				},
			}

			const mockCreate = vitest.fn().mockResolvedValue(mockError)
			;(OpenAI as any).prototype.chat = {
				completions: { create: mockCreate },
			} as any

			await expect(handler.completePrompt("test prompt")).rejects.toThrow(
				"openrouter API Error 429: Rate limit exceeded",
			)

			// captureException is called, but PostHogTelemetryClient filters out 429 errors internally
			expect(mockCaptureException).toHaveBeenCalledWith(
				expect.objectContaining({
					message: "openrouter API Error 429: Rate limit exceeded",
					provider: providerIdentifiers.openrouter,
					modelId: mockOptions.openRouterModelId,
					operation: "completePrompt",
					errorCode: 429,
					status: 429,
				}),
			)
		})

		it("pins error casing at both sinks for every completePrompt failure path (#1302)", async () => {
			const cases = [
				{
					name: "error body in the response",
					setup: () => ({
						mockCreate: vitest.fn().mockResolvedValue({ error: { message: "API Error", code: 500 } }),
						expectedMessage: "openrouter API Error 500: API Error",
					}),
				},
				{
					name: "parsed OpenRouter error from the SDK",
					setup: () => {
						const sdkError = new Error("sdk failure") as Error & {
							error: { message: string; code: number }
						}
						sdkError.error = { message: "Upstream failed", code: 502 }
						return {
							mockCreate: vitest.fn().mockRejectedValue(sdkError),
							expectedMessage: "openrouter completion error: sdk failure",
						}
					},
				},
				{
					name: "fallback error",
					setup: () => ({
						mockCreate: vitest.fn().mockRejectedValue(new Error("Unexpected error")),
						expectedMessage: "openrouter completion error: Unexpected error",
					}),
				},
			]

			for (const { name, setup } of cases) {
				const handler = new OpenRouterHandler(mockOptions)
				const { mockCreate, expectedMessage } = setup()
				// Structural double: the handler only calls chat.completions.create.
				const openAIPrototype = OpenAI as unknown as {
					prototype: { chat: { completions: { create: typeof mockCreate } } }
				}
				openAIPrototype.prototype.chat = { completions: { create: mockCreate } }

				// Each case must emit its own telemetry capture.
				mockCaptureException.mockClear()

				let thrown: unknown
				try {
					await handler.completePrompt("test prompt")
				} catch (error) {
					thrown = error
				}

				// The literals are pinned on purpose: an assertion through
				// providerIdentifiers.openrouter on both sides cannot catch drift.
				expect(thrown, `${name}: expected the handler to throw`).toBeInstanceOf(Error)
				expect((thrown as Error).message, name).toBe(expectedMessage)

				expect(mockCaptureException.mock.calls.length, name).toBe(1)
				const captured = mockCaptureException.mock.calls[0]?.[0]
				expect(captured, name).toBeInstanceOf(ApiProviderError)
				const properties = extractApiProviderErrorProperties(captured as ApiProviderError)
				expect(properties.provider, name).toBe("openrouter")

				// Sinks agree: the message label uses the telemetry spelling.
				expect((thrown as Error).message.startsWith("openrouter"), name).toBe(true)
				expect((thrown as Error).message, name).not.toContain("OpenRouter")
			}
		})
	})

	describe("model catalog", () => {
		it("reports its cache scope", () => {
			const handler = new OpenRouterHandler(mockOptions)
			expect(handler.getModelCacheScope()).toEqual({ urlScoped: false, keyScoped: false, authScoped: false })
		})

		it("does not fetch the catalog in the constructor", async () => {
			const { getModels } = await import("../fetchers/modelCache")

			new OpenRouterHandler(mockOptions)

			expect(getModels).not.toHaveBeenCalled()
			expect(mockGetModelEndpoints).not.toHaveBeenCalled()
		})

		it("populates models and endpoints when ensureModelFetched resolves", async () => {
			mockGetModelEndpoints.mockResolvedValue({
				moonshotai: {
					maxTokens: 1000,
					contextWindow: 2000,
					supportsPromptCache: false,
					description: "Moonshot endpoint",
				},
			})

			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					...mockOptions,
					openRouterSpecificProvider: "moonshotai",
				}),
			)

			// Before the pre-warm both catalogs are empty, so getModel() falls back
			// to the hardcoded default info.
			expect(handler.getModel().info).toBe(openRouterDefaultModelInfo)

			await handler.ensureModelFetched()

			// The endpoint catalog is populated and selected for the specific provider.
			expect(handler.getModel().info.description).toBe("Moonshot endpoint")
			expect(handler.getModel().info.contextWindow).toBe(2000)

			// The model catalog is populated too: without a specific provider the
			// fetched record (not the hardcoded default) is used.
			const plainHandler = new OpenRouterHandler(mockOptions)
			await plainHandler.ensureModelFetched()
			expect(plainHandler.getModel().info.description).toBe("Claude 3.7 Sonnet")
		})

		it("retries while a selected provider's endpoint catalog is empty", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					...mockOptions,
					openRouterSpecificProvider: "moonshotai",
				}),
			)

			// The model-level catalog resolves, but the endpoint request produced
			// nothing (e.g. it timed out). getModel() would fall back to the
			// model-level record, so the load must stay retryable.
			await handler.ensureModelFetched()
			expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1)

			await handler.ensureModelFetched()
			expect(mockGetModelEndpoints).toHaveBeenCalledTimes(2)

			mockGetModelEndpoints.mockResolvedValue({
				moonshotai: {
					maxTokens: 1000,
					contextWindow: 2000,
					supportsPromptCache: false,
					description: "Moonshot endpoint",
				},
			})

			await handler.ensureModelFetched()
			expect(mockGetModelEndpoints).toHaveBeenCalledTimes(3)
			expect(handler.getModel().info.description).toBe("Moonshot endpoint")

			// Both catalogs are populated, so the load is now memoized.
			await handler.ensureModelFetched()
			expect(mockGetModelEndpoints).toHaveBeenCalledTimes(3)
		})

		it("memoizes the default-provider load even when the endpoint catalog is empty", async () => {
			const handler = new OpenRouterHandler(mockOptions)

			await handler.ensureModelFetched()
			await handler.ensureModelFetched()

			// Without a selected provider the model-level catalog is what getModel()
			// uses, so an empty endpoint response must not force a refetch.
			expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1)
		})

		it("treats the [default] provider sentinel as the default provider", async () => {
			const handler = new OpenRouterHandler(
				makeApiHandlerOptions({
					...mockOptions,
					openRouterSpecificProvider: OPENROUTER_DEFAULT_PROVIDER_NAME,
				}),
			)

			await handler.ensureModelFetched()
			await handler.ensureModelFetched()

			expect(mockGetModelEndpoints).toHaveBeenCalledTimes(1)
		})
	})
})
