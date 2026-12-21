// npx vitest run api/providers/__tests__/base-openai-compatible-provider-timeout.spec.ts

import type { ModelInfo } from "@roo-code/types"

import { BaseOpenAiCompatibleProvider } from "../base-openai-compatible-provider"

// Mock the timeout config utility
vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn(),
}))

import { getApiRequestTimeout } from "../utils/timeout-config"

import { clearAllMocks } from "../../../test-utils/reset"
import { asyncStreamFrom, collectStream } from "../../../test-utils/stream"

// Mock OpenAI and capture constructor calls. The abort error class must stay the
// real one: error-handler classifies it with instanceof, so a stand-in would make
// the timeout assertion pass for the wrong reason.
const { mockOpenAIConstructor, mockCreate } = vitest.hoisted(() => ({
	mockOpenAIConstructor: vitest.fn(),
	mockCreate: vitest.fn(),
}))

// The abort error class must stay the real one: error-handler classifies it with
// instanceof, so a stand-in would make the timeout assertion pass for the wrong reason.
vitest.mock("openai", async (importOriginal) => {
	const actual = (await importOriginal()) as { APIUserAbortError: new () => Error }
	return {
		__esModule: true,
		APIUserAbortError: actual.APIUserAbortError,
		default: vitest.fn().mockImplementation(function (config) {
			mockOpenAIConstructor(config)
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

// Create a concrete test implementation of the abstract base class
class TestOpenAiCompatibleProvider extends BaseOpenAiCompatibleProvider<"test-model"> {
	constructor(apiKey: string) {
		const testModels: Record<"test-model", ModelInfo> = {
			"test-model": {
				maxTokens: 4096,
				contextWindow: 128000,
				supportsImages: false,
				supportsPromptCache: false,
				inputPrice: 0.5,
				outputPrice: 1.5,
			},
		}

		super({
			providerName: "TestProvider",
			baseURL: "https://test.example.com/v1",
			defaultProviderModelId: "test-model",
			providerModels: testModels,
			apiKey,
		})
	}
}

describe("BaseOpenAiCompatibleProvider Timeout Configuration", () => {
	it.each([undefined, Number.NaN])("keeps the SDK timeout untouched for %s", async (timeoutMs) => {
		const provider = new TestOpenAiCompatibleProvider("test-key")
		const signal = new AbortController().signal
		// createStream no longer composes the abort wiring itself: createMessage builds the
		// per-request config and hands it over as the SDK options. These rows pin the option
		// createStream still owns - the per-request SDK timeout - and that the config it was
		// given is forwarded untouched.
		await provider["createStream"]("system", [], { taskId: "task", timeoutMs, abortSignal: signal }, { signal })

		expect(mockCreate.mock.calls.at(-1)?.[1]).toEqual(expect.objectContaining({ signal }))
		expect(mockCreate.mock.calls.at(-1)?.[1]).not.toHaveProperty("timeout")
		await provider["createStream"]("system", [], { taskId: "task", timeoutMs })
		expect(mockCreate.mock.calls.at(-1)?.[1]).toBeUndefined()

		// An unusable timeoutMs is read in createMessage, not in createStream, so the row has to
		// go through createMessage as well: a createStream-only row stays green even when
		// createMessage forwards the raw value, and it is the SDK that turns timeout: 0 into an
		// immediate abort and rejects a NaN delay.
		mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))
		await collectStream(provider.createMessage("system", [], { taskId: "task", timeoutMs, abortSignal: signal }))
		const composed = mockCreate.mock.calls.at(-1)?.[1] as { timeout?: number; signal?: AbortSignal } | undefined
		expect(composed?.signal, "a cancellable request still needs its own signal").toBeInstanceOf(AbortSignal)
		expect(composed?.signal).not.toBe(signal)
		expect(composed?.timeout, `${String(timeoutMs)} must not reach the SDK`).toBeUndefined()
		mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))
		await collectStream(provider.createMessage("system", [], { taskId: "task", timeoutMs }))
		expect(mockCreate.mock.calls.at(-1)?.[1]).toBeUndefined()
	})

	it("passes the caller-owned deadline and cancellation signal through to the SDK", async () => {
		const provider = new TestOpenAiCompatibleProvider("test-key")
		const controller = new AbortController()
		// The route is composed in createMessage, so the deadline and the cancellation are read
		// back from where they are wired: the SDK gets the per-request timeout and a request-local
		// signal, never the caller's own controller.
		mockCreate.mockImplementationOnce(() => asyncStreamFrom([]))
		await collectStream(
			provider.createMessage("system", [], {
				taskId: "task",
				timeoutMs: 86_400_000,
				abortSignal: controller.signal,
			}),
		)
		const requestConfig = mockCreate.mock.calls.at(-1)?.[1] as { timeout?: number; signal?: AbortSignal }
		expect(requestConfig?.timeout).toBe(86_400_000)
		expect(requestConfig?.signal).toBeInstanceOf(AbortSignal)
		expect(requestConfig?.signal, "the SDK is not handed the caller's own signal").not.toBe(controller.signal)
		expect(requestConfig?.signal?.aborted).toBe(false)
	})

	beforeEach(() => {
		clearAllMocks()
	})

	it("should call getApiRequestTimeout when creating the provider", () => {
		;(getApiRequestTimeout as any).mockReturnValue(600000)

		new TestOpenAiCompatibleProvider("test-api-key")

		expect(getApiRequestTimeout).toHaveBeenCalled()
	})

	it("should pass the default timeout to the OpenAI client constructor", () => {
		;(getApiRequestTimeout as any).mockReturnValue(600000) // 600 seconds in ms

		new TestOpenAiCompatibleProvider("test-api-key")

		expect(mockOpenAIConstructor).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: "https://test.example.com/v1",
				apiKey: "test-api-key",
				timeout: 600000,
			}),
		)
	})

	it("should use custom timeout value from getApiRequestTimeout", () => {
		vi.mocked(getApiRequestTimeout).mockReturnValue(1_800_000) // 30 minutes in ms

		new TestOpenAiCompatibleProvider("test-api-key")

		expect(mockOpenAIConstructor).toHaveBeenCalledWith(
			expect.objectContaining({
				timeout: 1800000,
			}),
		)
	})

	it("should handle zero timeout (no timeout)", () => {
		;(getApiRequestTimeout as any).mockReturnValue(0)

		new TestOpenAiCompatibleProvider("test-api-key")

		expect(mockOpenAIConstructor).toHaveBeenCalledWith(
			expect.objectContaining({
				timeout: 0,
			}),
		)
	})

	it("should pass DEFAULT_HEADERS to the OpenAI client constructor", () => {
		;(getApiRequestTimeout as any).mockReturnValue(600000)

		new TestOpenAiCompatibleProvider("test-api-key")

		expect(mockOpenAIConstructor).toHaveBeenCalledWith(
			expect.objectContaining({
				defaultHeaders: expect.any(Object),
			}),
		)
	})

	it("keeps a timeout classified as a timeout while the caller signal is still live", async () => {
		vitest.mocked(getApiRequestTimeout).mockReturnValue(600000)
		const provider = new TestOpenAiCompatibleProvider("test-api-key")
		const controller = new AbortController()

		// The SDK reports the abort only after the merged timeout signal has fired, so
		// the classification depends on the timeout reason rather than the caller signal.
		const openai = await import("openai")
		let requestSignal: AbortSignal | undefined
		mockCreate.mockImplementation(async (_params: unknown, config: { signal?: AbortSignal }) => {
			requestSignal = config.signal
			// Poll the condition the classification depends on - the merged timeout signal firing -
			// instead of sleeping a fixed interval that merely happens to outlast the 5 ms timeout.
			await vitest.waitFor(() => {
				if (!requestSignal?.aborted) {
					throw new Error("the merged timeout signal has not fired yet")
				}
			})
			throw new openai.APIUserAbortError()
		})

		const error = await provider
			.completePrompt("hi", { abortSignal: controller.signal, timeoutMs: 5 })
			.catch((caught: unknown) => caught)

		expect((error as Error).name).toBe("TimeoutError")
		expect((error as Error).message).toBe("The TestProvider completion request timed out")
		expect((error as Error).cause).toBeInstanceOf(openai.APIUserAbortError)
		// The caller never cancelled: the timeout fired on the merged signal.
		expect(controller.signal.aborted).toBe(false)
		expect(requestSignal?.aborted).toBe(true)
		expect(requestSignal?.reason?.name).toBe("TimeoutError")
	})
})
