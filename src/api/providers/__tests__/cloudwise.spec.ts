// npx vitest run src/api/providers/__tests__/cloudwise.spec.ts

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

import { cloudWiseDefaultModelId } from "@roo-code/types"

import { CloudWiseHandler } from "../cloudwise"
import { getModels } from "../fetchers/modelCache"
import { ApiHandlerOptions } from "../../../shared/api"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"
import { clearAllMocks } from "../../../test-utils/reset"

vitest.mock("openai")
vitest.mock("delay", () => ({ default: vitest.fn(() => Promise.resolve()) }))
vitest.mock("../fetchers/modelCache", () => ({
	getModels: vitest.fn().mockImplementation(() =>
		Promise.resolve({
			"glm-5.3": {
				maxTokens: 65536,
				contextWindow: 1048576,
				supportsImages: false,
				supportsPromptCache: true,
				inputPrice: 1.4,
				outputPrice: 4.4,
				cacheReadsPrice: 0.26,
				description: "Z.ai GLM-5.3 via CloudWise MaaS.",
			},
			"openai/o3-mini": {
				maxTokens: 4096,
				contextWindow: 128000,
				supportsImages: false,
				supportsPromptCache: false,
				description: "o3-mini via CloudWise",
			},
		}),
	),
	refreshModels: vitest.fn(async (options, handler) => {
		const { getModels } = await import("../fetchers/modelCache")
		return getModels(options, handler)
	}),
	getModelsFromCache: vitest.fn().mockReturnValue(undefined),
}))

const mockCreate = vitest.fn()

;(OpenAI as unknown as { mockImplementation: (fn: () => unknown) => void }).mockImplementation(function () {
	return {
		chat: { completions: { create: mockCreate } },
	}
})

