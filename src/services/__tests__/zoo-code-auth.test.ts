import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
	clearZooCodeToken,
	clearZooCodeUserInfo,
	disconnectZooCode,
	getCachedZooCodeToken,
	getCachedZooCodeUserInfo,
	getZooCodeBaseUrl,
	handleAuthCallback,
	initZooCodeAuth,
	onZooCodeTokenChanged,
	resolveZooGatewaySessionToken,
	setZooCodeToken,
	setZooCodeUserInfo,
	verifyZooCodeToken,
} from "../zoo-code-auth"

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn(() => ({
			get: vi.fn((_key: string, defaultValue?: string) => defaultValue),
		})),
	},
	window: {
		showErrorMessage: vi.fn(),
		showInformationMessage: vi.fn(),
	},
}))

vi.mock("../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

const mockFetch = vi.fn()
global.fetch = mockFetch as any

describe("zoo-code-auth", () => {
	let mockSecrets: any
	let mockContext: any

	beforeEach(() => {
		vi.clearAllMocks()
		mockFetch.mockReset()

		const secretStore: Record<string, string> = {}
		mockSecrets = {
			get: vi.fn(async (key: string) => secretStore[key]),
			store: vi.fn(async (key: string, value: string) => {
				secretStore[key] = value
			}),
			delete: vi.fn(async (key: string) => {
				delete secretStore[key]
			}),
			onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
		}

		mockContext = {
			secrets: mockSecrets,
		}
	})

	afterEach(async () => {
		await clearZooCodeToken()
		await clearZooCodeUserInfo()
		vi.restoreAllMocks()
	})

	describe("getCachedZooCodeToken", () => {
		it("returns an empty string when no token is set", async () => {
			await clearZooCodeToken()

			expect(getCachedZooCodeToken()).toBe("")
		})

		it("preloads the cached token during initialization", async () => {
			await mockSecrets.store("zoo-code-session-token", "zoo_ext_cached_token")
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ valid: true }),
			})

			await initZooCodeAuth(mockContext)
			await Promise.resolve()

			expect(getCachedZooCodeToken()).toBe("zoo_ext_cached_token")
		})
	})

	describe("initZooCodeAuth", () => {
		it("clears stored user info and token when the cached token is invalid", async () => {
			await mockSecrets.store("zoo-code-session-token", "zoo_ext_stale_token")
			await mockSecrets.store("zoo-code-user-name", "Jane Doe")
			await mockSecrets.store("zoo-code-user-email", "jane@example.com")
			await mockSecrets.store("zoo-code-user-image", "https://example.com/avatar.png")
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ valid: false }),
			})

			await initZooCodeAuth(mockContext)

			// Both token and user info should be cleared on a definitive invalid response
			expect(getCachedZooCodeToken()).toBe("")
			expect(getCachedZooCodeUserInfo()).toEqual({
				name: undefined,
				email: undefined,
				image: undefined,
			})
		})

		it("clears stored user info and token when backend returns HTTP error (invalid token)", async () => {
			await mockSecrets.store("zoo-code-session-token", "zoo_ext_stale_token")
			await mockSecrets.store("zoo-code-user-name", "Jane Doe")
			await mockSecrets.store("zoo-code-user-email", "jane@example.com")
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 401,
				statusText: "Unauthorized",
			})

			await initZooCodeAuth(mockContext)

			expect(getCachedZooCodeToken()).toBe("")
			expect(getCachedZooCodeUserInfo()).toEqual({
				name: undefined,
				email: undefined,
				image: undefined,
			})
		})

		it("preserves token and user info when the backend is temporarily unreachable", async () => {
			await mockSecrets.store("zoo-code-session-token", "zoo_ext_valid_token")
			await mockSecrets.store("zoo-code-user-name", "Jane Doe")
			await mockSecrets.store("zoo-code-user-email", "jane@example.com")
			// Simulate a network error during verification
			mockFetch.mockRejectedValueOnce(new Error("Network error"))

			await initZooCodeAuth(mockContext)

			expect(getCachedZooCodeToken()).toBe("zoo_ext_valid_token")
			expect(getCachedZooCodeUserInfo().name).toBe("Jane Doe")
		})

		it("preserves token and user info when verify returns 5xx (transient backend error)", async () => {
			await mockSecrets.store("zoo-code-session-token", "zoo_ext_valid_token")
			await mockSecrets.store("zoo-code-user-name", "Jane Doe")
			await mockSecrets.store("zoo-code-user-email", "jane@example.com")
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 503,
				statusText: "Service Unavailable",
			})

			await initZooCodeAuth(mockContext)

			expect(getCachedZooCodeToken()).toBe("zoo_ext_valid_token")
			expect(getCachedZooCodeUserInfo().name).toBe("Jane Doe")
		})
	})

	describe("clearZooCodeToken", () => {
		it("preserves a replacement session when an earlier request returns 401", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("old-token")
			const signIn = setZooCodeToken("new-token")
			const lateRejection = clearZooCodeToken("old-token", "old-token")

			await signIn
			await expect(lateRejection).resolves.toBe(false)
			expect(getCachedZooCodeToken()).toBe("new-token")
			await expect(clearZooCodeToken("new-token")).resolves.toBe(true)
			expect(getCachedZooCodeToken()).toBe("")
		})

		it("preserves a token written by another window before its change event arrives", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("old-token")
			await mockSecrets.store("zoo-code-session-token", "replacement-token")

			await expect(clearZooCodeToken("old-token", "old-token")).resolves.toBe(false)
			expect(resolveZooGatewaySessionToken()).toBe("replacement-token")
			await expect(mockSecrets.get("zoo-code-session-token")).resolves.toBe("replacement-token")
		})

		it("preserves a replacement token if startup verification rejects the earlier session", async () => {
			await mockSecrets.store("zoo-code-session-token", "old-token")
			mockFetch.mockImplementationOnce(async () => {
				await mockSecrets.store("zoo-code-session-token", "new-token")
				return { ok: false, status: 401 }
			})

			await initZooCodeAuth(mockContext)

			expect(resolveZooGatewaySessionToken()).toBe("new-token")
			await expect(mockSecrets.get("zoo-code-session-token")).resolves.toBe("new-token")
		})

		it("blocks a leftover profile token after a restart", async () => {
			await initZooCodeAuth(mockContext)
			await clearZooCodeToken()
			await initZooCodeAuth(mockContext)

			expect(resolveZooGatewaySessionToken("leftover-token")).toBeUndefined()
		})

		it("clears the cached token", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_test_token")

			await clearZooCodeToken()

			expect(getCachedZooCodeToken()).toBe("")
		})
	})

	describe("onZooCodeTokenChanged", () => {
		it("tells listeners after the cached token changes, so they read the new value", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("first-token")
			const seen: string[] = []
			const subscription = onZooCodeTokenChanged(() => seen.push(getCachedZooCodeToken()))

			await setZooCodeToken("second-token")
			await setZooCodeToken("second-token")
			await clearZooCodeToken()
			subscription.dispose()
			await setZooCodeToken("third-token")

			expect(seen).toEqual(["second-token", ""])
		})

		it("stores the token and tells the other listeners when one listener fails", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("first-token")
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const failing = onZooCodeTokenChanged(() => {
				throw new Error("listener failed")
			})
			const listener = vi.fn()
			const other = onZooCodeTokenChanged(listener)

			await expect(setZooCodeToken("second-token")).resolves.toBeUndefined()

			expect(getCachedZooCodeToken()).toBe("second-token")
			expect(listener).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledTimes(1)
			failing.dispose()
			other.dispose()
			warn.mockRestore()
		})

		it("tells listeners about a change made in another window once the new token is cached", async () => {
			let secretChange!: (event: { key: string }) => void
			mockSecrets.onDidChange.mockImplementation((listener: (event: { key: string }) => void) => {
				secretChange = listener
				return { dispose: vi.fn() }
			})
			await initZooCodeAuth(mockContext)
			const seen: string[] = []
			const subscription = onZooCodeTokenChanged(() => seen.push(getCachedZooCodeToken()))

			await mockSecrets.store("zoo-code-session-token", "other-window-token")
			secretChange({ key: "zoo-code-session-token" })
			await vi.waitFor(() => expect(seen).toEqual(["other-window-token"]))
			subscription.dispose()
		})
	})

	describe("getZooCodeBaseUrl", () => {
		it("returns the default URL when ZOO_CODE_BASE_URL is not set", () => {
			const originalEnv = process.env.ZOO_CODE_BASE_URL
			delete process.env.ZOO_CODE_BASE_URL

			expect(getZooCodeBaseUrl()).toBe("https://www.zoocode.dev")

			if (originalEnv) {
				process.env.ZOO_CODE_BASE_URL = originalEnv
			}
		})

		it("respects ZOO_CODE_BASE_URL", () => {
			const originalEnv = process.env.ZOO_CODE_BASE_URL
			process.env.ZOO_CODE_BASE_URL = "https://staging.zoocode.dev"

			expect(getZooCodeBaseUrl()).toBe("https://staging.zoocode.dev")

			if (originalEnv) {
				process.env.ZOO_CODE_BASE_URL = originalEnv
			} else {
				delete process.env.ZOO_CODE_BASE_URL
			}
		})
	})

	describe("handleAuthCallback", () => {
		it("does not persist a token when backend verification fails", async () => {
			await initZooCodeAuth(mockContext)
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ valid: false }),
			})

			const success = await handleAuthCallback("zoo_ext_fake_token")

			expect(success).toBe(false)
			expect(getCachedZooCodeToken()).toBe("")
			expect(mockSecrets.store).not.toHaveBeenCalledWith("zoo-code-session-token", "zoo_ext_fake_token")
		})

		it("persists a token only after backend verification succeeds", async () => {
			await initZooCodeAuth(mockContext)
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ valid: true }),
			})

			const success = await handleAuthCallback("zoo_ext_real_token")

			expect(success).toBe(true)
			expect(getCachedZooCodeToken()).toBe("zoo_ext_real_token")
			expect(mockSecrets.store).toHaveBeenCalledWith("zoo-code-session-token", "zoo_ext_real_token")
		})
	})

	describe("verifyZooCodeToken", () => {
		it("returns 'valid' when the backend confirms the token", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_valid_token")
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ valid: true }),
			})

			expect(await verifyZooCodeToken()).toBe("valid")
			// Token should NOT be cleared — no side effects
			expect(getCachedZooCodeToken()).toBe("zoo_ext_valid_token")
		})

		it("returns 'invalid' when the backend reports valid: false", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_invalid_token")
			mockFetch.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ valid: false }),
			})

			expect(await verifyZooCodeToken()).toBe("invalid")
			// No side effects — caller decides what to do
			expect(getCachedZooCodeToken()).toBe("zoo_ext_invalid_token")
		})

		it("returns 'invalid' when the backend returns 4xx", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_invalid_token")
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 401,
				statusText: "Unauthorized",
			})

			expect(await verifyZooCodeToken()).toBe("invalid")
		})

		it("returns 'unreachable' when the backend returns 5xx (transient)", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_token")
			mockFetch.mockResolvedValueOnce({
				ok: false,
				status: 503,
				statusText: "Service Unavailable",
			})

			expect(await verifyZooCodeToken()).toBe("unreachable")
			expect(getCachedZooCodeToken()).toBe("zoo_ext_token")
		})

		it("returns 'unreachable' when a network error occurs", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_token")
			mockFetch.mockRejectedValueOnce(new Error("Network error"))

			expect(await verifyZooCodeToken()).toBe("unreachable")
			// Token must NOT be cleared on network error
			expect(getCachedZooCodeToken()).toBe("zoo_ext_token")
		})

		it("returns 'invalid' when no token is stored", async () => {
			await initZooCodeAuth(mockContext)

			expect(await verifyZooCodeToken()).toBe("invalid")
		})
	})

	describe("setZooCodeUserInfo", () => {
		it("clears email when passed null", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeUserInfo({
				name: "Jane Doe",
				email: "jane@example.com",
				image: "https://example.com/avatar.png",
			})

			// Verify email is set
			expect(getCachedZooCodeUserInfo().email).toBe("jane@example.com")

			// Clear email with null
			await setZooCodeUserInfo({ email: null })

			// Email should be cleared, but other fields should remain
			const info = getCachedZooCodeUserInfo()
			expect(info.email).toBeUndefined()
			expect(info.name).toBe("Jane Doe")
			expect(info.image).toBe("https://example.com/avatar.png")
		})

		it("does not clear email when passed undefined", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeUserInfo({
				name: "Jane Doe",
				email: "jane@example.com",
				image: "https://example.com/avatar.png",
			})

			// Pass undefined for email - should preserve existing value
			await setZooCodeUserInfo({ name: "John Doe", email: undefined })

			const info = getCachedZooCodeUserInfo()
			expect(info.email).toBe("jane@example.com")
			expect(info.name).toBe("John Doe")
		})
	})

	describe("resolveZooGatewaySessionToken", () => {
		it("prefers the cached token over a profile token", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_cached")

			expect(resolveZooGatewaySessionToken("zoo_ext_profile")).toBe("zoo_ext_cached")
		})

		it("ignores profile tokens after an explicit sign-out clear", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_cached")
			await clearZooCodeToken()

			expect(resolveZooGatewaySessionToken("zoo_ext_stale_profile")).toBeUndefined()
		})

		it("falls back to the profile token when the cache is empty and not cleared", async () => {
			await initZooCodeAuth(mockContext)

			expect(resolveZooGatewaySessionToken("zoo_ext_profile")).toBe("zoo_ext_profile")
		})
	})

	describe("disconnectZooCode", () => {
		it("keeps a replacement sign-in made while the old session is being revoked", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("old-token")
			mockFetch.mockImplementationOnce(async () => {
				await setZooCodeToken("new-token")
				return { ok: true }
			})

			await disconnectZooCode()

			expect(resolveZooGatewaySessionToken()).toBe("new-token")
		})

		it("revokes the current token and clears cached auth state", async () => {
			await initZooCodeAuth(mockContext)
			await setZooCodeToken("zoo_ext_real_token")
			await setZooCodeUserInfo({
				name: "Jane Doe",
				email: "jane@example.com",
				image: "https://example.com/avatar.png",
			})
			mockFetch.mockResolvedValueOnce({ ok: true })

			await disconnectZooCode()

			expect(mockFetch).toHaveBeenCalledWith(
				expect.stringContaining("/api/extension/auth/revoke"),
				expect.objectContaining({
					method: "POST",
					headers: { Authorization: "Bearer zoo_ext_real_token" },
				}),
			)
			expect(getCachedZooCodeToken()).toBe("")
			expect(getCachedZooCodeUserInfo()).toEqual({
				name: undefined,
				email: undefined,
				image: undefined,
			})
		})
	})
})
