import { buildApiHandler } from "../../index"
import { KimiCodeHandler } from "../kimi-code"

import { clearAllMocks } from "../../../test-utils/reset"
import { captureError } from "../../../test-utils/errors"
import { makeCreateMessageMetadata } from "../../../test-utils/api"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import OpenAI from "openai"
import { Stream } from "openai/streaming"

const { mockGetAccessToken, mockForceRefreshAccessToken, mockGetModels, mockGetKimiCodeModels } = vi.hoisted(() => ({
	mockGetAccessToken: vi.fn(),
	mockForceRefreshAccessToken: vi.fn(),
	mockGetModels: vi.fn(),
	mockGetKimiCodeModels: vi.fn(),
}))

vi.mock("../../../integrations/kimi-code/oauth", () => ({
	kimiCodeOAuthManager: {
		getAccessToken: mockGetAccessToken,
		forceRefreshAccessToken: mockForceRefreshAccessToken,
	},
}))

vi.mock("../fetchers/modelCache", () => ({
	getModels: mockGetModels,
	refreshModels: mockGetModels,
}))

vi.mock("../fetchers/kimi-code", () => ({
	getKimiCodeModels: mockGetKimiCodeModels,
}))

/**
 * Spies on the inherited OpenAI client's chat.completions.create. `client` is
 * protected on the OpenAiHandler base (not on the public interface), so it is
 * reached through a documented `as unknown as` projection onto the real SDK
 * client type (AGENTS.md last resort; no `as any`). The spy keeps the SDK
 * method's own signature, so the mock values below use full SDK response
 * shapes (ChatCompletion / Stream of ChatCompletionChunk).
 */
function completionsCreate(handler: KimiCodeHandler) {
	const client = (handler as unknown as { client: OpenAI }).client
	return vi.spyOn(client.chat.completions, "create")
}