describe("CloudWiseHandler", () => {
	const mockOptions: ApiHandlerOptions = {
		cloudWiseApiKey: "test-key",
		cloudWiseModelId: "glm-5.3",
	}

	beforeEach(() => {
		clearAllMocks()
		mockCreate.mockClear()
	})

	it("initializes the OpenAI client with the CloudWise base URL and key", () => {
		const handler = new CloudWiseHandler(mockOptions)
		expect(handler).toBeInstanceOf(CloudWiseHandler)
		expect(OpenAI).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://api-us.cloudwise.ai/api/v1",
				apiKey: "test-key",
			}),
		)
	})

	it("honors a configured regional base URL", () => {
		new CloudWiseHandler({ ...mockOptions, cloudWiseBaseUrl: "https://example.test/api/v1" })
		expect(OpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: "https://example.test/api/v1" }))
	})

	describe("fetchModel", () => {
		it("returns the configured model info", async () => {
			const handler = new CloudWiseHandler(mockOptions)
			const result = await handler.fetchModel()
			expect(result.id).toBe("glm-5.3")
			expect(result.info.maxTokens).toBe(65536)
			expect(result.info.contextWindow).toBe(1048576)
			expect(result.info.cacheReadsPrice).toBe(0.26)
		})

		it("falls back to the default model id when none is configured", async () => {
			const handler = new CloudWiseHandler({ cloudWiseApiKey: "test-key" })
			const result = await handler.fetchModel()
			expect(result.id).toBe(cloudWiseDefaultModelId)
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
			const handler = new CloudWiseHandler(mockOptions)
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

		it("sends max_tokens rather than max_completion_tokens", async () => {
			const handler = new CloudWiseHandler(mockOptions)
			await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))

			const body = mockCreate.mock.calls[0][0]
			expect(body.max_tokens).toBe(65536)
			expect(body.max_completion_tokens).toBeUndefined()
			expect(body.stream).toBe(true)
			expect(body.stream_options).toEqual({ include_usage: true })
		})

		it("yields nothing for a chunk whose delta has no content, reasoning or tool calls", async () => {
			mockCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{ choices: [{ delta: {}, index: 0 }], usage: null },
					{ choices: [], usage: null },
				]),
			)

			const handler = new CloudWiseHandler(mockOptions)
			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))

			expect(chunks).toEqual([])
		})

		it("reports undefined cache reads when usage has no prompt_tokens_details", async () => {
			mockCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{
						choices: [{ delta: {}, index: 0 }],
						usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
					},
				]),
			)

			const handler = new CloudWiseHandler(mockOptions)
			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))

			expect(chunks).toEqual([
				{
					type: "usage",
					inputTokens: 3,
					outputTokens: 2,
					cacheReadTokens: undefined,
				},
			])
		})

		it("skips the reasoning chunk when reasoning_content is an empty string", async () => {
			mockCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "Hi", reasoning_content: "" }, index: 0 }],
						usage: null,
					},
				]),
			)

			const handler = new CloudWiseHandler(mockOptions)
			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))

			expect(chunks).toEqual([{ type: "text", text: "Hi" }])
		})

		it("emits reasoning from the OpenRouter-style `reasoning` field when reasoning_content is absent", async () => {
			mockCreate.mockImplementation(async () =>
				asyncStreamFrom([
					{
						choices: [{ delta: { content: "Hi", reasoning: "thinking…" }, index: 0 }],
						usage: null,
					},
				]),
			)

			const handler = new CloudWiseHandler(mockOptions)
			const chunks = await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))

			expect(chunks).toContainEqual({ type: "reasoning", text: "thinking…" })
		})

		it("sends an explicitly configured model temperature", async () => {
			const handler = new CloudWiseHandler({ ...mockOptions, modelTemperature: 0.2 })
			await collectStream(handler.createMessage("sys", [{ role: "user", content: "Hi" }]))

			const [body] = mockCreate.mock.calls[0]
			expect(body).toEqual(expect.objectContaining({ temperature: 0.2 }))
		})

		it("honors metadata.parallelToolCalls false", async () => {
			const handler = new CloudWiseHandler(mockOptions)
			await collectStream(
				handler.createMessage("sys", [{ role: "user", content: "Hi" }], {
					taskId: "task-1",
					parallelToolCalls: false,
				}),
			)

			const [body] = mockCreate.mock.calls[0]
			expect(body).toEqual(expect.objectContaining({ parallel_tool_calls: false }))
		})
	})

	describe("completePrompt", () => {
		it("returns the completion text", async () => {
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "done" } }] })

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("say done")).resolves.toBe("done")
		})

		it("wraps errors with a CloudWise prefix", async () => {
			mockCreate.mockRejectedValue(new Error("boom"))

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("say done")).rejects.toThrow("CloudWise completion error: boom")
		})
	})

	describe("completePrompt coverage", () => {
		it("omits temperature for a model that does not support it", async () => {
			mockCreate.mockResolvedValue({ choices: [] })

			const handler = new CloudWiseHandler({ cloudWiseApiKey: "test-key", cloudWiseModelId: "openai/o3-mini" })
			await expect(handler.completePrompt("hi")).resolves.toBe("")

			const body = mockCreate.mock.calls[0][0]
			expect(body.model).toBe("openai/o3-mini")
			expect(body.stream).toBe(false)
			// No temperature key at all, rather than an explicit undefined.
			expect("temperature" in body).toBe(false)
		})

		it("returns an empty string when the reply has no choices", async () => {
			mockCreate.mockResolvedValue({ choices: [] })

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("hi")).resolves.toBe("")
		})

		it("returns an empty string when the message content is missing", async () => {
			mockCreate.mockResolvedValue({ choices: [{ message: {} }] })

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("hi")).resolves.toBe("")
		})

		it("rethrows a non-Error rejection unchanged", async () => {
			mockCreate.mockRejectedValue("plain string failure")

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("hi")).rejects.toBe("plain string failure")
		})
	})

	describe("cancellation", () => {
		it("forwards the caller signal to the streaming SDK call", async () => {
			mockCreate.mockResolvedValue(asyncStreamFrom([]))
			const controller = new AbortController()

			const handler = new CloudWiseHandler(mockOptions)
			for await (const _ of handler.createMessage("sys", [{ role: "user", content: "Hi" }], {
				taskId: "t",
				abortSignal: controller.signal,
			})) {
				// drain
			}

			const opts = mockCreate.mock.calls[0][1]
			expect(opts?.signal).toBeInstanceOf(AbortSignal)
		})

		it("forwards the caller signal to the non-streaming SDK call", async () => {
			mockCreate.mockResolvedValue({ choices: [{ message: { content: "ok" } }] })
			const controller = new AbortController()

			const handler = new CloudWiseHandler(mockOptions)
			await handler.completePrompt("hi", { abortSignal: controller.signal })

			const opts = mockCreate.mock.calls[0][1]
			expect(opts?.signal).toBeInstanceOf(AbortSignal)
		})

		it("fails fast without issuing a request when already aborted", async () => {
			const controller = new AbortController()
			controller.abort()

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("hi", { abortSignal: controller.signal })).rejects.toMatchObject({
				name: "AbortError",
			})
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("maps an SDK abort to the provider abort error", async () => {
			const controller = new AbortController()
			const err = new Error("Request was aborted.")
			err.name = "APIUserAbortError"
			mockCreate.mockRejectedValue(err)

			const handler = new CloudWiseHandler(mockOptions)
			await expect(handler.completePrompt("hi", { abortSignal: controller.signal })).rejects.toMatchObject({
				name: "AbortError",
			})
		})
	})

	describe("cancellation during model discovery", () => {
		it("rejects without starting discovery when already aborted", async () => {
			const controller = new AbortController()
			controller.abort()

			const handler = new CloudWiseHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			await expect(
				collectStream(handler.createMessage("sys", messages, { taskId: "t", abortSignal: controller.signal })),
			).rejects.toMatchObject({ name: "AbortError" })

			expect(getModels).not.toHaveBeenCalled()
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("stops waiting for the catalog when aborted mid-discovery", async () => {
			// A catalog fetch that never settles: only the abort can release the caller.
			vitest.mocked(getModels).mockImplementationOnce(() => new Promise(() => {}))

			const controller = new AbortController()
			const handler = new CloudWiseHandler(mockOptions)
			const messages: Anthropic.Messages.MessageParam[] = [{ role: "user", content: "Hi" }]

			const stream = handler.createMessage("sys", messages, { taskId: "t", abortSignal: controller.signal })
			const settled = collectStream(stream)
			controller.abort()

			await expect(settled).rejects.toMatchObject({ name: "AbortError" })
			expect(mockCreate).not.toHaveBeenCalled()
		})

		it("stops waiting for the catalog when completePrompt is aborted mid-discovery", async () => {
			vitest.mocked(getModels).mockImplementationOnce(() => new Promise(() => {}))

			const controller = new AbortController()
			const handler = new CloudWiseHandler(mockOptions)

			const settled = handler.completePrompt("hi", { abortSignal: controller.signal })
			controller.abort()

			await expect(settled).rejects.toMatchObject({ name: "AbortError" })
			expect(mockCreate).not.toHaveBeenCalled()
		})
	})
})
