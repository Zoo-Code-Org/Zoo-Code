import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest"

// Mock the SDK's discoverOAuthProtectedResourceMetadata
vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
	discoverOAuthProtectedResourceMetadata: vi.fn(),
}))

import { discoverOAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/client/auth.js"
import { fetchOAuthAuthServerMetadata } from "../oauth"

const mockFetch = vi.fn()
const originalFetch = global.fetch
global.fetch = mockFetch

const unauthorized = (wwwAuthenticate?: string) =>
	new Response(null, {
		status: 401,
		headers: wwwAuthenticate ? { "WWW-Authenticate": wwwAuthenticate } : {},
	})

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("fetchOAuthAuthServerMetadata", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockFetch.mockReset()
		vi.spyOn(console, "warn").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	afterAll(() => {
		global.fetch = originalFetch
	})

	// Invariant: McpOAuthRefreshToken.BoundEndpoint. Discovery cannot claim another issuer.
	it.each([
		["https://auth.example.com", "https://other.example.com", false],
		["https://auth.example.com/realm/", "https://auth.example.com/realm", true],
		["https://auth.example.com/realm", "https://auth.example.com/realm/", true],
		["https://auth.example.com/realm", undefined, false],
		["https://auth.example.com/realm", "https://auth.example.com/other", false],
	])("binds discovery %s to issuer %s", async (advertised, issuer, accepted) => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/mcp",
			authorization_servers: [advertised],
		})
		mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ issuer }) })
		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")
		expect(result !== null).toBe(accepted)
		if (!accepted)
			expect(console.warn).toHaveBeenCalledWith(
				"[MCP OAuth] Discovery issuer does not match the requested issuer",
			)
	})

	it.each([
		["https://auth.example.com/realm", true],
		["http://auth.example.com/realm", false],
		["http://127.0.0.1:8080/realm", true],
		["http://[::1]:8080/realm", true],
		["http://localhost:8080/realm", true],
		["http://localhost.evil.example/realm", false],
		["https://user:secret@auth.example.com/realm", false],
		["https://user@auth.example.com/realm", false],
		["https://:secret@auth.example.com/realm", false],
		["file:///tmp/realm", false],
	])("checks issuer transport %s", async (issuer, accepted) => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/mcp",
			authorization_servers: [issuer],
		})
		mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ issuer })))
		expect((await fetchOAuthAuthServerMetadata("https://example.com/mcp")) !== null).toBe(accepted)
		expect(mockFetch).toHaveBeenCalledTimes(accepted ? 1 : 0)
	})

	it("returns null when resource metadata has no authorization_servers", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockResolvedValue({
			resource: "https://example.com/",
			authorization_servers: [],
		})

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")
		expect(result).toBeNull()
	})

	it("returns null when discoverOAuthProtectedResourceMetadata throws", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockRejectedValue(new Error("network error"))
		mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }))

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")
		expect(result).toBeNull()
		expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(1)
	})

	it.each([
		'Bearer resource_metadata="https://example.com/core/.well-known/oauth-protected-resource/mcp"',
		'Bearer RESOURCE_METADATA="https://example.com/core/.well-known/oauth-protected-resource/mcp"',
		'bearer error="invalid_token", resource_metadata = "https://example.com/core/.well-known/oauth-protected-resource/mcp"',
		'Basic realm="mcp", Bearer resource_metadata="https://example.com/core/.well-known/oauth-protected-resource/mcp"',
		'Bearer error_description="bad \\"token\\", retry", resource_metadata="https://example.com/core/.well-known/oauth-protected-resource/mcp"',
		'Bearer resource_metadata="not a url", Bearer resource_metadata="https://example.com/core/.well-known/oauth-protected-resource/mcp"',
	])("falls back to the resource_metadata URL from the 401 header: %s", async (wwwAuthenticate) => {
		vi.mocked(discoverOAuthProtectedResourceMetadata)
			.mockRejectedValueOnce(
				new Error("Resource server does not implement OAuth 2.0 Protected Resource Metadata."),
			)
			.mockResolvedValueOnce({
				resource: "https://example.com/core/mcp",
				authorization_servers: ["https://auth.example.com"],
			})
		const meta = { issuer: "https://auth.example.com" }
		mockFetch
			.mockResolvedValueOnce(unauthorized(wwwAuthenticate))
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(meta) })

		const result = await fetchOAuthAuthServerMetadata("https://example.com/core/mcp")

		const [probeUrl, probeInit] = mockFetch.mock.calls[0] as [string, RequestInit]
		expect(probeUrl).toBe("https://example.com/core/mcp")
		expect(probeInit).toMatchObject({
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		})
		expect(JSON.parse(probeInit.body as string)).toMatchObject({ jsonrpc: "2.0", method: "initialize" })
		expect(discoverOAuthProtectedResourceMetadata).toHaveBeenLastCalledWith(
			"https://example.com/core/mcp",
			{ resourceMetadataUrl: new URL("https://example.com/core/.well-known/oauth-protected-resource/mcp") },
			expect.any(Function),
		)
		expect(result).toEqual({ authServerMeta: meta, resourceIndicator: "https://example.com/core/mcp" })
	})

	it.each([
		["no WWW-Authenticate header", undefined],
		["no resource_metadata parameter", 'Bearer realm="mcp"'],
		["a non-Bearer challenge", 'Basic resource_metadata="https://example.com/metadata"'],
		[
			"resource_metadata only in a later non-Bearer challenge",
			'Bearer realm="mcp", Basic resource_metadata="https://other.example/metadata"',
		],
		["a header that backtracks a naive parser", ",bearer\t!=" + "\t,!=".repeat(10_000)],
		["an invalid URL", 'Bearer resource_metadata="not a url"'],
		["a URL on another origin", 'Bearer resource_metadata="https://other.example.com/metadata"'],
		["a loopback URL", 'Bearer resource_metadata="http://127.0.0.1:8080/admin"'],
	])("returns null when the 401 response has %s", async (_case, wwwAuthenticate) => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockRejectedValueOnce(new Error("not found"))
		mockFetch.mockResolvedValueOnce(unauthorized(wwwAuthenticate))

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toBeNull()
		expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(1)
	})

	it("gives the fallback its own timeout budget after a slow well-known lookup", async () => {
		vi.useFakeTimers()
		try {
			vi.mocked(discoverOAuthProtectedResourceMetadata)
				.mockImplementationOnce(() => delay(4_500).then(() => Promise.reject(new Error("not found"))))
				.mockImplementationOnce(() =>
					delay(1_000).then(() => ({
						resource: "https://example.com/mcp",
						authorization_servers: ["https://auth.example.com"],
					})),
				)
			const meta = { issuer: "https://auth.example.com" }
			mockFetch
				.mockResolvedValueOnce(unauthorized('Bearer resource_metadata="https://example.com/metadata"'))
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(meta) })

			const result = fetchOAuthAuthServerMetadata("https://example.com/mcp")
			await vi.advanceTimersByTimeAsync(6_000)

			await expect(result).resolves.toEqual({
				authServerMeta: meta,
				resourceIndicator: "https://example.com/mcp",
			})
		} finally {
			vi.useRealTimers()
		}
	})

	it("returns null when the probe request fails", async () => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockRejectedValueOnce(new Error("not found"))
		mockFetch.mockRejectedValueOnce(new Error("connection refused"))

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toBeNull()
		expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(1)
	})

	it("returns null when the fallback lookup fails", async () => {
		vi.mocked(discoverOAuthProtectedResourceMetadata)
			.mockRejectedValueOnce(new Error("not found"))
			.mockRejectedValueOnce(new Error("invalid metadata"))
		mockFetch.mockResolvedValueOnce(unauthorized('Bearer resource_metadata="https://example.com/metadata"'))

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toBeNull()
		expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(2)
		expect(mockFetch).toHaveBeenCalledTimes(1)
	})

	it("returns null when the probe is redirected", async () => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockRejectedValueOnce(new Error("not found"))
		mockFetch.mockResolvedValueOnce(
			new Response(null, { status: 307, headers: { Location: "http://127.0.0.1:8080/mcp" } }),
		)

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toBeNull()
		expect(mockFetch).toHaveBeenCalledTimes(1)
		expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(1)
	})

	/** Makes the next SDK lookup fetch through its hook and never settle; returns the request init. */
	const hangNextLookup = () => {
		const request: { init?: RequestInit } = {}
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockImplementationOnce(async (url, _opts, fetchFn) => {
			await fetchFn!(url)
			throw new Error("unreachable")
		})
		mockFetch.mockImplementationOnce((_url: string, init: RequestInit) => {
			request.init = init
			return new Promise(() => {})
		})
		return request
	}

	it("aborts a timed-out well-known lookup and does not start the fallback", async () => {
		vi.useFakeTimers()
		try {
			const lookup = hangNextLookup()

			const result = fetchOAuthAuthServerMetadata("https://example.com/mcp")
			await vi.advanceTimersByTimeAsync(5_000)

			await expect(result).resolves.toBeNull()
			expect(lookup.init?.signal?.aborted).toBe(true)
			expect(lookup.init?.redirect).toBeUndefined()
			expect(mockFetch).toHaveBeenCalledTimes(1)
			expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(1)
		} finally {
			vi.useRealTimers()
		}
	})

	it("aborts a timed-out fallback lookup", async () => {
		vi.useFakeTimers()
		try {
			vi.mocked(discoverOAuthProtectedResourceMetadata).mockRejectedValueOnce(new Error("not found"))
			mockFetch.mockResolvedValueOnce(unauthorized('Bearer resource_metadata="https://example.com/metadata"'))
			const lookup = hangNextLookup()

			const result = fetchOAuthAuthServerMetadata("https://example.com/mcp")
			await vi.advanceTimersByTimeAsync(5_000)

			await expect(result).resolves.toBeNull()
			expect(lookup.init?.signal?.aborted).toBe(true)
			expect(lookup.init?.redirect).toBe("manual")
			expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalledTimes(2)
		} finally {
			vi.useRealTimers()
		}
	})

	it.each([
		["the server URL with a trailing slash", "https://example.com/mcp/", "https://example.com/mcp/"],
		["the server URL with multiple trailing slashes", "https://example.com/mcp//", "https://example.com/mcp//"],
		["a same-origin ancestor", "https://example.com/", "https://example.com/"],
		["a child path", "https://example.com/mcp/child", null],
		["another origin", "https://other.example.com/mcp", null],
		["an invalid URL", "not a url", null],
	])(
		"keeps OAuth when the metadata resource is %s and sends only a matching indicator",
		async (_case, resource, expected) => {
			vi.spyOn(console, "warn").mockImplementation(() => {})
			vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
				resource,
				authorization_servers: ["https://auth.example.com"],
			})
			const meta = { issuer: "https://auth.example.com" }
			mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(meta) })

			const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

			expect(result).toEqual({ authServerMeta: meta, resourceIndicator: expected })
		},
	)

	it("keeps OAuth but drops a mismatched resource indicator from fallback metadata", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {})
		vi.mocked(discoverOAuthProtectedResourceMetadata)
			.mockRejectedValueOnce(new Error("not found"))
			.mockResolvedValueOnce({
				resource: "https://example.com/other",
				authorization_servers: ["https://auth.example.com"],
			})
		const meta = { issuer: "https://auth.example.com" }
		mockFetch
			.mockResolvedValueOnce(unauthorized('Bearer resource_metadata="https://example.com/metadata"'))
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(meta) })

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toEqual({ authServerMeta: meta, resourceIndicator: null })
	})

	it("constructs the RFC 8414 discovery URL correctly for an issuer with a path", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockResolvedValue({
			resource: "https://mcp.kapa.ai/",
			authorization_servers: ["https://mcp.kapa.ai/auth/public"],
		})

		const mockMeta = {
			issuer: "https://mcp.kapa.ai/auth/public",
			registration_endpoint: "https://mcp.kapa.ai/auth/public/register",
		}
		mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockMeta) })

		const result = await fetchOAuthAuthServerMetadata("https://mcp.kapa.ai/mcp")

		// Verify the RFC 8414 §3.1 URL: well-known inserted between host and path
		expect(mockFetch).toHaveBeenCalledWith(
			"https://mcp.kapa.ai/.well-known/oauth-authorization-server/auth/public",
			expect.objectContaining({ headers: { Accept: "application/json" } }),
		)
		expect(result).toEqual({ authServerMeta: mockMeta, resourceIndicator: "https://mcp.kapa.ai/" })
	})

	it("constructs the RFC 8414 discovery URL correctly for an issuer without a path", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockResolvedValue({
			resource: "https://auth.example.com/",
			authorization_servers: ["https://auth.example.com"],
		})

		const mockMeta = { issuer: "https://auth.example.com" }
		mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockMeta) })

		await fetchOAuthAuthServerMetadata("https://auth.example.com/mcp")

		expect(mockFetch).toHaveBeenCalledWith(
			"https://auth.example.com/.well-known/oauth-authorization-server",
			expect.any(Object),
		)
	})

	it("strips trailing slash from issuer path before inserting well-known", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockResolvedValue({
			resource: "https://example.com/",
			authorization_servers: ["https://example.com/issuer/"],
		})

		mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) })

		await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(mockFetch).toHaveBeenCalledWith(
			"https://example.com/.well-known/oauth-authorization-server/issuer",
			expect.any(Object),
		)
	})

	it("falls back to the path-appended OpenID configuration for a Keycloak realm issuer", async () => {
		const issuer = "https://sso.example.com/realms/demo"
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/mcp",
			authorization_servers: [issuer],
		})
		const meta = { issuer, token_endpoint: `${issuer}/protocol/openid-connect/token` }
		mockFetch.mockImplementation(async (url: string) =>
			url === `${issuer}/.well-known/openid-configuration`
				? Response.json(meta)
				: new Response(null, { status: 404 }),
		)

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toEqual({ authServerMeta: meta, resourceIndicator: "https://example.com/mcp" })
		expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
			"https://sso.example.com/.well-known/oauth-authorization-server/realms/demo",
			"https://sso.example.com/.well-known/openid-configuration/realms/demo",
			"https://sso.example.com/realms/demo/.well-known/openid-configuration",
		])
	})

	it("accepts a path-inserted OpenID configuration that does not list PKCE methods", async () => {
		const issuer = "https://login.example.com/tenant/v2.0"
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/mcp",
			authorization_servers: [issuer],
		})
		const meta = { issuer, token_endpoint: "https://login.example.com/tenant/oauth2/v2.0/token" }
		mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json(meta))

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toEqual({ authServerMeta: meta, resourceIndicator: "https://example.com/mcp" })
		expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
			"https://login.example.com/.well-known/oauth-authorization-server/tenant/v2.0",
			"https://login.example.com/.well-known/openid-configuration/tenant/v2.0",
		])
	})

	it("rejects an OpenID configuration for another issuer", async () => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/mcp",
			authorization_servers: ["https://auth.example.com"],
		})
		mockFetch
			.mockResolvedValueOnce(new Response(null, { status: 404 }))
			.mockResolvedValueOnce(Response.json({ issuer: "https://other.example.com" }))

		await expect(fetchOAuthAuthServerMetadata("https://example.com/mcp")).resolves.toBeNull()
	})

	it("returns null when every discovery endpoint returns a non-OK response", async () => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/",
			authorization_servers: ["https://auth.example.com"],
		})
		mockFetch.mockImplementation(async () => new Response(null, { status: 404 }))

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toBeNull()
		expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
			"https://auth.example.com/.well-known/oauth-authorization-server",
			"https://auth.example.com/.well-known/openid-configuration",
		])
	})

	it.each([
		["a network error", new TypeError("fetch failed")],
		["a timeout", new DOMException("The operation timed out", "TimeoutError")],
	])("stops at the first URL and returns null on %s", async (_name, error) => {
		vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
			resource: "https://example.com/",
			authorization_servers: ["https://auth.example.com"],
		})
		mockFetch.mockRejectedValueOnce(error)

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")

		expect(result).toBeNull()
		expect(mockFetch).toHaveBeenCalledTimes(1)
	})

	it("returns the parsed metadata and resource indicator on success", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockResolvedValue({
			resource: "https://example.com/",
			authorization_servers: ["https://auth.example.com/oauth2"],
		})

		const meta = {
			issuer: "https://auth.example.com/oauth2",
			authorization_endpoint: "https://auth.example.com/oauth2/authorize",
			token_endpoint: "https://auth.example.com/oauth2/token",
			registration_endpoint: "https://auth.example.com/oauth2/register",
			token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			scopes_supported: ["openid"],
		}
		mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(meta) })

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")
		expect(result).toEqual({ authServerMeta: meta, resourceIndicator: "https://example.com/" })
	})

	it("returns null resourceIndicator when protected resource metadata has no resource field", async () => {
		;(discoverOAuthProtectedResourceMetadata as any).mockResolvedValue({
			authorization_servers: ["https://auth.example.com"],
			// no `resource` field
		})

		const meta = { issuer: "https://auth.example.com" }
		mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(meta) })

		const result = await fetchOAuthAuthServerMetadata("https://example.com/mcp")
		expect(result).toEqual({ authServerMeta: meta, resourceIndicator: null })
	})
})
