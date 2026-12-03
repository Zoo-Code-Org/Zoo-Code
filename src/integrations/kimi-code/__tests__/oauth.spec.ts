import type { ExtensionContext } from "vscode"

import { captureError } from "../../../test-utils/errors"

import {
	KIMI_CODE_OAUTH_CONFIG,
	KimiCodeOAuthManager,
	refreshKimiCodeAccessToken,
	type KimiCodeCredentials,
} from "../oauth"

const createContext = () => {
	const values = new Map<string, string>()
	return {
		values,
		// ExtensionContext double provides secrets.get/store/delete only.
		context: {
			secrets: {
				get: vi.fn(async (key: string) => values.get(key)),
				store: vi.fn(async (key: string, value: string) => void values.set(key, value)),
				delete: vi.fn(async (key: string) => void values.delete(key)),
			},
		} as unknown as ExtensionContext,
	}
}

// One successful rotation response, shared by the rows that only need the pair to arrive.
const rotatedTokenResponse = () =>
	new Response(JSON.stringify({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600 }), {
		status: 200,
	})

describe("KimiCodeOAuthManager", () => {
	beforeEach(() => vi.restoreAllMocks())
	afterEach(() => vi.useRealTimers())

	it("uses the official public client ID and form-encoded device request", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					device_code: "device",
					user_code: "ABCD-EFGH",
					verification_uri: "https://auth.kimi.com/device",
					expires_in: 600,
					interval: 60,
				}),
				{ status: 200 },
			),
		)

		const authorization = await manager.startAuthorization()
		expect(authorization.userCode).toBe("ABCD-EFGH")
		expect(fetch).toHaveBeenCalledWith(
			KIMI_CODE_OAUTH_CONFIG.deviceAuthorizationEndpoint,
			expect.objectContaining({ body: `client_id=${KIMI_CODE_OAUTH_CONFIG.clientId}` }),
		)
		const cancelledPolling = manager.waitForAuthorization().catch((error) => error)
		manager.cancelAuthorization()
		await expect(cancelledPolling).resolves.toMatchObject({ message: "Kimi Code authorization was cancelled" })
	})

	it("deduplicates concurrent access-token refreshes and stores refreshed credentials", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)

		const [first, second] = await Promise.all([manager.getAccessToken(), manager.getAccessToken()])
		expect(first).toBe("new")
		expect(second).toBe("new")
		expect(fetchSpy).toHaveBeenCalledTimes(1)
		expect(context.secrets.store).toHaveBeenCalledTimes(1)
	})

	it("returns null when not authenticated", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		expect(await manager.isAuthenticated()).toBe(false)
		expect(await manager.getAccessToken()).toBeNull()
	})

	it("returns cached access token when not expired", async () => {
		const { context, values } = createContext()
		const futureExpiry = Date.now() + 3600_000
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({
				type: "kimi-code",
				accessToken: "valid",
				refreshToken: "refresh",
				expiresAt: futureExpiry,
			}),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		expect(await manager.getAccessToken()).toBe("valid")
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it("clears credentials and cancels authorization", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "token", refreshToken: "refresh", expiresAt: 99999 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		await manager.clearCredentials()
		expect(values.has("kimi-code-oauth-credentials")).toBe(false)
		expect(await manager.isAuthenticated()).toBe(false)
	})

	it("does not restore credentials when sign-out races an in-flight refresh", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let resolveRefresh!: (response: Response) => void
		vi.spyOn(globalThis, "fetch").mockReturnValueOnce(
			new Promise<Response>((resolve) => {
				resolveRefresh = resolve
			}),
		)

		const tokenPromise = manager.getAccessToken()
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
		const clearPromise = manager.clearCredentials()
		resolveRefresh(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)

		await expect(tokenPromise).resolves.toBeNull()
		await clearPromise
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(values.has("kimi-code-oauth-credentials")).toBe(false)
	})

	it("bounds token refresh requests with a deadline", async () => {
		vi.useFakeTimers()
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
			})
		})
		const tokenPromise = manager.getAccessToken()

		// The assertion is attached before the clock moves: the deadline rejects this promise during
		// the timer step, so the awaiting assertion is what holds the rejection.
		const rejection = expect(tokenPromise).rejects.toMatchObject({
			name: "TimeoutError",
			message: "Kimi Code OAuth request timed out",
		})

		await vi.advanceTimersByTimeAsync(30_000)
		await rejection
		expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true)
		expect(values.has("kimi-code-oauth-credentials")).toBe(true)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("surfaces the token refresh deadline as its own typed timeout, not as a cancellation", async () => {
		// Answering null for every refresh failure used to reach the caller as the generic "sign in
		// from provider settings" error, which is what made a stalled POST indistinguishable from
		// being signed out. The deadline is the failure the manager now re-raises, so the type, the
		// message and the distance from the cancellation contract are pinned at the manager boundary.
		vi.useFakeTimers()
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
			})
		})
		// Captured before the clock moves, so the rejection is observed by this row and not by the
		// unhandled-rejection handler during the timer step.
		const pending = captureError(manager.getAccessToken())
		await vi.advanceTimersByTimeAsync(30_000)
		const error = await pending
		expect(error.name, "the deadline keeps the repository timeout name").toBe("TimeoutError")
		expect(error.message).toBe("Kimi Code OAuth request timed out")
		expect(error.name, "the deadline is not laundered into the cancellation contract").not.toBe("AbortError")
		expect(error.cause, "a timeout carries no cancellation cause").toBeUndefined()
		// The rejection is the deadline's own object: the guard re-raises it instead of wrapping it.
		expect(
			vi.mocked(fetch).mock.calls[0][1]?.signal?.reason,
			"no wrapper stands between the deadline and the caller",
		).toBe(error)
		expect(values.has("kimi-code-oauth-credentials"), "the stored pair survives a stalled POST").toBe(true)
		expect(vi.getTimerCount()).toBe(0)
		vi.useRealTimers()
	})

	it("bounds the answered body read with the request deadline", async () => {
		// The deadline must still be armed after the headers arrive: a stalled success body is bounded
		// by it, and the timer is cleared once the read settles.
		vi.useFakeTimers()
		let postSignal: AbortSignal | undefined
		vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
			postSignal = init?.signal as AbortSignal | undefined
			// The body rejects with the signal's own reason, the way Node errors the response stream:
			// postForm aborts with Error("Kimi Code OAuth request timed out"), not a DOMException.
			const body = new Promise<unknown>((_resolve, reject) => {
				postSignal?.addEventListener("abort", () => reject(postSignal?.reason), { once: true })
			})
			return Promise.resolve(Object.assign(new Response("", { status: 200 }), { json: () => body }))
		})
		const credentials: KimiCodeCredentials = {
			type: "kimi-code",
			accessToken: "old",
			refreshToken: "refresh",
			expiresAt: 0,
		}

		// The rejection is captured before the clock moves, so the stalled body's abort never lands as
		// an unhandled rejection inside the fake-timer step.
		const pending = captureError(refreshKimiCodeAccessToken(credentials))
		await vi.advanceTimersByTimeAsync(0)
		expect(postSignal?.aborted, "the headers arrived and the body is still pending").toBe(false)

		await vi.advanceTimersByTimeAsync(30_000)
		// The caller receives the deadline's own failure, not a native AbortError wrapper.
		expect((await pending).message).toBe("Kimi Code OAuth request timed out")
		expect(postSignal?.aborted, "the deadline reached the pending body").toBe(true)
		expect(vi.getTimerCount()).toBe(0)
		vi.useRealTimers()
	})

	it("keeps the newer polling lifecycle when a prior poll finishes cancellation", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "first",
						user_code: "FIRST",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						interval: 60,
					}),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "second",
						user_code: "SECOND",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						interval: 60,
					}),
					{ status: 200 },
				),
			)

		await manager.startAuthorization()
		const firstPolling = manager.waitForAuthorization().catch((error) => error)
		await manager.startAuthorization()
		const secondPolling = manager.waitForAuthorization().catch((error) => error)
		await expect(firstPolling).resolves.toMatchObject({ message: "Kimi Code authorization was cancelled" })

		expect(manager.getState()).toMatchObject({ status: "polling", userCode: "SECOND" })
		expect(() => manager.waitForAuthorization()).not.toThrow()
		manager.cancelAuthorization()
		await secondPolling
	})

	it("ignores a superseded device request failure", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let rejectFirst!: (error: Error) => void
		vi.spyOn(globalThis, "fetch")
			.mockReturnValueOnce(
				new Promise<Response>((_resolve, reject) => {
					rejectFirst = reject
				}),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "second",
						user_code: "SECOND",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						interval: 60,
					}),
					{ status: 200 },
				),
			)

		const first = manager.startAuthorization()
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
		await manager.startAuthorization()
		rejectFirst(new Error("stale request failed"))
		await expect(first).rejects.toThrow("stale request failed")

		expect(manager.getState()).toMatchObject({ status: "polling", userCode: "SECOND" })
		expect(() => manager.waitForAuthorization()).not.toThrow()
		const secondPolling = manager.waitForAuthorization().catch((error) => error)
		manager.cancelAuthorization()
		await secondPolling
	})

	it("handles polling completion successfully", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					device_code: "device",
					user_code: "CODE",
					verification_uri: "https://auth.kimi.com/device",
					expires_in: 600,
					interval: 1,
				}),
				{ status: 200 },
			),
		)
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }),
		)
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "refresh", expires_in: 3600 }), {
				status: 200,
			}),
		)

		await manager.startAuthorization()
		const credentials = await manager.waitForAuthorization()
		expect(credentials.accessToken).toBe("new")
		expect(await manager.isAuthenticated()).toBe(true)
	})

	it("handles slow_down error during polling", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					device_code: "device",
					user_code: "CODE",
					verification_uri: "https://auth.kimi.com/device",
					expires_in: 600,
					interval: 1,
				}),
				{ status: 200 },
			),
		)
		fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: "slow_down" }), { status: 400 }))
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "refresh", expires_in: 3600 }), {
				status: 200,
			}),
		)

		await manager.startAuthorization()
		const credentials = await manager.waitForAuthorization()
		expect(credentials.accessToken).toBe("new")
	})

	it("handles authorization expiration", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					device_code: "device",
					user_code: "CODE",
					verification_uri: "https://auth.kimi.com/device",
					expires_in: 1,
					interval: 1,
				}),
				{ status: 200 },
			),
		)
		fetchSpy.mockResolvedValue(new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }))

		vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(2000)

		await manager.startAuthorization()
		await expect(manager.waitForAuthorization()).rejects.toThrow("Kimi Code authorization expired")
	})

	it("handles device authorization errors", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "invalid_request", error_description: "Bad request" }), {
				status: 400,
			}),
		)

		await expect(manager.startAuthorization()).rejects.toThrow("Bad request")
	})

	it("handles token refresh failure with invalid_grant", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "invalid", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
		)

		const token = await manager.getAccessToken()
		expect(token).toBeNull()
		expect(values.has("kimi-code-oauth-credentials")).toBe(false)
	})

	it("handles refresh errors that preserve state", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ error: "server_error" }), { status: 500 }),
		)

		const token = await manager.getAccessToken()
		expect(token).toBeNull()
		expect(values.has("kimi-code-oauth-credentials")).toBe(true)
	})

	it("forces refresh even when token is not expired", async () => {
		const { context, values } = createContext()
		const futureExpiry = Date.now() + 3600_000
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: futureExpiry }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ access_token: "forced", refresh_token: "new_refresh", expires_in: 3600 }), {
				status: 200,
			}),
		)

		const token = await manager.forceRefreshAccessToken()
		expect(token).toBe("forced")
	})

	it("handles malformed OAuth error response", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("not json", { status: 400 }))

		await expect(manager.startAuthorization()).rejects.toThrow("OAuth request failed")
	})

	it("throws error when no refresh token in device token response", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		fetchSpy.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					device_code: "device",
					user_code: "CODE",
					verification_uri: "https://auth.kimi.com/device",
					expires_in: 600,
					interval: 1,
				}),
				{ status: 200 },
			),
		)
		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }), { status: 200 }),
		)

		await manager.startAuthorization()
		await expect(manager.waitForAuthorization()).rejects.toThrow("did not return a refresh token")
	})

	it("returns state correctly", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		expect(manager.getState().status).toBe("idle")
	})

	it("throws when waitForAuthorization called without active authorization", () => {
		const manager = new KimiCodeOAuthManager()
		expect(() => manager.waitForAuthorization()).toThrow("No Kimi Code authorization is in progress")
	})

	it("handles invalid stored credentials", async () => {
		const { context, values } = createContext()
		values.set("kimi-code-oauth-credentials", "invalid json")
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		expect(await manager.getAccessToken()).toBeNull()
		expect(values.has("kimi-code-oauth-credentials")).toBe(false)
	})

	it("preserves refresh token when not rotated", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "keep", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ access_token: "new", expires_in: 3600 }), { status: 200 }),
		)

		await manager.getAccessToken()
		const stored = JSON.parse(values.get("kimi-code-oauth-credentials")!)
		expect(stored.refreshToken).toBe("keep")
	})

	it("threads the caller abort signal into the token refresh request", async () => {
		const controller = new AbortController()
		controller.abort()
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			// The forwarded request signal must already be aborted when the caller cancelled.
			expect((init as RequestInit | undefined)?.signal?.aborted).toBe(true)
			throw new DOMException("This operation was aborted", "AbortError")
		})

		await expect(
			refreshKimiCodeAccessToken(
				{ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 },
				controller.signal,
			),
		).rejects.toMatchObject({ name: "AbortError" })
		expect(fetchSpy).toHaveBeenCalledTimes(1)
	})

	it("reports a cancelled refresh instead of returning the not-authenticated null", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const controller = new AbortController()
		controller.abort()
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new DOMException("This operation was aborted", "AbortError"))

		await expect(manager.getAccessToken(false, controller.signal)).rejects.toMatchObject({ name: "AbortError" })
		// The cancellation must not store anything or log the user out.
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(context.secrets.delete).not.toHaveBeenCalled()

		// forceRefreshAccessToken forwards the same caller signal.
		await expect(manager.forceRefreshAccessToken(controller.signal)).rejects.toMatchObject({ name: "AbortError" })
		// Neither call may start a POST. Without the entry check both would fetch and only then reject
		// through awaitRefresh, which the rejection assertions above cannot tell apart.
		expect(fetchSpy).not.toHaveBeenCalled()
	})

	it("reports the cancellation that lands while the credential read is pending", async () => {
		const { context } = createContext()
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		// Nothing is stored, so the secret read is what decides whether the caller is signed in. The read
		// parks so the caller can cancel while it is in flight, which is the ordinary case for a slow
		// secret store.
		let releaseRead!: () => void
		const readPending = new Promise<void>((resolve) => {
			releaseRead = resolve
		})
		vi.mocked(context.secrets.get).mockImplementation(async () => {
			await readPending
			return undefined
		})
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }))
		const controller = new AbortController()
		const pending = manager.getAccessToken(false, controller.signal)
		controller.abort()
		releaseRead()

		// The answer must be the cancellation. Answering null here surfaces as the sign-in error inside
		// resolveAccessToken, and the provider never reaches its post-preparation throwIfAborted
		// because prepareRequest already threw.
		await expect(pending).rejects.toMatchObject({
			name: "AbortError",
			message: "The Kimi Code OAuth request was aborted",
		})
		expect(fetchSpy).not.toHaveBeenCalled()
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("lets one caller cancel its wait without aborting a shared refresh another waiter needs", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let resolveFetch: ((response: Response) => void) | undefined
		let fetchedSignal: AbortSignal | undefined
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(((_url, init) => {
			fetchedSignal = (init as RequestInit)?.signal as AbortSignal
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve
			})
		}) as typeof fetch)

		const first = new AbortController()
		const second = new AbortController()
		const firstResult = manager.getAccessToken(false, first.signal).then(
			() => "resolved",
			(error: Error) => error.name,
		)
		const secondResult = manager.getAccessToken(false, second.signal)
		await vi.waitFor(() => {
			expect(fetchSpy).toHaveBeenCalledTimes(1)
		})

		first.abort()

		await expect(firstResult).resolves.toBe("AbortError")
		// The shared POST is still alive for the second caller.
		expect(fetchedSignal?.aborted).toBe(false)

		resolveFetch?.(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)
		await expect(secondResult).resolves.toBe("new")
	})

	it("lets the shared refresh POST finish after every waiter cancelled and stores its pair", async () => {
		// The server rotates the refresh token when it answers, so a pair already on the wire is the
		// only copy of it. A detach only stops that caller's wait; the POST finishes and its pair is
		// stored.
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let fetchedSignal: AbortSignal | undefined
		let resolveFetch!: (response: Response) => void
		vi.spyOn(globalThis, "fetch").mockImplementation(((_url, init) => {
			fetchedSignal = (init as RequestInit)?.signal as AbortSignal
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve
			})
		}) as typeof fetch)

		const first = new AbortController()
		const second = new AbortController()
		const firstResult = manager.getAccessToken(false, first.signal).catch((error: Error) => error.name)
		const secondResult = manager.getAccessToken(false, second.signal).catch((error: Error) => error.name)
		await vi.waitFor(() => expect(fetchedSignal).toBeDefined())

		first.abort()
		second.abort()
		await expect(firstResult).resolves.toBe("AbortError")
		await expect(secondResult).resolves.toBe("AbortError")
		// Nobody is waiting any more, and the POST is still allowed to finish.
		expect(fetchedSignal?.aborted).toBe(false)

		resolveFetch(rotatedTokenResponse())
		await vi.waitFor(() => expect(manager.getState().status).toBe("authenticated"))
		expect(values.get("kimi-code-oauth-credentials")).toContain("rotated-refresh")
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("joins a signal-less waiter when a signaled caller aborts", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let fetchedSignal: AbortSignal | undefined
		let resolveFetch!: (response: Response) => void
		vi.spyOn(globalThis, "fetch").mockImplementation(((_url, init) => {
			fetchedSignal = (init as RequestInit)?.signal as AbortSignal
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve
			})
		}) as typeof fetch)

		// The signal-less caller is the one that must keep the shared POST alive; the signaled
		// caller joins and then detaches without cancelling it.
		const signalLessResult = manager.getAccessToken(false)
		const controller = new AbortController()
		const signaledResult = manager.getAccessToken(false, controller.signal).catch((error: Error) => error.name)
		await vi.waitFor(() => expect(fetchedSignal).toBeDefined())

		controller.abort()

		await expect(signaledResult).resolves.toBe("AbortError")
		expect(fetchedSignal?.aborted).toBe(false)

		resolveFetch(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)
		await expect(signalLessResult).resolves.toBe("new")
	})

	it("normalizes a caller abort that lands after the token POST started", async () => {
		let startedResolve!: () => void
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve
		})
		let fetchedSignal: AbortSignal | undefined
		vi.spyOn(globalThis, "fetch").mockImplementation(((_url, init) => {
			const signal = (init as RequestInit)?.signal as AbortSignal
			fetchedSignal = signal
			startedResolve()
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true })
			})
		}) as typeof fetch)

		const controller = new AbortController()
		const result = refreshKimiCodeAccessToken(
			{ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 },
			controller.signal,
		).catch((error: Error) => error)
		await started

		controller.abort(new Error("cancelled by the caller"))

		const error = await result
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).name).toBe("AbortError")
		expect(fetchedSignal?.aborted).toBe(true)
	})

	it("preserves an independent fetch failure that races an aborted caller signal", async () => {
		let rejectFetch!: (error: Error) => void
		let startedResolve!: () => void
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve
		})
		vi.spyOn(globalThis, "fetch").mockImplementation((() => {
			startedResolve()
			return new Promise<Response>((_resolve, reject) => {
				rejectFetch = reject
			})
		}) as typeof fetch)

		const controller = new AbortController()
		const result = refreshKimiCodeAccessToken(
			{ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 },
			controller.signal,
		).catch((error: Error) => error)
		await started

		controller.abort(new Error("cancelled by the caller"))
		const independent = new Error("network exploded")
		rejectFetch(independent)

		// The independent failure is not the caller's abort: it must be preserved unchanged.
		await expect(result).resolves.toBe(independent)
	})

	it("normalizes a caller abort with an ordinary-Error reason to AbortError", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockImplementation(((_url, init) => {
			const signal = (init as RequestInit)?.signal as AbortSignal
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true })
			})
		}) as typeof fetch)

		const controller = new AbortController()
		const result = manager.getAccessToken(false, controller.signal)
		controller.abort(new Error("cancelled by the caller"))
		await expect(result).rejects.toMatchObject({ name: "AbortError" })
	})

	it("a sign-in that completes inside a parked sign-out delete leaves no credentials behind", async () => {
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		values.set(
			key,
			JSON.stringify({
				type: "kimi-code",
				accessToken: "old",
				refreshToken: "refresh",
				expiresAt: 0,
				tokenType: "Bearer",
			}),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const order: string[] = []
		let releaseDelete: () => void = () => {}
		let deleteFinished: () => void = () => {}
		const deleteGate = new Promise<void>((resolve) => {
			deleteFinished = resolve
		})
		const store = vi.mocked(context.secrets.store)
		const remove = vi.mocked(context.secrets.delete)
		store.mockImplementation(async (k: string, v: string) => {
			// The host runs both secret operations through one sequencer, so this store cannot pass the
			// sign-out's pending delete: it waits for it here, the way it does in the extension host.
			await deleteGate
			order.push("store")
			values.set(k, v)
		})
		remove.mockImplementation(
			(k: string) =>
				new Promise<void>((resolve) => {
					order.push("delete:start")
					releaseDelete = () => {
						order.push("delete:end")
						values.delete(k)
						deleteFinished()
						resolve()
					}
				}),
		)
		const signingOut = manager.clearCredentials()
		await new Promise((resolve) => setImmediate(resolve))
		// The sign-out is held inside its own delete, which is the window the row asks about.
		expect(manager["clearFenceCount"], "sign-out holds its fence across the parked delete").toBe(1)
		expect(order).toEqual(["delete:start"])

		// A full sign-in - device authorization plus the token poll - completes inside the park.
		const fetchSpy = vi.spyOn(globalThis, "fetch")
		fetchSpy
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "device",
						user_code: "ABCD-EFGH",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						// The schema requires a positive interval; one second is the shortest the endpoint accepts.
						interval: 1,
					}),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						access_token: "fresh",
						refresh_token: "fresh-refresh",
						expires_in: 3_600_000,
						token_type: "Bearer",
					}),
					{ status: 200 },
				),
			)
		await manager.startAuthorization()
		const signIn = manager.waitForAuthorization()
		// The sign-in's write is queued behind the sign-out's pending delete, so it cannot land yet.
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(order, "the token write waits for the pending delete").toEqual(["delete:start"])

		releaseDelete()
		const signedIn = await signIn
		await signingOut

		expect(signedIn.accessToken).toBe("fresh")
		// The host's order: the delete runs first, then the write the sign-in queued behind it.
		expect(order).toEqual(["delete:start", "delete:end", "store"])
		expect(store).toHaveBeenCalledWith(key, JSON.stringify(signedIn))
		expect(remove).toHaveBeenCalledTimes(1)
		expect(values.get(key), "the sign-in's pair survives the earlier delete").toContain("fresh-refresh")
		expect(manager["clearFenceCount"]).toBe(0)
	})

	it("holds the sign-out fence until the last of two overlapping sign-outs finishes", async () => {
		// One boolean fence cannot serve two sign-outs. The first one's finally lowers it while the
		// second is still inside its own delete, and the only startRefresh() call site -
		// getAccessToken(), downstream of the fence check - is open again in that window: a refresh
		// started there captures the generation the second sign-out already bumped, so its save
		// passes isCurrent() and re-installs what that delete removes. The depth counter keeps the
		// fence held until every sign-out in flight has finished its own finally.
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		values.set(
			key,
			JSON.stringify({
				type: "kimi-code",
				accessToken: "old",
				refreshToken: "refresh",
				expiresAt: 0,
				tokenType: "Bearer",
			}),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const releases: Array<() => void> = []
		const remove = vi.mocked(context.secrets.delete)
		remove.mockImplementation(
			(k: string) =>
				new Promise<void>((resolve) => {
					releases.push(() => {
						values.delete(k)
						resolve()
					})
				}),
		)
		const first = manager.clearCredentials()
		await new Promise((resolve) => setImmediate(resolve))
		const second = manager.clearCredentials()
		await new Promise((resolve) => setImmediate(resolve))
		expect(releases.length, "both sign-outs reached their own delete").toBe(2)

		releases[0]?.()
		await first
		expect(manager["clearFenceCount"], "the second sign-out still holds the fence").toBe(1)

		releases[1]?.()
		await second
		expect(manager["clearFenceCount"], "the last sign-out releases the fence").toBe(0)
		expect(values.has(key)).toBe(false)
		expect(await manager.getAccessToken()).toBeNull()
	})
	it("a sign-out that lands while a sign-in is storing rejects that write instead of installing it", async () => {
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		values.set(
			key,
			JSON.stringify({
				type: "kimi-code",
				accessToken: "old",
				refreshToken: "refresh",
				expiresAt: 0,
				tokenType: "Bearer",
			}),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let releaseStore: () => void = () => {}
		const store = vi.mocked(context.secrets.store)
		const remove = vi.mocked(context.secrets.delete)
		const read = vi.mocked(context.secrets.get)
		const deletes: string[] = []
		// VS Code 1.100.0 runs every secret operation of one extension through a single sequencer:
		// store, get and delete are each queued on the extension id, in the order the host received
		// them (mainThreadSecretState.ts, _sequencer.queue(extensionId, ...) for all three). So a
		// sign-out delete cannot overtake the write that is still in flight, and a read queued after
		// it sees what the delete left behind. The doubles keep that order; the shared
		// createContext double answers every call immediately, which is what let the delete run
		// before the parked write here.
		let chain: Promise<void> = Promise.resolve()
		const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
			const next = chain.then(run)
			chain = next.then(
				() => undefined,
				() => undefined,
			)
			return next
		}
		store.mockImplementation((k: string, v: string) =>
			enqueue(async () => {
				await new Promise<void>((resolve) => {
					releaseStore = () => {
						values.set(k, v)
						resolve()
					}
				})
			}),
		)
		remove.mockImplementation((k: string) =>
			enqueue(async () => {
				deletes.push(k)
				values.delete(k)
			}),
		)
		read.mockImplementation((k: string) => enqueue(async () => values.get(k)))
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "device",
						user_code: "ABCD-EFGH",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						// The schema requires a positive interval; one second is the shortest the endpoint accepts.
						interval: 1,
					}),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						access_token: "late",
						refresh_token: "late-refresh",
						expires_in: 3_600_000,
						token_type: "Bearer",
					}),
					{ status: 200 },
				),
			)
		// The token poll sleeps for the endpoint's interval, so the clock is taken over
		// before the poll starts and then advanced: the write is reached deterministically
		// instead of by wall-clock luck.
		vi.useFakeTimers()
		await manager.startAuthorization()
		const signingIn = manager.waitForAuthorization()
		await vi.advanceTimersByTimeAsync(1_000)
		await vi.advanceTimersByTimeAsync(1)
		expect(store.mock.calls.length, "the sign-in reached the credential write").toBe(1)

		// Sign-out lands while that write is parked, which makes the write stale before it commits.
		const signingOut = manager.clearCredentials()
		await vi.advanceTimersByTimeAsync(1)
		releaseStore()

		await expect(signingIn).rejects.toMatchObject({ message: "Kimi Code authorization was cancelled" })
		await signingOut

		// The parked write never becomes the stored state: it is removed and nothing is installed.
		expect(manager["credentials"]).toBeNull()
		expect(manager.getState()).toEqual({ status: "idle" })
		expect(values.has(key)).toBe(false)
		// One delete, not two. The host runs the sign-out delete after the parked write commits, so
		// the write is removed rather than installed; the stale write's rollback read then queues
		// behind that same delete, finds no value, and issues no second delete.
		expect(deletes.length).toBe(1)
		expect(manager["clearFenceCount"]).toBe(0)
	})
	it("a delayed invalid_grant from a stale refresh keeps credentials a newer sign-in saved", async () => {
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		values.set(
			key,
			JSON.stringify({
				type: "kimi-code",
				accessToken: "old",
				refreshToken: "old-rotating",
				expiresAt: 0,
				tokenType: "Bearer",
			}),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		// The refresh POST is parked: its invalid_grant verdict - and the credential
		// clearing that follows it - lands only after the newer sign-in below.
		let releaseRefresh: (response: Response) => void = () => {}
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
			() =>
				new Promise<Response>((resolve) => {
					releaseRefresh = resolve
				}),
		)
		const stale = manager.getAccessToken(false)
		// Let the refresh POST actually start first: it captures its generation at POST start,
		// and the interleaving under test is the stale verdict arriving after a newer install.
		await new Promise((resolve) => setImmediate(resolve))
		await new Promise((resolve) => setImmediate(resolve))
		expect(manager["refreshPromise"] !== null, "refresh started before the sign-in").toBe(true)
		// A newer sign-in installs fresh credentials while the old POST is still in flight.
		await manager["saveCredentials"]({
			type: "kimi-code",
			accessToken: "new",
			refreshToken: "new-rotating",
			expiresAt: Date.now() + 3_600_000,
			tokenType: "Bearer",
		})
		releaseRefresh(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }))
		// The stale refresh's own caller still settles (null: its generation lost the save
		// race), but the verdict must not touch what the newer save installed.
		await expect(stale).resolves.toBeNull()
		expect(manager["credentials"]?.accessToken).toBe("new")
		expect(manager.getState().status).toBe("authenticated")
		expect(values.has(key)).toBe(true)
		// The fresh token is served without a new POST: the newer credentials survived.
		await expect(manager.getAccessToken(false)).resolves.toBe("new")
		expect(fetchSpy).toHaveBeenCalledTimes(1)
	})

	it("drains an in-flight refresh before sign-out deletes credentials and refuses a re-install", async () => {
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		const writes: string[] = []
		const store = vi.mocked(context.secrets.store)
		const remove = vi.mocked(context.secrets.delete)
		store.mockImplementation(async (k: string, v: string) => {
			writes.push("store")
			values.set(k, v)
		})
		remove.mockImplementation(async (k: string) => {
			writes.push("delete")
			values.delete(k)
		})
		let resolveRefresh!: (response: Response) => void
		let posts = 0
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			posts++
			if (posts === 1) {
				return new Promise<Response>((resolve) => {
					resolveRefresh = resolve
				})
			}
			return Promise.resolve(
				new Response(JSON.stringify({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 }), {
					status: 200,
				}),
			)
		})
		const tokenPromise = manager.getAccessToken(false)
		await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
		const clearPromise = manager.clearCredentials()
		// While the clear holds its fence a new caller has no token to be served and must not start
		// the network work the sign-out is draining.
		await expect(manager.getAccessToken(false)).resolves.toBeNull()
		// The 401-retry path is fenced the same way: it is offered no token and starts no POST while
		// the sign-out is still draining.
		await expect(manager.forceRefreshAccessToken()).resolves.toBeNull()
		expect(fetchSpy).toHaveBeenCalledTimes(1)
		resolveRefresh(
			new Response(JSON.stringify({ access_token: "stale", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)
		await clearPromise
		await expect(tokenPromise).resolves.toBeNull()
		// The delete is the last write: the refresh that resolved after sign-out began was drained
		// first, and its save was refused by the generation the clear moved past.
		expect(writes).toEqual(["delete"])
		expect(values.has(key)).toBe(false)
		// The fence is released with the clear: a later caller with expired credentials gets its own
		// POST and its save is installed.
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "mid", refreshToken: "refresh", expiresAt: 0 }),
		)
		await expect(manager.getAccessToken(false)).resolves.toBe("fresh")
		expect(writes).toEqual(["delete", "store"])
		expect(fetchSpy).toHaveBeenCalledTimes(2)
	})

	it("keeps the rotated pair when the caller stops after the response headers arrive", async () => {
		// The provider rotated the token when it answered, so the pair in this body is the only copy
		// of it: the caller's stop must not abandon the read.
		const controller = new AbortController()
		let resolveBody: (value: unknown) => void = () => {}
		const bodyPending = new Promise<Record<string, unknown>>((resolve) => {
			resolveBody = resolve as (value: unknown) => void
		})
		const stalledResponse = new Response("", { status: 200 })
		vi.spyOn(stalledResponse, "json").mockImplementation(() => bodyPending)
		vi.spyOn(globalThis, "fetch").mockResolvedValue(stalledResponse)
		const credentials: KimiCodeCredentials = {
			type: "kimi-code",
			accessToken: "old",
			refreshToken: "refresh",
			expiresAt: 0,
		}
		const pending = refreshKimiCodeAccessToken(credentials, controller.signal)
		await vi.waitFor(() => expect(stalledResponse.json).toHaveBeenCalled())
		controller.abort()
		resolveBody({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600 })

		await expect(pending).resolves.toMatchObject({
			accessToken: "rotated",
			refreshToken: "rotated-refresh",
		})
	})

	it("does not abort the answered response when the caller stops during the token body read", async () => {
		// Only the POST before the server answers is cancelled: the response stream stays open, so a
		// pair the provider already issued still reaches the store.
		let fetchedSignal: AbortSignal | undefined
		let bodyReadStarted = false
		let resolveBody: (value: unknown) => void = () => {}
		const bodyPending = new Promise<unknown>((resolve) => {
			resolveBody = resolve
		})
		vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
			fetchedSignal = init?.signal as AbortSignal | undefined
			return Promise.resolve(
				Object.assign(new Response("", { status: 200 }), {
					json: () => {
						bodyReadStarted = true
						return bodyPending
					},
				}),
			)
		})
		const controller = new AbortController()
		const credentials: KimiCodeCredentials = {
			type: "kimi-code",
			accessToken: "old",
			refreshToken: "refresh",
			expiresAt: 0,
		}
		const pending = refreshKimiCodeAccessToken(credentials, controller.signal)
		await vi.waitFor(() => expect(bodyReadStarted).toBe(true))
		controller.abort()
		expect(fetchedSignal?.aborted, "the abort no longer reaches the answered response").toBe(false)
		resolveBody({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600 })
		await expect(pending).resolves.toMatchObject({ refreshToken: "rotated-refresh" })
	})

	it("honors an answered error body's verdict after the caller stops", async () => {
		// The failure path reads a body too. Once the headers are in, the verdict in that body is
		// authoritative, so a caller's stop must not abandon it.
		let fetchedSignal: AbortSignal | undefined
		let bodyReadStarted = false
		let resolveBody: (value: string) => void = () => {}
		const textPending = new Promise<string>((resolve) => {
			resolveBody = resolve
		})
		vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
			fetchedSignal = init?.signal as AbortSignal | undefined
			return Promise.resolve(
				Object.assign(new Response("", { status: 400, statusText: "Bad Request" }), {
					text: () => {
						bodyReadStarted = true
						return textPending
					},
				}),
			)
		})
		const controller = new AbortController()
		const credentials: KimiCodeCredentials = {
			type: "kimi-code",
			accessToken: "old",
			refreshToken: "refresh",
			expiresAt: 0,
		}
		const pending = refreshKimiCodeAccessToken(credentials, controller.signal)
		await vi.waitFor(() => expect(bodyReadStarted).toBe(true))
		controller.abort()
		expect(fetchedSignal?.aborted, "the answered error body is not abandoned").toBe(false)
		resolveBody(JSON.stringify({ error: "invalid_grant" }))
		await expect(pending).rejects.toMatchObject({ code: "invalid_grant" })
	})

	it("never aborts a replacement refresh on behalf of a waiter enrolled in the previous one", async () => {
		const { context, values } = createContext()
		values.set(
			"kimi-code-oauth-credentials",
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		// Store calls are recorded in order so the test can tell the replacement's write from the one
		// the late response writes after it.
		const storedWrites: string[] = []
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			storedWrites.push(value)
			values.set(storedKey, value)
		})
		let resolveFirst!: (response: Response) => void
		let resolveSecond!: (response: Response) => void
		let firstSignal: AbortSignal | undefined
		let secondSignal: AbortSignal | undefined
		let posts = 0
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
			posts++
			const signal = (init as RequestInit)?.signal as AbortSignal
			if (posts === 1) {
				firstSignal = signal
				return new Promise<Response>((resolve) => {
					resolveFirst = resolve
				})
			}
			secondSignal = signal
			return new Promise<Response>((resolve) => {
				resolveSecond = resolve
			})
		})
		const leaving = new AbortController()
		const leavingWaiter = manager.getAccessToken(false, leaving.signal)
		await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledOnce())
		// The promise this caller joined, captured before a replacement can replace it.
		const firstRefresh = manager["refreshPromise"]
		const staying = new AbortController()
		const stayingWaiter = manager.getAccessToken(false, staying.signal)
		// Both callers must be enrolled in the shared POST before anybody leaves it, so the enrollment
		// is not racing the abort.
		await vi.waitFor(() => expect(manager["refreshWaiters"]?.size).toBe(2))
		// One waiter detaching while another still needs the shared POST must not cancel that POST.
		leaving.abort()
		await expect(leavingWaiter).rejects.toMatchObject({ name: "AbortError" })
		expect(firstSignal?.aborted).toBe(false)
		// The POST this waiter enrolled in then dies on its own lifecycle, and a replacement takes
		// its place before the remaining waiter detaches. That waiter must cancel the POST it joined,
		// which is already dead, and leave the replacement it never enrolled in alone.
		manager["refreshController"]?.abort()
		const replacement = manager.getAccessToken(false)
		await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
		staying.abort()
		await expect(stayingWaiter).rejects.toMatchObject({ name: "AbortError" })
		expect(firstSignal?.aborted).toBe(true)
		expect(secondSignal?.aborted).toBe(false)
		resolveSecond(
			new Response(JSON.stringify({ access_token: "new", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)
		await expect(replacement).resolves.toBe("new")
		// The stalled POST the cancelled waiters were enrolled in resolves last, with a controller
		// that no longer owns the refresh state, so its save must not install over the replacement's.
		resolveFirst(
			new Response(JSON.stringify({ access_token: "late", refresh_token: "rotated", expires_in: 3600 }), {
				status: 200,
			}),
		)
		// The replaced refresh settles without a token: its pair arrived after a replacement took the
		// refresh state, so the save is refused and nothing is written.
		await expect(firstRefresh).resolves.toBeNull()
		// It no longer owns the refresh state, so it refuses the write before storing: the replacement is
		// the only credential write in this test, and the late token never reaches storage.
		expect(storedWrites).toHaveLength(1)
		expect(storedWrites[0]).toContain("new")
		expect(values.get("kimi-code-oauth-credentials")).toContain("new")
		expect(values.get("kimi-code-oauth-credentials")).not.toContain("late")
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(manager.getState().status).toBe("authenticated")
	})

	it("reaches remaining waiters as an abort when the shared POST dies after its controller was aborted", async () => {
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let rejectPost!: (error: Error) => void
		vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
			return new Promise<Response>((_resolve, reject) => {
				rejectPost = reject
			})
		})
		const firstWaiter = manager.getAccessToken()
		await vi.waitFor(() => expect(manager["refreshWaiters"]?.size).toBe(1))
		const secondWaiter = manager.getAccessToken()
		await vi.waitFor(() => expect(manager["refreshWaiters"]?.size).toBe(2))
		// The abort comes from outside the waiter set while the POST is still in flight: neither
		// waiter has detached, so detaching cannot be what killed this POST.
		manager["refreshController"]?.abort()
		rejectPost(new Error("the token endpoint dropped the connection"))
		// Both enrolled callers observe one cancellation instead of the "not authenticated" null
		// path that a dead shared POST would otherwise answer with.
		await expect(firstWaiter).rejects.toMatchObject({ name: "AbortError" })
		await expect(secondWaiter).rejects.toMatchObject({ name: "AbortError" })
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(values.get(key)).toContain("old")
	})

	it("keeps the credentials a cancelled waiter was storing when it detached", async () => {
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		// The store parks so the only waiter detaches while the rotated pair is already on its way to
		// SecretStorage. The provider rotated that refresh token, so the write cannot be reproduced:
		// rolling it back would delete the only copy and strand the next launch at the sign-in screen.
		let releaseStore: () => void = () => {}
		const storeGate = new Promise<void>((resolve) => {
			releaseStore = resolve
		})
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			await storeGate
			values.set(storedKey, value)
		})
		vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())
		const leaving = new AbortController()
		const leavingWaiter = manager.getAccessToken(false, leaving.signal)
		await vi.waitFor(() => expect(context.secrets.store).toHaveBeenCalledOnce())
		leaving.abort()
		await expect(leavingWaiter).rejects.toMatchObject({ name: "AbortError" })
		releaseStore()
		await vi.waitFor(() => expect(values.get(key)).toContain("rotated-refresh"))
		// The value on disk is this refresh's own write, so the ownership check must not delete it.
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(manager.getState().status).toBe("authenticated")
		// A fresh manager reads what was kept, which is the relaunch path the rollback broke.
		const reloaded = new KimiCodeOAuthManager()
		reloaded.initialize(context)
		expect(await reloaded.isAuthenticated()).toBe(true)
		expect(await reloaded.getAccessToken()).toBe("rotated")
	})

	it("stores the refreshed credentials when the waiter never detaches", async () => {
		// Positive control for the row above: the same fixture without a cancellation stores the
		// rotated pair and issues no rollback delete, so the kept write is not an artifact of the race.
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())

		await expect(manager.getAccessToken(false, new AbortController().signal)).resolves.toBe("rotated")
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(values.get(key)).toContain("rotated-refresh")
		expect(manager.getState().status).toBe("authenticated")
	})

	it("stores the rotated pair when the only caller stops during the token body read", async () => {
		// End to end: the caller that stopped never sees the token, but the pair the provider issued
		// is still the only copy of a rotated refresh token, so it reaches the store.
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let bodyReadStarted = false
		let resolveBody: (value: unknown) => void = () => {}
		const bodyPending = new Promise<unknown>((resolve) => {
			resolveBody = resolve
		})
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Object.assign(new Response("", { status: 200 }), {
				json: () => {
					bodyReadStarted = true
					return bodyPending
				},
			}),
		)
		const controller = new AbortController()
		const waiter = manager.getAccessToken(false, controller.signal)
		await vi.waitFor(() => expect(bodyReadStarted).toBe(true))
		controller.abort()
		await expect(waiter).rejects.toMatchObject({ name: "AbortError" })
		resolveBody({ access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600 })

		await vi.waitFor(() => expect(manager.getState().status).toBe("authenticated"))
		expect(values.get(key)).toContain("rotated-refresh")
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("a stale invalid_grant does not clear a sign-in that queued its write first", async () => {
		// The verdict's clear runs on the credential chain with the generation re-checked inside it: the
		// sign-in's write queued first, so its generation advance must make the queued clear a no-op.
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let releaseStore: () => void = () => {}
		const storeGate = new Promise<void>((resolve) => {
			releaseStore = resolve
		})
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			await storeGate
			values.set(storedKey, value)
		})
		let resolvePost!: (response: Response) => void
		vi.spyOn(globalThis, "fetch").mockImplementation(
			() =>
				new Promise<Response>((resolve) => {
					resolvePost = resolve
				}),
		)

		const staleRefresh = manager.getAccessToken().catch((error: Error) => error)
		await vi.waitFor(() => expect(resolvePost).toBeDefined())
		// The sign-in's write queues behind the parked store before the verdict arrives.
		const signInWrite = manager["saveCredentials"]({
			type: "kimi-code",
			accessToken: "fresh",
			refreshToken: "fresh-refresh",
			expiresAt: Date.now() + 3_600_000,
		})
		await vi.waitFor(() => expect(context.secrets.store).toHaveBeenCalled())
		resolvePost(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }))
		// The verdict's cleanup queues behind that store: nothing is deleted while it is still pending,
		// which is what makes this row fail when the generation check sits outside the queued task.
		await new Promise((resolve) => setTimeout(resolve, 0))
		expect(context.secrets.delete, "the cleanup waits for the queued write").not.toHaveBeenCalled()

		releaseStore()
		await expect(signInWrite).resolves.toBe(true)
		await staleRefresh
		await vi.waitFor(() => expect(manager.getState().status).toBe("authenticated"))

		// The sign-in's pair survives: the queued clear re-read the generation and skipped.
		expect(values.get(key)).toContain("fresh-refresh")
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("keeps the rotated pair in memory when the store fails after the token POST", async () => {
		// The server rotated the refresh token, so a store failure must not discard the pair: it stays
		// in memory, the next request is served from it, and the stored pair is left untouched.
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.mocked(context.secrets.store).mockRejectedValueOnce(new Error("disk full"))
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())

		await expect(manager.getAccessToken()).resolves.toBeNull()
		expect(manager["credentials"]).toMatchObject({
			accessToken: "rotated",
			refreshToken: "rotated-refresh",
		})
		expect(await manager.getAccessToken()).toBe("rotated")
		expect(fetchSpy).toHaveBeenCalledTimes(1)
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("a cancellation that lands while the credential store is failing installs nothing", async () => {
		// Cancellation is the caller's verdict on its own sign-in: a pair that arrives after it lost
		// ownership may not be installed by a store that then fails, because the next request would
		// serve credentials the user just threw away.
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let rejectStore: (error: Error) => void = () => {}
		const store = vi.mocked(context.secrets.store)
		store.mockImplementation(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectStore = reject
				}),
		)
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "device",
						user_code: "ABCD-EFGH",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						// The schema requires a positive interval; one second is the shortest the endpoint accepts.
						interval: 1,
					}),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						access_token: "canceled",
						refresh_token: "canceled-refresh",
						expires_in: 3_600_000,
						token_type: "Bearer",
					}),
					{ status: 200 },
				),
			)
		// The token poll sleeps for the endpoint's interval, so the clock is taken over before the poll
		// starts and then advanced: the credential write is reached deterministically instead of by
		// wall-clock luck.
		vi.useFakeTimers()
		await manager.startAuthorization()
		const signingIn = manager.waitForAuthorization()
		await vi.advanceTimersByTimeAsync(1_000)
		await vi.advanceTimersByTimeAsync(1)
		expect(store.mock.calls.length, "the sign-in reached the credential write").toBe(1)

		// The user cancels the device sign-in while that write is still in flight, and only then does
		// the store fail.
		manager.cancelAuthorization()
		rejectStore(new Error("secret store failed"))

		// The store's own failure still reaches the caller: a cancellation does not swallow it.
		await expect(signingIn).rejects.toThrow("secret store failed")
		// The canceled pair never becomes the manager's: neither in memory nor as an authenticated
		// state a later request could serve.
		expect(manager["credentials"]).toBeNull()
		expect(manager.getState()).toEqual({ status: "idle" })
		expect(values.has(key)).toBe(false)
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("a store failure while the sign-in still owns its result keeps the pair in memory", async () => {
		// A failed store is not a cancellation: the sign-in that still owns its result keeps the pair
		// the server rotated once, so the next request is served from memory instead of sending the
		// user back to sign-in.
		const { context, values } = createContext()
		const key = "kimi-code-oauth-credentials"
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						device_code: "device",
						user_code: "ABCD-EFGH",
						verification_uri: "https://auth.kimi.com/device",
						expires_in: 600,
						// The schema requires a positive interval; one second is the shortest the endpoint accepts.
						interval: 1,
					}),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						access_token: "signed-in",
						refresh_token: "signed-in-refresh",
						expires_in: 3_600_000,
						token_type: "Bearer",
					}),
					{ status: 200 },
				),
			)
		let rejectStore: (error: Error) => void = () => {}
		vi.mocked(context.secrets.store).mockImplementation(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectStore = reject
				}),
		)
		vi.useFakeTimers()
		await manager.startAuthorization()
		const signingIn = manager.waitForAuthorization()
		await vi.advanceTimersByTimeAsync(1_000)
		await vi.advanceTimersByTimeAsync(1)
		rejectStore(new Error("secret store failed"))

		await expect(signingIn).rejects.toThrow("secret store failed")
		expect(manager["credentials"]).toMatchObject({
			accessToken: "signed-in",
			refreshToken: "signed-in-refresh",
		})
		expect(await manager.getAccessToken()).toBe("signed-in")
		expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(2)
		expect(values.has(key)).toBe(false)
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})
	it("keeps a replacement refresh's commit marker when the replaced refresh answers last", async () => {
		// A refresh whose waiters all left is replaced. Its answer can still arrive after the
		// replacement started storing; that late answer must not touch the replacement's marker, or
		// the replacement's next ownership check would read "cancelled" and roll back its write.
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let releaseStore: () => void = () => {}
		const storeGate = new Promise<void>((resolve) => {
			releaseStore = resolve
		})
		const stored: string[] = []
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			stored.push(value)
			// The write lands, then the manager's post-store ownership check parks here.
			values.set(storedKey, value)
			await storeGate
		})
		let resolveFirst!: (response: Response) => void
		let posts = 0
		vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			posts++
			if (posts === 1) {
				return new Promise<Response>((resolve) => {
					resolveFirst = resolve
				})
			}
			return Promise.resolve(rotatedTokenResponse())
		})

		const leaving = new AbortController()
		const leavingWaiter = manager.getAccessToken(false, leaving.signal)
		await vi.waitFor(() => expect(posts).toBe(1))
		const replacedRefresh = manager["refreshPromise"]
		// Its only waiter detaches, and the POST itself dies before it answers, so a replacement starts.
		leaving.abort()
		await expect(leavingWaiter).rejects.toMatchObject({ name: "AbortError" })
		manager["refreshController"]?.abort()
		const staying = new AbortController()
		const stayingWaiter = manager.getAccessToken(false, staying.signal)
		await vi.waitFor(() => expect(stored).toHaveLength(1))
		expect(manager["refreshCommitting"]).toBe(manager["refreshController"])

		// The replaced refresh answers last: it is not current, so it neither marks nor stores.
		resolveFirst(rotatedTokenResponse())
		await expect(replacedRefresh).resolves.toBeNull()
		expect(manager["refreshCommitting"]).toBe(manager["refreshController"])

		// The replacement's own waiter now cancels mid-store: its write must survive.
		staying.abort()
		await expect(stayingWaiter).rejects.toMatchObject({ name: "AbortError" })
		releaseStore()
		await vi.waitFor(() => expect(manager.getState().status).toBe("authenticated"))
		expect(values.get(key)).toContain("rotated-refresh")
		expect(stored).toHaveLength(1)
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("keeps the newer pair when a stale refresh store lands last", async () => {
		// SecretStorage keeps no ordering, so two writes can land out of order and the earlier one can
		// overwrite the newer pair. Every write runs on one chain: the newer pair survives even when
		// the stale refresh store is still parked, and the rollback issues no delete.
		const key = "kimi-code-oauth-credentials"
		const { context, values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let releaseStale: () => void = () => {}
		const staleGate = new Promise<void>((resolve) => {
			releaseStale = resolve
		})
		let stores = 0
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			stores++
			if (stores === 1) await staleGate
			values.set(storedKey, value)
		})
		vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())

		const staleRefresh = manager.getAccessToken()
		await vi.waitFor(() => expect(stores).toBe(1))
		// A newer write, the same one a device-flow sign-in performs, queues behind the parked one.
		const newerWrite = manager["saveCredentials"]({
			type: "kimi-code",
			accessToken: "newer",
			refreshToken: "newer-refresh",
			expiresAt: Date.now() + 3_600_000,
		})
		expect(stores).toBe(1)

		releaseStale()
		await expect(staleRefresh).resolves.toBe("rotated")
		await expect(newerWrite).resolves.toBe(true)

		expect(values.get(key)).toContain("newer-refresh")
		expect(context.secrets.delete).not.toHaveBeenCalled()
	})

	it("does not clear a newer sign-in's pair over a forced refresh that read an older pair", async () => {
		const key = "kimi-code-oauth-credentials"
		const { values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		// The credential read hands back pair A and, while that read is in flight, the sign-in's write
		// finishes: its pair is in memory and its generation is current by the time the read
		// resolves. The refresh then posts A and reads the generation fresh.
		let install: Promise<boolean> = Promise.resolve(false)
		const context = {
			secrets: {
				get: vi.fn(async (storedKey: string) => {
					const stored = values.get(storedKey)
					await install
					return stored
				}),
				store: vi.fn(async (storedKey: string, value: string) => void values.set(storedKey, value)),
				delete: vi.fn(async (storedKey: string) => void values.delete(storedKey)),
			},
		} as unknown as ExtensionContext
		manager.initialize(context)
		const bodies: string[] = []
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			bodies.push(String((init as RequestInit).body))
			return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
		})

		install = manager["saveCredentials"]({
			type: "kimi-code",
			accessToken: "newer",
			refreshToken: "newer-refresh",
			expiresAt: Date.now() + 3_600_000,
		})
		const token = manager.getAccessToken(true)

		await expect(token).resolves.toBeNull()
		await expect(install).resolves.toBe(true)
		// The refresh posted the superseded pair, so its verdict belongs to a pair nobody holds.
		expect(bodies).toHaveLength(1)
		expect(new URLSearchParams(bodies[0]).get("refresh_token")).toBe("refresh")
		expect(values.get(key)).toContain("newer-refresh")
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(manager.getState().status).toBe("authenticated")
		// Pinned, not praised: the read also wrote its older pair back into memory, so the manager
		// answers the next request from a pair the sign-in had already replaced. The verdict no
		// longer destroys the stored pair, which is what this finding was about; the memory step
		// back is booked as a follow-up, and a fix that closes it makes this line fail on purpose.
	})

	it("keeps the newer pair when the refresh that read an older pair is accepted", async () => {
		// The other half of the same finding: an accepted older refresh stores its rotated pair over
		// the one the sign-in installed. The save is refused now, so it issues no store of its own and
		// the newer pair is what the next request is served.
		const key = "kimi-code-oauth-credentials"
		const { values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		const manager = new KimiCodeOAuthManager()
		// The credential read hands back pair A and, while that read is in flight, the sign-in's write
		// finishes: its pair is in memory and its generation is current by the time the read
		// resolves. The refresh then posts A and reads the generation fresh.
		let install: Promise<boolean> = Promise.resolve(false)
		const context = {
			secrets: {
				get: vi.fn(async (storedKey: string) => {
					const stored = values.get(storedKey)
					await install
					return stored
				}),
				store: vi.fn(async (storedKey: string, value: string) => void values.set(storedKey, value)),
				delete: vi.fn(async (storedKey: string) => void values.delete(storedKey)),
			},
		} as unknown as ExtensionContext
		manager.initialize(context)
		const bodies: string[] = []
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			bodies.push(String((init as RequestInit).body))
			return rotatedTokenResponse()
		})

		install = manager["saveCredentials"]({
			type: "kimi-code",
			accessToken: "newer",
			refreshToken: "newer-refresh",
			expiresAt: Date.now() + 3_600_000,
		})
		const token = manager.getAccessToken(true)

		await expect(token).resolves.toBeNull()
		await expect(install).resolves.toBe(true)
		expect(bodies).toHaveLength(1)
		expect(new URLSearchParams(bodies[0]).get("refresh_token")).toBe("refresh")
		// Only the sign-in's write reached SecretStorage.
		expect(context.secrets.store).toHaveBeenCalledTimes(1)
		expect(values.get(key)).toContain("newer-refresh")
		expect(manager.getState().status).toBe("authenticated")
	})

	it("answers null when the captured generation predates the pair the refresh posted", async () => {
		// The direction the fix trades against, pinned rather than glossed: when the install lands
		// while the credential read is parked, the read resolves with the installed pair while the
		// captured generation is the older one. The refresh then posts the current pair under a stale
		// generation, fails its own ownership check, and its rotation is dropped. The caller gets null
		// and the newer pair still answers the next request. Whether that caller should retry with the
		// newer pair is a separate decision, recorded in the commit message and not taken here.
		const key = "kimi-code-oauth-credentials"
		const { values } = createContext()
		values.set(
			key,
			JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 }),
		)
		let releaseLoad: () => void = () => {}
		const loadGate = new Promise<void>((resolve) => {
			releaseLoad = resolve
		})
		let releaseInstall: () => void = () => {}
		const installGate = new Promise<void>((resolve) => {
			releaseInstall = resolve
		})
		let stores = 0
		const contextWithGates = {
			secrets: {
				get: vi.fn(async (storedKey: string) => {
					await loadGate
					return values.get(storedKey)
				}),
				store: vi.fn(async (storedKey: string, value: string) => {
					stores++
					if (stores === 1) {
						await installGate
					}
					values.set(storedKey, value)
				}),
				delete: vi.fn(async (storedKey: string) => void values.delete(storedKey)),
			},
		} as unknown as ExtensionContext
		const manager = new KimiCodeOAuthManager()
		manager.initialize(contextWithGates)
		vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())

		const install = manager["saveCredentials"]({
			type: "kimi-code",
			accessToken: "newer",
			refreshToken: "newer-refresh",
			expiresAt: Date.now() + 3_600_000,
		})
		const token = manager.getAccessToken(true)
		// The sign-in finishes while the credential read is still parked, so the read hands back the
		// installed pair - and the generation captured before the read is already behind it.
		releaseInstall()
		releaseLoad()

		await expect(token).resolves.toBeNull()
		await expect(install).resolves.toBe(true)
		expect(stores).toBe(1)
		expect(values.get(key)).toContain("newer-refresh")
		await expect(manager.getAccessToken()).resolves.toBe("newer")
	})

	it("does not delete a newer value written before a stale save reaches its rollback read", async () => {
		// The rollback is read, compare, delete on a SecretStorage with no compare-and-delete: a value
		// that replaced this save's own write while the store was parked must not be removed by it.
		const key = "kimi-code-oauth-credentials"
		const initial = JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 })
		const newer = JSON.stringify({
			type: "kimi-code",
			accessToken: "newer",
			refreshToken: "newer-refresh",
			expiresAt: 0,
		})
		const { context, values } = createContext()
		values.set(key, initial)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let written = ""
		let releaseStore: () => void = () => {}
		const storeGate = new Promise<void>((resolve) => {
			releaseStore = resolve
		})
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			written = value
			// The write lands, then the manager's post-store ownership check parks here.
			values.set(storedKey, value)
			await storeGate
		})
		const readValues: string[] = []
		vi.mocked(context.secrets.get).mockImplementation(async () => {
			// Every read answers from the Map the storage is backed by, so a read can only report a
			// value storage actually holds, and the list below is the read history, not a script.
			const stored = values.get(key)
			readValues.push(String(stored))
			return stored
		})
		vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())

		const staleSave = manager.getAccessToken()
		await vi.waitFor(() => expect(context.secrets.store).toHaveBeenCalledOnce())
		// A newer sign-in's pair supersedes this save while its store is parked. It is installed into
		// the Map, not into the mock's return value, because that is the only way a newer write can
		// reach a read: a real credential pair, the only shape a sign-in writes.
		values.set(key, newer)
		manager["credentialsGeneration"]++
		releaseStore()
		await expect(staleSave).resolves.toBeNull()

		expect(written).toContain("rotated-refresh")
		// The rollback compared against the newer pair rather than this save's own write, so it had
		// nothing to delete, and it stopped after that one read instead of re-reading a stale match.
		expect(readValues, "the load read and the rollback read, both answered from storage").toEqual([initial, newer])
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(values.get(key), "the exact pair the newer sign-in wrote is what survives").toBe(newer)
	})

	it("does not delete when the stored value changes between the two rollback reads", async () => {
		// The re-read exists because the read above it can already be stale by the time the delete is
		// issued: a value that lands in that window must survive as well.
		const key = "kimi-code-oauth-credentials"
		const initial = JSON.stringify({ type: "kimi-code", accessToken: "old", refreshToken: "refresh", expiresAt: 0 })
		const { context, values } = createContext()
		values.set(key, initial)
		const manager = new KimiCodeOAuthManager()
		manager.initialize(context)
		let written = ""
		let releaseStore: () => void = () => {}
		const storeGate = new Promise<void>((resolve) => {
			releaseStore = resolve
		})
		vi.mocked(context.secrets.store).mockImplementation(async (storedKey, value) => {
			written = value
			// The write lands, then the manager's post-store ownership check parks here.
			values.set(storedKey, value)
			await storeGate
		})
		const newer = JSON.stringify({
			type: "kimi-code",
			accessToken: "newer",
			refreshToken: "newer-refresh",
			expiresAt: 0,
		})
		let reads = 0
		vi.mocked(context.secrets.get).mockImplementation(async () => {
			reads++
			// 1: loadCredentials, 2: the rollback's first read (this save's own value), 3: the re-read.
			// A newer sign-in writes its own pair into the storage between those two reads; the
			// write goes through the Map the reads answer from, so a read can never report a value
			// the storage does not hold.
			if (reads === 2) {
				queueMicrotask(() => values.set(key, newer))
			}
			return values.get(key)
		})
		vi.spyOn(globalThis, "fetch").mockResolvedValue(rotatedTokenResponse())

		const staleSave = manager.getAccessToken()
		await vi.waitFor(() => expect(context.secrets.store).toHaveBeenCalledOnce())
		manager["credentialsGeneration"]++
		releaseStore()
		await expect(staleSave).resolves.toBeNull()

		// This save's own rotated pair is what the rollback's first read compared against.
		expect(written).toContain("rotated-refresh")
		expect(reads).toBe(3)
		expect(context.secrets.delete).not.toHaveBeenCalled()
		// The pair the newer sign-in wrote is what survives: the rollback left it alone rather
		// than deleting it or writing this save's own pair back over it.
		expect(values.get(key)).toBe(newer)
	})
})
