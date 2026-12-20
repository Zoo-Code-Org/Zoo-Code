import { Anthropic } from "@anthropic-ai/sdk"

import { CommandCodeHandler } from "../command-code"
import { getNativeTools } from "../../../core/prompts/tools/native-tools"
import { clearAllMocks } from "../../../test-utils/reset"

const mockCreate = vi.fn()
const mockFetch = vi.fn()

vi.mock("axios", () => ({
	default: {
		get: (...args: unknown[]) => mockFetch(...args),
	},
}))

describe("CommandCodeHandler", () => {
	beforeEach(() => {
		clearAllMocks()
		mockFetch.mockResolvedValue({
			data: {
				data: [
					{
						id: "deepseek/deepseek-v4.1-flash",
						name: "DeepSeek V4.1 Flash",
						context_length: 1_000_000,
						supported_endpoints: ["/chat/completions"],
					},
					{
						id: "google/gemini-3.5-flash",
						name: "Gemini 3.5 Flash",
						context_length: 1_000_000,
						supported_endpoints: ["/chat/completions"],
					},
					{
						id: "no-tools/plain-chat",
						name: "Plain Chat",
						context_length: 128_000,
						supported_endpoints: ["/chat/completions"],
					},
				],
			},
		})
	})

	function attachClientMock(handler: CommandCodeHandler) {
		;(
			handler as unknown as { client: { chat: { completions: { create: (...args: unknown[]) => unknown } } } }
		).client = {
			chat: {
				completions: {
					create: (...args: unknown[]) => {
						mockCreate(...args)
						return (async function* () {
							yield { choices: [{ delta: { content: "ok" } }] }
						})()
					},
				},
			},
		}
	}

	async function drainStream(stream: AsyncIterable<unknown>) {
		for await (const _chunk of stream) {
			// consume
		}
	}

	it("sends fast low reasoning and request options for completePrompt", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		const mockComplete = vi.fn().mockResolvedValue({
			choices: [{ message: { content: "Enhanced prompt" } }],
		})
		;(
			handler as unknown as { client: { chat: { completions: { create: (...args: unknown[]) => unknown } } } }
		).client = {
			chat: {
				completions: {
					create: mockComplete,
				},
			},
		}

		const result = await handler.completePrompt("improve this", { timeoutMs: 1500 })

		expect(result).toBe("Enhanced prompt")
		const [body, requestOptions] = mockComplete.mock.calls[0]
		expect(body.reasoning_effort).toBe("low")
		expect(body.stream).toBe(false)
		expect(requestOptions).toEqual({ timeout: 1500 })
		expect(mockFetch).not.toHaveBeenCalled()
	})

	it("preserves status and code when completePrompt wraps a gateway 400", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "meta/muse-ember-1.1",
		})
		const apiError = new Error(
			"400 This request exceeds the model's maximum context length. Shorten or compact the conversation and retry.",
		) as Error & { status?: number; code?: string; error?: unknown }
		apiError.status = 400
		apiError.code = "context_length_exceeded"
		apiError.error = { code: "context_length_exceeded", type: "invalid_request_error" }
		const mockComplete = vi.fn().mockRejectedValue(apiError)
		;(
			handler as unknown as { client: { chat: { completions: { create: (...args: unknown[]) => unknown } } } }
		).client = {
			chat: {
				completions: {
					create: mockComplete,
				},
			},
		}

		let captured: unknown
		try {
			await handler.completePrompt("improve this")
		} catch (err) {
			captured = err
		}

		expect((captured as Error).message).toContain("Command Code completion error:")
		expect((captured as { status?: number }).status).toBe(400)
		expect((captured as { code?: string }).code).toBe("context_length_exceeded")
	})

	it("forwards the abort signal and bounded timeout to streaming agent requests", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		attachClientMock(handler)
		const controller = new AbortController()

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t-stream",
				abortSignal: controller.signal,
				timeoutMs: 2500.2,
			}),
		)

		const [body, requestOptions] = mockCreate.mock.calls[0]
		expect(body.stream).toBe(true)
		expect(requestOptions).toEqual({ signal: controller.signal, timeout: 2501 })
	})

	it("trims the API key and emits valid strict OpenAI tool schemas without null in enums", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "  cmd_test_key \n",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t1",
				tools: getNativeTools({ mcpLoad: true }),
				tool_choice: "auto",
				parallelToolCalls: true,
			}),
		)

		expect((handler as unknown as { apiKey?: string }).apiKey).toBe("cmd_test_key")
		expect(mockCreate).toHaveBeenCalledTimes(1)
		const body = mockCreate.mock.calls[0][0]
		expect(body.parallel_tool_calls).toBe(true)
		expect(body.tool_choice).toBe("auto")

		const serializedTools = JSON.stringify(body.tools)
		// Nullable enums must never leave `null` inside an enum when type becomes "string".
		expect(serializedTools).not.toContain(",null]")
		expect(serializedTools).not.toContain("[null")
	})

	it("omits tool_choice and parallel_tool_calls when tools are not passed", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t1",
			}),
		)

		const body = mockCreate.mock.calls[0][0]
		expect(body.tools).toBeUndefined()
		expect(body.tool_choice).toBeUndefined()
		expect(body.parallel_tool_calls).toBeUndefined()
	})

	it("sends prompt_cache_key from taskId only when the model supports prompt cache", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		;(handler as unknown as { models: Record<string, unknown> }).models = {
			"deepseek/deepseek-v4.1-flash": {
				maxTokens: 4096,
				contextWindow: 128_000,
				supportsPromptCache: true,
			},
		}
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t-cache-key",
			}),
		)

		expect(mockCreate.mock.calls[0][0].prompt_cache_key).toBe("t-cache-key")
	})

	it("omits prompt_cache_key when the model does not support prompt cache", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		;(handler as unknown as { models: Record<string, unknown> }).models = {
			"deepseek/deepseek-v4.1-flash": {
				maxTokens: 4096,
				contextWindow: 128_000,
				supportsPromptCache: false,
			},
		}
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t-cache-key",
			}),
		)

		expect(mockCreate.mock.calls[0][0]).not.toHaveProperty("prompt_cache_key")
	})

	it("omits tools when the resolved model reports supportsToolCalling=false", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "no-tools/plain-chat",
		})
		;(handler as unknown as { models: Record<string, unknown> }).models = {
			"no-tools/plain-chat": {
				maxTokens: 4096,
				contextWindow: 128_000,
				supportsPromptCache: false,
				supportsToolCalling: false,
			},
		}
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t1",
				tools: getNativeTools({ mcpLoad: false }),
				tool_choice: "auto",
			}),
		)

		const body = mockCreate.mock.calls[0][0]
		expect(body.tools).toBeUndefined()
		expect(body.tool_choice).toBeUndefined()
		expect(body.parallel_tool_calls).toBeUndefined()
	})

	it("clamps unsupported reasoning_effort (e.g. max -> xhigh for Gemini) and omits disallowed values", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "google/gemini-3.5-flash",
			enableReasoningEffort: true,
			reasoningEffort: "max",
		})
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t1",
			}),
		)

		expect(mockCreate.mock.calls[0][0].reasoning_effort).toBe("xhigh")

		// Minimal is not in Gemini's supported list and has no narrower match.
		const minimalHandler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "google/gemini-3.5-flash",
			enableReasoningEffort: true,
			reasoningEffort: "minimal",
		})
		attachClientMock(minimalHandler)
		await drainStream(
			minimalHandler.createMessage(
				"sys",
				[{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[],
				{ taskId: "t2" },
			),
		)
		expect(mockCreate.mock.calls[1][0].reasoning_effort).toBeUndefined()
	})

	it("forwards metadata.reasoningEffort when user left reasoning on Auto and clamps safely", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		attachClientMock(handler)

		await drainStream(
			handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
				taskId: "t-auto",
				reasoningEffort: "low",
			}),
		)

		expect(mockCreate.mock.calls[0][0].reasoning_effort).toBe("low")
	})

	it("enriches 400 errors with model and gateway code/param details while preserving status", async () => {
		const handler = new CommandCodeHandler({
			commandCodeApiKey: "cmd_test_key",
			commandCodeModelId: "deepseek/deepseek-v4.1-flash",
		})
		;(handler as unknown as { client: { chat: { completions: { create: () => Promise<never> } } } }).client = {
			chat: {
				completions: {
					create: () =>
						Promise.reject(
							Object.assign(new Error("400 status code (no body)"), {
								status: 400,
								code: "invalid_request_error",
								param: "tools",
							}),
						),
				},
			},
		}

		await expect(
			drainStream(
				handler.createMessage("sys", [{ role: "user", content: "hi" }] as Anthropic.Messages.MessageParam[], {
					taskId: "t1",
				}),
			),
		).rejects.toMatchObject({
			status: 400,
			message: expect.stringContaining("deepseek/deepseek-v4.1-flash"),
		})
	})
})