describe("KimiCodeHandler", () => {
	beforeEach(() => {
		clearAllMocks()
		mockGetAccessToken.mockResolvedValue("oauth-token")
		mockForceRefreshAccessToken.mockResolvedValue("refreshed-token")
		mockGetModels.mockRejectedValue(new Error("offline"))
		mockGetKimiCodeModels.mockResolvedValue({})
	})

	it("is dispatched separately from Moonshot and preserves an unknown selected model", () => {
		const handler = buildApiHandler({
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "api-key",
			kimiCodeApiKey: "kimi-key",
			apiModelId: "future-kimi-model",
		})
		expect(handler).toBeInstanceOf(KimiCodeHandler)
		expect(handler.getModel().id).toBe("future-kimi-model")
	})

	it("uses kimi-for-coding only when no model is selected", () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "kimi-key" })
		expect(handler.getModel().id).toBe("kimi-for-coding")
	})

	it.each([
		{ includeMaxTokens: undefined, expected: false },
		{ includeMaxTokens: false, expected: false },
		{ includeMaxTokens: true, expected: true },
	])(
		"keeps max output tokens opt-in when includeMaxTokens is $includeMaxTokens",
		({ includeMaxTokens, expected }) => {
			const handler = new KimiCodeHandler({
				kimiCodeAuthMethod: "api-key",
				kimiCodeApiKey: "key",
				includeMaxTokens,
			})
			expect(handler["options"].includeMaxTokens).toBe(expected)
		},
	)

	it("uses API key when auth method is api-key", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "my-api-key" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ choices: [{ message: { content: "response" }, finish_reason: "stop" }] }), {
				status: 200,
			}),
		)
		try {
			for await (const _chunk of gen) {
				// consume
			}
		} catch {
			// expected - mock is incomplete
		}
		expect(mockGetAccessToken).not.toHaveBeenCalled()
	})

	it("uses OAuth token when auth method is oauth or not specified", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		try {
			for await (const _chunk of gen) {
				// consume
			}
		} catch {
			// expected - mock will fail
		}
		expect(mockGetAccessToken).toHaveBeenCalled()
	})

	it("throws error when OAuth is required but no token available", async () => {
		mockGetAccessToken.mockResolvedValueOnce(null)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		await expect(async () => {
			for await (const _chunk of gen) {
				// consume
			}
		}).rejects.toThrow("Not authenticated with Kimi Code")
	})

	it("surfaces a token refresh deadline unchanged instead of the sign-in error", async () => {
		// The manager re-raises its deadline as a typed timeout and the provider has no mapping for
		// it: a POST that never got an answer must stay distinguishable from a signed-out session,
		// which is exactly what the "Not authenticated" null path above cannot express.
		const deadline = Object.assign(new Error("Kimi Code OAuth request timed out"), { name: "TimeoutError" })
		mockGetAccessToken.mockRejectedValueOnce(deadline)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const createCompletion = completionsCreate(handler)
		const error = await captureError(handler.completePrompt("test"))
		expect(error, "the provider does not replace the deadline with its own error").toBe(deadline)
		expect(error.name).toBe("TimeoutError")
		expect(error.message).toBe("Kimi Code OAuth request timed out")
		expect(error.message, "a timeout is not reported as a missing sign-in").not.toContain("Not authenticated")
		expect(
			createCompletion,
			"a deadline during token resolution issues no completion request",
		).not.toHaveBeenCalled()
		expect(mockForceRefreshAccessToken, "a deadline does not start a second OAuth refresh").not.toHaveBeenCalled()
	})

	it("throws error when API key auth is missing the key", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		await expect(async () => {
			for await (const _chunk of gen) {
				// consume
			}
		}).rejects.toThrow("Kimi Code API key is required")
	})

	it("retries with forced refresh on 401 when using OAuth", async () => {
		// The SDK client binds globalThis.fetch when it is constructed, so the completion stub
		// has to be installed before the handler exists; written the other way round this test
		// passes only because an earlier test left a fetch spy in place.
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		fetchSpy.mockResolvedValueOnce(new Response(null, { status: 401 }))
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), {
				status: 200,
			}),
		)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		try {
			for await (const _chunk of gen) {
				// consume
			}
		} catch {
			// expected - mock is incomplete
		}
		expect(mockForceRefreshAccessToken).toHaveBeenCalledOnce()
	})

	it("does not refresh or retry when the caller cancels before the 401 retry branch", async () => {
		const controller = new AbortController()
		// The completion request answers 401 in the same tick the caller cancels: the retry
		// branch must observe the cancellation and stop instead of forcing an OAuth refresh
		// and a second completion request.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
			controller.abort()
			return new Response(null, { status: 401 })
		})
		// Stub first, handler second, for the same reason: the SDK client binds
		// globalThis.fetch at construction.
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })

		const error = await captureError(
			(async () => {
				for await (const _chunk of handler.createMessage(
					"system",
					[{ role: "user", content: "test" }],
					makeCreateMessageMetadata({ abortSignal: controller.signal }),
				)) {
					// consume
				}
			})(),
		)

		expect(error).toMatchObject({ name: "AbortError" })
		expect(mockForceRefreshAccessToken).not.toHaveBeenCalled()
		expect(fetchSpy).toHaveBeenCalledTimes(1)
	})

	it("force-refreshes and retries exactly once after a non-streaming OAuth 401", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const unauthorized = Object.assign(new Error("Unauthorized"), { status: 401 })
		const createCompletion = completionsCreate(handler)
			.mockRejectedValueOnce(unauthorized)
			.mockResolvedValueOnce({
				id: "cmpl-1",
				object: "chat.completion",
				created: 0,
				model: "kimi-for-coding",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: "retried", refusal: null },
						logprobs: null,
						finish_reason: "stop",
					},
				],
			})

		await expect(handler.completePrompt("test")).resolves.toBe("retried")
		expect(mockForceRefreshAccessToken).toHaveBeenCalledOnce()
		expect(createCompletion).toHaveBeenCalledTimes(2)
	})

	it("does not retry on 401 when using API key auth", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 401 }))
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		await expect(async () => {
			for await (const _chunk of gen) {
				// consume
			}
		}).rejects.toThrow()
		expect(mockForceRefreshAccessToken).not.toHaveBeenCalled()
	})

	it("does not force-refresh on non-401 OAuth failures", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 500 }))
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		await expect(async () => {
			for await (const _chunk of gen) {
				// consume
			}
		}).rejects.toThrow()
		expect(mockForceRefreshAccessToken).not.toHaveBeenCalled()
	})

	it("fetches models during prepareRequest", async () => {
		mockGetModels.mockResolvedValueOnce({ "test-model": { maxTokens: 1000 } })
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		try {
			for await (const _chunk of gen) {
				// consume
			}
		} catch {
			// expected
		}
		expect(mockGetModels).toHaveBeenCalled()
	})

	it("continues when model discovery fails", async () => {
		mockGetModels.mockRejectedValueOnce(new Error("discovery failed"))
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		try {
			for await (const _chunk of gen) {
				// consume
			}
		} catch {
			// expected - different error
		}
		expect(mockGetModels).toHaveBeenCalled()
	})

	it.each([
		["failure", () => Promise.reject(new Error("offline"))],
		["empty response", () => Promise.resolve({})],
	])("does not repeatedly block requests after model discovery %s", async (_case, discovery) => {
		mockGetModels.mockImplementationOnce(discovery)
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }),
		)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })

		await handler.completePrompt("first")
		await handler.completePrompt("second")

		expect(mockGetModels).toHaveBeenCalledOnce()
	})

	it("uses discovered model info when available", async () => {
		mockGetModels.mockResolvedValueOnce({ "kimi-for-coding": { maxTokens: 8000, contextWindow: 128000 } })
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }])
		try {
			for await (const _chunk of gen) {
				// consume
			}
		} catch {
			// expected
		}
		const model = handler.getModel()
		expect(model.info.maxTokens).toBe(8000)
	})

	it("defaults to max reasoning effort and advertises low/high/max support", () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		const model = handler.getModel()
		expect(model.info.supportsReasoningEffort).toEqual(["low", "high", "max"])
		expect(model.info.requiredReasoningEffort).toBe(true)
		expect(model.reasoning).toEqual({ reasoning_effort: "max" })
	})

	it("sends the user-selected reasoning effort", () => {
		const handler = new KimiCodeHandler({
			kimiCodeAuthMethod: "api-key",
			kimiCodeApiKey: "key",
			reasoningEffort: "low",
		})
		expect(handler.getModel().reasoning).toEqual({ reasoning_effort: "low" })
	})

	it("falls back to the model default when a persisted effort from another provider is unsupported", () => {
		const handler = new KimiCodeHandler({
			kimiCodeAuthMethod: "api-key",
			kimiCodeApiKey: "key",
			reasoningEffort: "medium",
		})
		expect(handler.getModel().reasoning).toEqual({ reasoning_effort: "max" })
	})

	it("forwards the metadata abort signal to the inherited OpenAI SDK request", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		const controller = new AbortController()
		const streamChunks = new Stream<OpenAI.Chat.Completions.ChatCompletionChunk>(
			() =>
				(async function* (): AsyncGenerator<OpenAI.Chat.Completions.ChatCompletionChunk> {
					yield {
						id: "cmpl-1",
						object: "chat.completion.chunk",
						created: 0,
						model: "kimi-for-coding",
						choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
					}
				})()[Symbol.asyncIterator](),
			new AbortController(),
		)
		const createCompletion = completionsCreate(handler).mockResolvedValueOnce(streamChunks)

		const gen = handler.createMessage("system", [{ role: "user", content: "test" }], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})
		const first = await gen.next()

		expect(first.value).toEqual({ type: "text", text: "hi" })
		expect(createCompletion).toHaveBeenCalledWith(expect.anything(), { signal: expect.any(AbortSignal) })
		// toHaveBeenCalledWith compares an AbortSignal structurally, so any fresh signal would
		// satisfy the shape above, which is why the signal is also read by identity. The inherited
		// route bridges onto a controller of its own, so the identity that matters here is the
		// opposite one: the SDK must not be handed this controller, and the caller's stop still has
		// to reach the signal it got in its place - the stream above is still open at this point.
		const requestSignal = createCompletion.mock.calls[0]?.[1]?.signal as AbortSignal
		expect(requestSignal, "the inherited route does not hand the SDK the caller's own signal").not.toBe(
			controller.signal,
		)
		expect(requestSignal.aborted, "the caller had not stopped yet").toBe(false)
		controller.abort()
		expect(requestSignal.aborted, "the caller's stop reaches the request-local signal").toBe(true)
	})

	it("rejects before any request when the createMessage abort signal is already aborted", async () => {
		// OAuth auth so the token assertions below are not vacuous: without the
		// cancellation guard, resolveAccessToken would invoke the OAuth mocks.
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const controller = new AbortController()
		controller.abort()
		const createCompletion = completionsCreate(handler)

		const gen = handler.createMessage("system", [{ role: "user", content: "test" }], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})

		await expect(async () => {
			for await (const _ of gen) {
				// consume
			}
		}).rejects.toMatchObject({ name: "AbortError", message: "This operation was aborted" })
		expect(createCompletion).not.toHaveBeenCalled()
		// Cancellation must also skip model discovery and OAuth token work.
		expect(mockGetModels).not.toHaveBeenCalled()
		expect(mockGetAccessToken).not.toHaveBeenCalled()
		expect(mockForceRefreshAccessToken).not.toHaveBeenCalled()
	})

	it("stops before the completion request when the signal aborts during model preparation", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const controller = new AbortController()
		// Cancellation lands WHILE model discovery is in flight. Discovery itself fails
		// (it is best-effort and prepareRequest swallows it), so the contract under test is
		// the observable one: no completion request may be issued once the caller has
		// cancelled. The override's re-check after preparation is what stops it here; the
		// inherited handler also guards, which is why removing only the override's check does
		// not open a hole - the check keeps the cancellation from entering the base flow.
		mockGetModels.mockImplementation(async () => {
			controller.abort()
			throw new Error("discovery cancelled")
		})
		const createCompletion = completionsCreate(handler)

		const gen = handler.createMessage("system", [{ role: "user", content: "test" }], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})

		await expect(async () => {
			for await (const _ of gen) {
				// consume
			}
		}).rejects.toMatchObject({ name: "AbortError", message: "This operation was aborted" })
		// Preparation really ran (so this is not the already-aborted path), and the
		// completion request was never issued after the cancellation landed.
		expect(mockGetModels).toHaveBeenCalled()
		expect(createCompletion).not.toHaveBeenCalled()
	})

	it("forwards the discovery cancellation signal to the Kimi catalog fetcher", async () => {
		// Issue #404: a cancellation during handler-driven discovery must reach
		// the discovery HTTP request itself, not just stop the caller waiting.
		mockGetKimiCodeModels.mockResolvedValueOnce({ "test-model": { maxTokens: 1000 } })
		const controller = new AbortController()
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })

		await handler.fetchModels({ provider: providerIdentifiers.kimiCode, apiKey: "key", signal: controller.signal })

		expect(mockGetKimiCodeModels).toHaveBeenCalledWith("key", { signal: expect.any(AbortSignal) })
		// Identity, not structural equality: only this controller's signal can cancel
		// the catalog fetch, and a fresh signal would pass the shape check above.
		const discoveryCall = mockGetKimiCodeModels.mock.calls[0] as [string, { signal?: AbortSignal }] | undefined
		expect(discoveryCall?.[1]?.signal).toBe(controller.signal)
	})

	it("prefers the explicit model-cache signal over options.signal", async () => {
		mockGetKimiCodeModels.mockResolvedValueOnce({})
		const cacheSignal = new AbortController().signal
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })

		await handler.fetchModels(
			{ provider: providerIdentifiers.kimiCode, apiKey: "key", signal: new AbortController().signal },
			cacheSignal,
		)

		expect(mockGetKimiCodeModels).toHaveBeenCalledWith("key", { signal: expect.any(AbortSignal) })
		// The signal that wins must be the cache signal itself, not a fresh equivalent.
		const cacheCall = mockGetKimiCodeModels.mock.calls[0] as [string, { signal?: AbortSignal }] | undefined
		expect(cacheCall?.[1]?.signal).toBe(cacheSignal)
	})

	it("retries model discovery on a later request when the caller aborts during discovery", async () => {
		// The SDK client binds globalThis.fetch at construction, so the completion
		// stub must be installed before the handler is created.
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 }),
		)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		const controller = new AbortController()
		// The caller cancels while discovery is in flight. The swallowed
		// cancellation must not consume the single discovery attempt.
		mockGetModels.mockImplementationOnce(async () => {
			controller.abort()
			throw new DOMException("This operation was aborted", "AbortError")
		})
		const gen = handler.createMessage("system", [{ role: "user", content: "test" }], {
			taskId: "test-task",
			abortSignal: controller.signal,
		})
		await expect(async () => {
			for await (const _ of gen) {
				// consume
			}
		}).rejects.toMatchObject({ name: "AbortError" })
		expect(mockGetModels).toHaveBeenCalledTimes(1)
		// The handler must hand the caller's signal to the discovery path so the
		// in-flight discovery request is cancellable (Issue #404), not merely
		// observed after the fact.
		expect(mockGetModels).toHaveBeenCalledWith(
			expect.objectContaining({ signal: controller.signal }),
			expect.anything(),
		)

		// A later request on the same handler must retry discovery rather than
		// keep the fallback metadata.
		mockGetModels.mockImplementationOnce(async () => ({ "kimi-for-coding": { maxTokens: 7777 } }))
		await handler.completePrompt("second")
		expect(mockGetModels).toHaveBeenCalledTimes(2)
		// Adoption is observable through the public accessor: the record discovery returned
		// must be what the handler serves afterwards, not the pre-discovery fallback.
		expect(handler.getModel().id).toBe("kimi-for-coding")
		expect(handler.getModel().info.maxTokens).toBe(7777)
	})

	it("forwards completePrompt abort options and timeoutMs through the override on both 401 retry attempts", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const unauthorized = Object.assign(new Error("Unauthorized"), { status: 401 })
		const pendingAttempt = {
			id: "cmpl-1",
			object: "chat.completion",
			created: 0,
			model: "kimi-for-coding",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "retried", refusal: null },
					logprobs: null,
					finish_reason: "stop",
				},
			],
		}
		let releaseRetry!: () => void
		const retryGate = new Promise<typeof pendingAttempt>((resolve) => {
			releaseRetry = () => resolve(pendingAttempt)
		})
		const createCompletion = completionsCreate(handler)
			.mockRejectedValueOnce(unauthorized)
			// The double keeps the SDK's promise type; the value never reaches the caller because the
			// request is cancelled while this gate is still closed (AGENTS.md last-resort cast).
			.mockImplementationOnce(
				(() => retryGate) as unknown as Parameters<typeof createCompletion.mockImplementationOnce>[0],
			)
		const controller = new AbortController()

		const request = captureError(
			handler.completePrompt("test", { abortSignal: controller.signal, timeoutMs: 30_000 }),
		)
		// The second attempt stays pending, so the assertions below run while it is in flight.
		await vi.waitFor(() => expect(createCompletion).toHaveBeenCalledTimes(2))
		expect(mockForceRefreshAccessToken).toHaveBeenCalledOnce()
		for (const call of createCompletion.mock.calls) {
			// A positive timeoutMs must reach the per-request config on both
			// attempts: the external signal is merged in (never passed raw) and
			// the SDK-level timeout is set, so a retry that dropped either would
			// be caught here.
			const options = call[1]
			expect(options).toBeDefined()
			expect(options?.timeout).toBe(30_000)
			expect(options?.signal).toBeInstanceOf(AbortSignal)
			expect(options?.signal).not.toBe(controller.signal)
			expect(options?.signal?.aborted).toBe(false)
		}
		const retryOptions = createCompletion.mock.calls[1][1]
		controller.abort()
		expect(retryOptions?.signal?.aborted, "the pending retry follows the caller's stop").toBe(true)
		// The rejection settles before the SDK's promise is released: the race ends the wait, not the mock.
		expect((await request).name).toBe("AbortError")
		releaseRetry()
	})

	it("aborts the first completion attempt's signal when the caller stops while it is in flight", async () => {
		// The row above can only speak about the retry's signal: its first attempt has already
		// rejected with the 401 by the time the caller stops, and its per-attempt loop asserts that
		// each signal is merged and not yet aborted. Kept pending here, the first attempt's own
		// signal is the one read after controller.abort(), so a first attempt wired to the deadline
		// alone - without the caller's signal merged in - cannot pass this row.
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const firstAttempt = {
			id: "cmpl-1",
			object: "chat.completion",
			created: 0,
			model: "kimi-for-coding",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "first", refusal: null },
					logprobs: null,
					finish_reason: "stop",
				},
			],
		}
		let releaseFirst!: () => void
		const firstGate = new Promise<typeof firstAttempt>((resolve) => {
			releaseFirst = () => resolve(firstAttempt)
		})
		// The double keeps the SDK's promise type; the value never reaches the caller because the
		// request is cancelled while this gate is still closed (AGENTS.md last-resort cast).
		const createCompletion = completionsCreate(handler).mockImplementationOnce(
			(() => firstGate) as unknown as Parameters<typeof createCompletion.mockImplementationOnce>[0],
		)
		const controller = new AbortController()
		const request = captureError(
			handler.completePrompt("test", { abortSignal: controller.signal, timeoutMs: 30_000 }),
		)
		await vi.waitFor(() => expect(createCompletion).toHaveBeenCalledTimes(1))
		const options = createCompletion.mock.calls[0][1]
		expect(options).toBeDefined()
		expect(options?.timeout).toBe(30_000)
		expect(options?.signal).toBeInstanceOf(AbortSignal)
		expect(options?.signal).not.toBe(controller.signal)
		expect(options?.signal?.aborted, "the first attempt is still in flight").toBe(false)
		const attemptSignal = options?.signal
		controller.abort()
		expect(attemptSignal?.aborted, "the in-flight first attempt follows the caller's stop").toBe(true)
		// Release only after the abort is observed, so the pending request is the thing that settles.
		releaseFirst()
		expect((await request).name).toBe("AbortError")
		expect(mockForceRefreshAccessToken, "a caller stop must not trigger an OAuth refresh").not.toHaveBeenCalled()
	})

	it("rejects before any request when the completePrompt signal is already aborted", async () => {
		// OAuth auth so the token assertions below are not vacuous: without the
		// cancellation guard, resolveAccessToken would invoke the OAuth mocks.
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const controller = new AbortController()
		controller.abort()
		const createCompletion = completionsCreate(handler)

		await expect(handler.completePrompt("test", { abortSignal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
			message: "This operation was aborted",
		})
		expect(createCompletion).not.toHaveBeenCalled()
		// Cancellation must also skip model discovery and OAuth token work.
		expect(mockGetModels).not.toHaveBeenCalled()
		expect(mockGetAccessToken).not.toHaveBeenCalled()
		expect(mockForceRefreshAccessToken).not.toHaveBeenCalled()
	})

	it("surfaces a normalized AbortError when the SDK aborts a streaming request", async () => {
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "api-key", kimiCodeApiKey: "key" })
		// The real SDK class: this spec does not mock the openai module.
		const { APIUserAbortError } = await import("openai")
		completionsCreate(handler).mockRejectedValueOnce(new APIUserAbortError())

		const gen = handler.createMessage("system", [{ role: "user", content: "test" }], { taskId: "test-task" })
		const result = await captureError(
			(async () => {
				for await (const _ of gen) {
					// consume
				}
			})(),
		)

		expect(result.name).toBe("AbortError")
		expect(result.message).toBe("The OpenAI request was aborted")
	})
})
