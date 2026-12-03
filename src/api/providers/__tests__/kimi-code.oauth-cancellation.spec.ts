import { clearAllMocks } from "../../../test-utils/reset"
import { captureError } from "../../../test-utils/errors"
import { makeCreateMessageMetadata } from "../../../test-utils/api"

const { mockGetModels, mockGetKimiCodeModels } = vi.hoisted(() => ({
	mockGetModels: vi.fn(),
	mockGetKimiCodeModels: vi.fn(),
}))

vi.mock("../fetchers/modelCache", () => ({
	getModels: mockGetModels,
	refreshModels: mockGetModels,
}))

vi.mock("../fetchers/kimi-code", () => ({
	getKimiCodeModels: mockGetKimiCodeModels,
}))

import { KimiCodeHandler } from "../kimi-code"
import { kimiCodeOAuthManager } from "../../../integrations/kimi-code/oauth"

const KIMI_CODE_CREDENTIALS_KEY = "kimi-code-oauth-credentials"

describe("KimiCodeHandler OAuth cancellation", () => {
	beforeEach(() => {
		clearAllMocks()
		mockGetModels.mockRejectedValue(new Error("offline"))
		mockGetKimiCodeModels.mockResolvedValue({})
		// The OAuth manager is a singleton: a pair cached by one attempt would let the next one skip the
		// token POST, so every attempt starts from an empty cache.
		kimiCodeOAuthManager["credentials"] = null
	})

	it("rejects with the AbortError contract when the caller cancels before the refresh enrolls", async () => {
		// The caller stops before the credential read resumes, so no token POST starts at all: the
		// provider surfaces the contract AbortError, not the caller's custom reason.
		const values = new Map<string, string>()
		values.set(
			KIMI_CODE_CREDENTIALS_KEY,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const secrets = {
			get: vi.fn(async (key: string) => values.get(key)),
			store: vi.fn(async (key: string, value: string) => void values.set(key, value)),
			delete: vi.fn(async (key: string) => void values.delete(key)),
		}
		kimiCodeOAuthManager.initialize({ secrets } as never)

		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(((_url, init) => {
			const signal = (init as RequestInit)?.signal as AbortSignal
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true })
			})
		}) as typeof fetch)

		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const controller = new AbortController()
		const stream = handler.createMessage(
			"system",
			[{ role: "user", content: "test" }],
			makeCreateMessageMetadata({ abortSignal: controller.signal }),
		)
		const next = stream.next()
		controller.abort(new Error("cancelled by the caller"))

		await expect(next).rejects.toMatchObject({ name: "AbortError" })
		expect(fetchSpy, "an unenrolled caller starts no token POST").not.toHaveBeenCalled()
	})

	it("cancels one enrolled waiter without aborting the shared refresh the other waiter needs", async () => {
		// Two provider requests enroll in the same shared refresh. The first caller cancels
		// with an ordinary Error reason; the POST must stay alive for the second waiter,
		// which must then authenticate and stream.
		const values = new Map<string, string>()
		values.set(
			KIMI_CODE_CREDENTIALS_KEY,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const secrets = {
			get: vi.fn(async (key: string) => values.get(key)),
			store: vi.fn(async (key: string, value: string) => void values.set(key, value)),
			delete: vi.fn(async (key: string) => void values.delete(key)),
		}
		kimiCodeOAuthManager.initialize({ secrets } as never)
		let resolveTokenPost!: (response: Response) => void
		let refreshSignal: AbortSignal | undefined
		let tokenPosts = 0
		vi.spyOn(globalThis, "fetch").mockImplementation(((url, init) => {
			if (String(url).includes("/oauth/token")) {
				tokenPosts++
				refreshSignal = (init as RequestInit)?.signal as AbortSignal
				return new Promise<Response>((resolve) => {
					resolveTokenPost = resolve
				})
			}
			return Promise.resolve(
				new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n', {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			)
		}) as typeof fetch)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })
		const first = new AbortController()
		const second = new AbortController()
		const firstStream = handler.createMessage(
			"system",
			[{ role: "user", content: "test" }],
			makeCreateMessageMetadata({ abortSignal: first.signal }),
		)
		const firstNext = firstStream.next()
		const secondStream = handler.createMessage(
			"system",
			[{ role: "user", content: "test" }],
			makeCreateMessageMetadata({ abortSignal: second.signal }),
		)
		const secondNext = secondStream.next()
		await vi.waitFor(() => expect(tokenPosts).toBe(1))
		// The reason object is kept, not only its text: the two assertions below ask that the first
		// stream rejects with this exact object as its cause, so a refresh path that dropped
		// signal.reason on the way out fails here instead of still reading as an AbortError.
		const firstCancellation = new Error("cancelled by the first caller")
		first.abort(firstCancellation)
		const firstFailure = await captureError(firstNext)
		expect(firstFailure.name).toBe("AbortError")
		expect(firstFailure.cause).toBe(firstCancellation)
		expect(refreshSignal?.aborted).toBe(false)
		resolveTokenPost(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)
		await expect(secondNext).resolves.toMatchObject({ value: { type: "text", text: "ok" } })
		expect(tokenPosts).toBe(1)
		// Close the second caller's stream so the shared refresh state is released.
		await secondStream.return(undefined)
	})

	it("carries the caller's reason as the cause when a request-building guard fast-fails", async () => {
		// A caller that stopped before the request was built is recorded only by the fast-fail
		// guard, so the cause must carry the reason while name and message stay byte-identical
		// for the Task.ts abort contract.
		const controller = new AbortController()
		const reason = new Error("cancelled before the request was built")
		controller.abort(reason)
		const handler = new KimiCodeHandler({ kimiCodeAuthMethod: "oauth" })

		const error = await captureError(handler.completePrompt("test", { abortSignal: controller.signal }))

		expect(error.name).toBe("AbortError")
		expect(error.message).toBe("This operation was aborted")
		expect(error.cause).toBe(reason)
	})
})
