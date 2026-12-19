import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
// Mock vscode
vi.mock("vscode", () => ({
    window: {
        showInformationMessage: vi.fn(),
    },
    env: {
        openExternal: vi.fn().mockResolvedValue(true),
    },
    Uri: {
        parse: vi.fn((url) => ({ toString: () => url })),
    },
}));
// Mock callbackServer
vi.mock("../utils/callbackServer", () => ({
    startCallbackServer: vi.fn(),
    stopCallbackServer: vi.fn().mockResolvedValue(undefined),
}));
// Mock fetch for auth discovery so tests don't make real network calls
const mockFetch = vi.fn();
const originalFetch = global.fetch;
global.fetch = mockFetch;
// Mock SDK auth discovery functions
vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({
    discoverOAuthProtectedResourceMetadata: vi.fn().mockResolvedValue({
        resource: "https://example.com/",
        authorization_servers: ["https://auth.example.com"],
    }),
}));
// Default auth metadata with "none" auth method. Shared with beforeEach so the
// default can be restored after queued one-time responses are reset.
const defaultAuthServerFetch = () => ({
    ok: true,
    json: () => Promise.resolve({
        issuer: "https://auth.example.com",
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        registration_endpoint: "https://auth.example.com/register",
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
        grant_types_supported: ["authorization_code", "refresh_token"],
    }),
});
mockFetch.mockImplementation(defaultAuthServerFetch);
import { McpOAuthClientProvider } from "../McpOAuthClientProvider";
import { getMcpOAuthStorageKey } from "../SecretStorageService";
import { startCallbackServer, stopCallbackServer } from "../utils/callbackServer";
import { discoverOAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/client/auth.js";
import * as vscode from "vscode";
function createMockSecretStorage() {
    const store = new Map();
    const key = getMcpOAuthStorageKey;
    // The storage double supplies getOAuthData, saveOAuthData, deleteOAuthData, and pendingRefreshes.
    return {
        pendingRefreshes: new Map(),
        getOAuthData: vi.fn(async (url, clientId) => {
            const raw = store.get(key(url, clientId));
            return raw ? JSON.parse(raw) : undefined;
        }),
        saveOAuthData: vi.fn(async (url, data, clientId) => {
            store.set(key(url, clientId), JSON.stringify(data));
        }),
        deleteOAuthData: vi.fn(async (url, clientId) => {
            store.delete(key(url, clientId));
        }),
    };
}
function mockOAuthDiscovery(resource = "") {
    vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource,
        authorization_servers: ["https://auth.example.com"],
    });
    mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
            issuer: "https://auth.example.com",
            authorization_endpoint: "https://auth.example.com/authorize",
            token_endpoint: "https://auth.example.com/token",
            token_endpoint_auth_methods_supported: ["none"],
            grant_types_supported: ["authorization_code", "refresh_token"],
        }),
    });
}
function setupCallbackServerMock(code = "test-auth-code", state) {
    const mockServer = { close: vi.fn((cb) => cb()) };
    const resultPromise = Promise.resolve({ code, state });
    startCallbackServer.mockResolvedValue({
        server: mockServer,
        port: 12345,
        result: resultPromise,
        cancel: vi.fn(),
    });
    return { mockServer, resultPromise };
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}
/** Waits one macrotask so every pending promise reaction runs. */
function flushPromises() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}
/** Runs a scenario and returns every unhandled rejection Node reports for it. */
async function collectUnhandledRejections(run) {
    const unhandled = [];
    const onUnhandledRejection = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandledRejection);
    try {
        await run();
        // Node reports an unhandled rejection only after the microtask queue drains.
        await flushPromises();
    }
    finally {
        process.off("unhandledRejection", onUnhandledRejection);
    }
    return unhandled;
}
/** Queues callback listeners whose results each test settles explicitly. Listener ports start at 12345. */
function mockCallbackListeners(count) {
    return Array.from({ length: count }, (_, index) => {
        const listener = {
            // The provider only passes the server back to stopCallbackServer(), which is mocked.
            server: { close: vi.fn((cb) => cb()) },
            port: 12345 + index,
            result: deferred(),
            cancel: vi.fn(),
        };
        vi.mocked(startCallbackServer).mockResolvedValueOnce({
            server: listener.server,
            port: listener.port,
            result: listener.result.promise,
            cancel: listener.cancel,
        });
        return listener;
    });
}
/** A static client without a redirect URI starts its callback listener in create(). */
function createStaticProvider() {
    return McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, {
        clientId: "registered-client",
    });
}
describe("McpOAuthClientProvider", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // clearAllMocks() keeps queued one-time listeners. Reset them so a failed test cannot leak them.
        vi.mocked(startCallbackServer).mockReset();
        vi.mocked(stopCallbackServer).mockReset().mockResolvedValue(undefined);
        // Same for queued one-time fetch responses.
        mockFetch.mockReset();
        mockFetch.mockImplementation(defaultAuthServerFetch);
        McpOAuthClientProvider.clearNonOAuthCache();
    });
    afterAll(() => {
        global.fetch = originalFetch;
    });
    it.each(["none", "client_secret_post", "client_secret_basic"])("uses %s for exchange and refresh", async (method) => {
        const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
        await provider.saveClientInformation({
            client_id: "client: +&",
            client_secret: "secret: +&",
            token_endpoint_auth_method: method,
            redirect_uris: [],
        });
        await provider.saveCodeVerifier("verifier");
        for (const grant of ["exchange", "refresh"]) {
            mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fresh", refresh_token: "refresh", token_type: "Bearer" })));
            if (grant === "exchange")
                await provider.exchangeCodeForTokens("code");
            else
                await provider.refreshAccessToken("refresh");
            const request = mockFetch.mock.calls.at(-1)?.[1];
            const body = new URLSearchParams(String(request.body));
            expect(body.get("client_secret")).toBe(method === "client_secret_post" ? "secret: +&" : null);
            expect(new Headers(request.headers).get("Authorization")).toBe(method === "client_secret_basic"
                ? `Basic ${Buffer.from("client%3A+%2B%26:secret%3A+%2B%26").toString("base64")}`
                : null);
        }
        await provider.close();
    });
    it.each(["client_secret_post", "client_secret_basic"])("uses discovered %s when the registration omits a method", async (method) => {
        mockFetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                ...(await defaultAuthServerFetch().json()),
                token_endpoint_auth_methods_supported: [method],
            }),
        });
        const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
        await provider.saveClientInformation({ client_id: "client", client_secret: "secret", redirect_uris: [] });
        const registration = provider["_clientInfo"];
        if (!registration)
            throw new Error("Expected a client registration");
        delete registration.token_endpoint_auth_method;
        await provider.saveCodeVerifier("verifier");
        mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer" })));
        await provider.exchangeCodeForTokens("code");
        const request = mockFetch.mock.calls.at(-1)?.[1];
        expect(new URLSearchParams(String(request.body)).get("client_secret")).toBe(method === "client_secret_post" ? "secret" : null);
        expect(new Headers(request.headers).has("Authorization")).toBe(method === "client_secret_basic");
        await provider.close();
    });
    it.each(["http://remote.example/register", "https://auth.example.com/register"])("checks registration transport for %s", async (endpoint) => {
        setupCallbackServerMock();
        const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
        const metadata = provider["_authServerMeta"];
        if (!metadata)
            throw new Error("Expected authorization server metadata");
        metadata.registration_endpoint = endpoint;
        mockFetch.mockClear();
        mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ client_id: "registered", redirect_uris: [] })));
        if (endpoint.startsWith("http:")) {
            await expect(provider.registerClientIfNeeded()).rejects.toThrow();
            expect(mockFetch).not.toHaveBeenCalled();
        }
        else {
            await provider.registerClientIfNeeded();
            expect(mockFetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: "manual" }));
        }
        await provider.close();
    });
    describe("static negative cache", () => {
        it("isKnownNonOAuth returns false for unknown servers", () => {
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://unknown.com/mcp")).toBe(false);
        });
        it("markNonOAuth makes isKnownNonOAuth return true", () => {
            McpOAuthClientProvider.markNonOAuth("https://example.com/mcp");
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://example.com/mcp")).toBe(true);
        });
        it("clearNonOAuthCache(url) clears a specific entry", () => {
            McpOAuthClientProvider.markNonOAuth("https://a.com/mcp");
            McpOAuthClientProvider.markNonOAuth("https://b.com/mcp");
            McpOAuthClientProvider.clearNonOAuthCache("https://a.com/mcp");
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://a.com/mcp")).toBe(false);
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://b.com/mcp")).toBe(true);
        });
        it("clearNonOAuthCache() with no arg clears all entries", () => {
            McpOAuthClientProvider.markNonOAuth("https://a.com/mcp");
            McpOAuthClientProvider.markNonOAuth("https://b.com/mcp");
            McpOAuthClientProvider.clearNonOAuthCache();
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://a.com/mcp")).toBe(false);
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://b.com/mcp")).toBe(false);
        });
        it("entries expire after the TTL", () => {
            const realNow = Date.now();
            McpOAuthClientProvider.markNonOAuth("https://example.com/mcp");
            // Advance time past the 30-minute TTL
            const spy = vi.spyOn(Date, "now").mockReturnValue(realNow + 31 * 60 * 1000);
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://example.com/mcp")).toBe(false);
            spy.mockRestore();
        });
    });
    describe("create", () => {
        it("should return a provider without starting a callback server", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            expect(startCallbackServer).not.toHaveBeenCalled();
            expect(provider.redirectUrl).toBe("http://127.0.0.1:0/callback");
            await provider.close();
        });
        it("should skip discovery when skipDiscovery option is true", async () => {
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage, undefined, {
                skipDiscovery: true,
            });
            expect(discoverOAuthProtectedResourceMetadata).not.toHaveBeenCalled();
            expect(provider.hasMetadata).toBe(false);
        });
        it("should have hasMetadata true when discovery succeeds", async () => {
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            expect(discoverOAuthProtectedResourceMetadata).toHaveBeenCalled();
            expect(provider.hasMetadata).toBe(true);
        });
        it("should cache server as non-OAuth when discovery fails", async () => {
            // Use mockImplementationOnce to override just this call
            ;
            discoverOAuthProtectedResourceMetadata.mockImplementationOnce(() => {
                throw new Error("not found");
            });
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://no-oauth.example.com/mcp", secretStorage);
            expect(provider.hasMetadata).toBe(false);
            expect(McpOAuthClientProvider.isKnownNonOAuth("https://no-oauth.example.com/mcp")).toBe(true);
        });
        it.each([
            ["http://localhost:33418/callback", "localhost"],
            ["http://127.0.0.1:33418/callback", "127.0.0.1"],
        ])("should initialize a static client with configured scopes and callback %s", async (redirectUri, callbackHost) => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, {
                clientId: "registered-client",
                scope: "openid  profile offline_access",
                redirectUri,
                resource: false,
            });
            expect(await provider.clientInformation()).toMatchObject({
                client_id: "registered-client",
                redirect_uris: [redirectUri],
                token_endpoint_auth_method: "none",
            });
            expect(provider.redirectUrl).toBe(redirectUri);
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize?client_id=registered-client"));
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.get("scope")).toBe("openid profile offline_access");
            expect(startCallbackServer).toHaveBeenCalledWith(33418, expect.any(String), callbackHost, "/callback");
            await provider.close();
        });
        it("should listen on the configured callback path for a static client", async () => {
            setupCallbackServerMock();
            const redirectUri = "http://127.0.0.1:19876/mcp/oauth/callback";
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client", redirectUri });
            expect(provider.redirectUrl).toBe(redirectUri);
            expect(await provider.clientInformation()).toMatchObject({ redirect_uris: [redirectUri] });
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize"));
            expect(startCallbackServer).toHaveBeenCalledWith(19876, expect.any(String), "127.0.0.1", "/mcp/oauth/callback");
            await provider.close();
        });
        it.each([
            ["https://example.com:33418/callback", "must use a loopback host"],
            ["http://example.com:33418/callback", "must use a loopback host"],
            ["https://localhost:33418/callback", "must use HTTP on a loopback host"],
            ["http://localhost:33418/", "must specify a callback path"],
            ["http://localhost:33418/callback?x=1", "must not contain credentials, a query, or a fragment"],
            ["http://localhost:33418/callback#fragment", "must not contain credentials, a query, or a fragment"],
            ["http://u:p@localhost:33418/callback", "must not contain credentials, a query, or a fragment"],
            ["http://localhost/callback", "must specify a valid port"],
        ])("should reject configured callback %s", async (redirectUri, expectedError) => {
            await expect(McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, {
                clientId: "registered-client",
                redirectUri,
            })).rejects.toThrow(expectedError);
        });
    });
    describe("redirectUrl (pre-server-start)", () => {
        it("should return 127.0.0.1:0 before the callback server is started", async () => {
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            // Port 0 is intentional: the server starts lazily in _ensureCallbackServer().
            // A cached client returns early from registerClientIfNeeded() without DCR, so
            // port 0 IS what the SDK puts into the authorization URL at this point. The
            // fix lives in redirectToAuthorization(), which starts the listener first and
            // then overrides redirect_uri with the active port before the URL is stored.
            expect(provider.redirectUrl).toBe("http://127.0.0.1:0/callback");
        });
    });
    describe("redirectToAuthorization redirect_uri", () => {
        /** Builds an authorization URL exactly like the SDK does before the listener starts. */
        function sdkAuthorizationUrl() {
            return new URL("https://auth.example.com/authorize?client_id=abc&code_challenge=xyz&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A0%2Fcallback");
        }
        it("overrides redirect_uri with the active listener port for a fresh client", async () => {
            mockOAuthDiscovery();
            mockCallbackListeners(1);
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const url = sdkAuthorizationUrl();
            await provider.redirectToAuthorization(url);
            expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:12345/callback");
            // The SDK-generated parameters survive the override.
            expect(url.searchParams.get("client_id")).toBe("abc");
            expect(url.searchParams.get("code_challenge")).toBe("xyz");
            await provider.close();
        });
        it("covers the cached-client path that returns early from registerClientIfNeeded", async () => {
            mockOAuthDiscovery();
            const secretStorage = createMockSecretStorage();
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "stale", token_type: "Bearer" },
                expires_at: Date.now() + 60 * 60 * 1000,
                issuer: "https://auth.example.com",
                client_info: {
                    client_id: "cached-client",
                    redirect_uris: ["http://127.0.0.1:9999/callback"],
                },
            });
            mockCallbackListeners(1);
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            // The cached early-return path must also start the listener, so both the
            // stored client info and the authorization URL carry the active port.
            await provider.registerClientIfNeeded();
            expect(await provider.clientInformation()).toMatchObject({
                redirect_uris: ["http://127.0.0.1:12345/callback"],
            });
            const url = sdkAuthorizationUrl();
            await provider.redirectToAuthorization(url);
            expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:12345/callback");
            await provider.close();
        });
        it("carries the replacement listener's port on a later 401", async () => {
            mockOAuthDiscovery();
            const listeners = mockCallbackListeners(2);
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const firstUrl = sdkAuthorizationUrl();
            await provider.redirectToAuthorization(firstUrl);
            expect(firstUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:12345/callback");
            // The first listener dies (for example a callback timeout). A later 401
            // starts a replacement listener, and the new URL must carry ITS port.
            listeners[0].result.reject(new Error("Callback timeout"));
            await flushPromises();
            const secondUrl = sdkAuthorizationUrl();
            await provider.redirectToAuthorization(secondUrl);
            expect(secondUrl.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:12346/callback");
            await provider.close();
        });
        it("still sends a real port when a failed token refresh forces full re-auth", async () => {
            mockOAuthDiscovery();
            // The refresh exchange is rejected by the server.
            mockFetch.mockResolvedValueOnce({
                ok: false,
                status: 400,
                text: () => Promise.resolve('{"error":"invalid_grant"}'),
            });
            const secretStorage = createMockSecretStorage();
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired", refresh_token: "dead-refresh", token_type: "Bearer" },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            });
            mockCallbackListeners(1);
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            // The failed refresh clears the stale data; the next sign-in is a full flow.
            expect(await provider.tokens()).toBeUndefined();
            expect(mockFetch).toHaveBeenLastCalledWith(expect.stringContaining("/token"), expect.objectContaining({ body: expect.stringContaining("grant_type=refresh_token") }));
            expect(secretStorage.deleteOAuthData).toHaveBeenCalled();
            const url = sdkAuthorizationUrl();
            await provider.redirectToAuthorization(url);
            expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:12345/callback");
            await provider.close();
        });
    });
    describe("clientMetadata", () => {
        it("should return correct metadata with redirect URI", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const metadata = provider.clientMetadata;
            expect(metadata.client_name).toBe("Roo Code");
            expect(metadata.redirect_uris).toEqual(["http://127.0.0.1:0/callback"]);
            expect(metadata.grant_types).toEqual(["authorization_code", "refresh_token"]);
            expect(metadata.response_types).toContain("code");
            expect(metadata.token_endpoint_auth_method).toBe("none");
            expect(metadata).toMatchObject({ application_type: "native" });
            await provider.close();
        });
        it("should default to authorization code when server grant metadata is omitted", async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    token_endpoint_auth_methods_supported: ["none"],
                }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            expect(provider.clientMetadata.grant_types).toEqual(["authorization_code"]);
            await provider.close();
        });
        it("should use server name as client_name when provided", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), "figma");
            expect(provider.clientMetadata.client_name).toBe("figma");
            await provider.close();
        });
        it("should exclude jwt-bearer from advertised grant types", async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: [
                        "authorization_code",
                        "refresh_token",
                        "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    ],
                }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            expect(provider.clientMetadata.grant_types).toEqual(["authorization_code", "refresh_token"]);
            await provider.close();
        });
        it("should exclude unknown advertised grant types", async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code", "urn:example:grant-type:foo"],
                }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            expect(provider.clientMetadata.grant_types).toEqual(["authorization_code"]);
            await provider.close();
        });
        it("should reject registration metadata when authorization code is unsupported", async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["refresh_token"],
                }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            expect(() => provider.clientMetadata).toThrow("authorization_code");
            await provider.close();
        });
    });
    describe("clientInformation / saveClientInformation", () => {
        it("should return undefined initially", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            expect(await provider.clientInformation()).toBeUndefined();
            await provider.close();
        });
        it("should return saved client info", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const info = {
                client_id: "test-id",
                client_secret: "test-secret",
                redirect_uris: ["http://localhost:12345/callback"],
            };
            await provider.saveClientInformation(info);
            const result = await provider.clientInformation();
            expect(result).toEqual(info);
            await provider.close();
        });
    });
    describe("tokens / saveTokens", () => {
        it("should return undefined when no tokens stored", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            expect(await provider.tokens()).toBeUndefined();
            await provider.close();
        });
        it("should store and return tokens", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            const tokens = {
                access_token: "test-token",
                token_type: "Bearer",
                expires_in: 3600,
            };
            await provider.saveTokens(tokens);
            const result = await provider.tokens();
            expect(result).toEqual(tokens);
            await provider.close();
        });
        it.each([
            ["a different issuer", "https://evil.example.com"],
            ["no issuer (saved by an older version)", undefined],
        ])("keeps stored data and does not refresh when stored data has %s", async (_label, issuer) => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            mockFetch.mockClear(); // discard discovery calls made by create()
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired-access", refresh_token: "valid-refresh", token_type: "Bearer" },
                expires_at: Date.now() - 1000,
                ...(issuer ? { issuer } : {}),
            });
            expect(await provider.tokens()).toBeUndefined();
            expect(mockFetch).not.toHaveBeenCalled();
            expect(await secretStorage.getOAuthData("https://example.com/mcp")).toBeDefined();
        });
        it("should refresh tokens when access token is expired but refresh token exists", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            const initialTokens = {
                access_token: "expired-access",
                refresh_token: "valid-refresh",
                token_type: "Bearer",
            };
            const refreshedTokens = {
                access_token: "new-access",
                token_type: "Bearer",
                expires_in: 3600,
            };
            await provider.saveClientInformation({ client_id: "id", redirect_uris: [] });
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: initialTokens,
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
            });
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve(refreshedTokens),
            });
            const result = await provider.tokens();
            // Invariant: McpOAuthRefreshToken.NoLeak. The SDK never receives the refresh token.
            expect(result).toEqual(refreshedTokens);
            expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining("/token"), expect.objectContaining({
                body: expect.stringContaining("grant_type=refresh_token"),
            }));
            expect((await secretStorage.getOAuthData("https://example.com/mcp"))?.tokens.refresh_token).toBe("valid-refresh");
            await provider.close();
        });
        it.each(["open", "closed"])("saves a rotated token with the callback %s", async (listener) => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await provider.saveClientInformation({ client_id: "id", redirect_uris: [] });
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: {
                    access_token: "expired-access",
                    refresh_token: "old-refresh",
                    token_type: "Bearer",
                },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
            });
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    access_token: "new-access",
                    refresh_token: "new-refresh",
                    token_type: "Bearer",
                    expires_in: 3600,
                }),
            });
            if (listener === "closed")
                await provider.close();
            const result = await provider.tokens();
            expect(result?.access_token).toBe("new-access");
            expect(result).not.toHaveProperty("refresh_token");
            expect((await secretStorage.getOAuthData("https://example.com/mcp"))?.tokens.refresh_token).toBe("new-refresh");
            await provider.close();
        });
        it("should restore an SDK resource for refresh after creating a new provider", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            const clientId = "registered-client";
            const resource = "https://api.example.com/";
            mockOAuthDiscovery();
            const initialProvider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, {
                clientId,
            });
            await initialProvider.redirectToAuthorization(new URL(`https://auth.example.com/authorize?client_id=${clientId}&resource=${encodeURIComponent(resource)}`));
            await initialProvider.saveTokens({
                access_token: "expired-access",
                refresh_token: "valid-refresh",
                token_type: "Bearer",
                expires_in: -1,
            });
            await initialProvider.close();
            mockOAuthDiscovery();
            const restartedProvider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, {
                clientId,
            });
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 }),
            });
            await restartedProvider.tokens();
            const refreshCall = mockFetch.mock.calls.at(-1);
            const refreshBody = new URLSearchParams(refreshCall?.[1]?.body);
            expect(refreshBody.get("grant_type")).toBe("refresh_token");
            expect(refreshBody.get("resource")).toBe(resource);
            await restartedProvider.close();
        });
        it("should prefer a discovered resource over a stored resource after restart", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            const clientId = "registered-client";
            const discoveredResource = "https://example.com/mcp";
            await secretStorage.saveOAuthData(serverUrl, {
                tokens: {
                    access_token: "expired-access",
                    refresh_token: "valid-refresh",
                    token_type: "Bearer",
                },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
                resource_indicator: "https://stored.example.com/",
            }, clientId);
            mockOAuthDiscovery(discoveredResource);
            const provider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, { clientId });
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 }),
            });
            await provider.tokens();
            const refreshCall = mockFetch.mock.calls.at(-1);
            const refreshBody = new URLSearchParams(refreshCall?.[1]?.body);
            expect(refreshBody.get("resource")).toBe(discoveredResource);
            await provider.close();
        });
        it("should prefer an explicit resource over a stored resource after restart", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            const clientId = "registered-client";
            const explicitResource = "https://configured.example.com/";
            await secretStorage.saveOAuthData(serverUrl, {
                tokens: {
                    access_token: "expired-access",
                    refresh_token: "valid-refresh",
                    token_type: "Bearer",
                },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
                resource_indicator: "https://stored.example.com/",
            }, clientId);
            mockOAuthDiscovery("https://example.com/mcp");
            const provider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, {
                clientId,
                resource: explicitResource,
            });
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 }),
            });
            await provider.tokens();
            const refreshCall = mockFetch.mock.calls.at(-1);
            const refreshBody = new URLSearchParams(refreshCall?.[1]?.body);
            expect(refreshBody.get("resource")).toBe(explicitResource);
            await provider.close();
        });
        it("should not restore a stored resource when resource is disabled", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            const clientId = "registered-client";
            await secretStorage.saveOAuthData(serverUrl, {
                tokens: {
                    access_token: "expired-access",
                    refresh_token: "valid-refresh",
                    token_type: "Bearer",
                },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
                resource_indicator: "https://stored.example.com/",
            }, clientId);
            mockOAuthDiscovery();
            const provider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, {
                clientId,
                resource: false,
            });
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 }),
            });
            await provider.tokens();
            const refreshCall = mockFetch.mock.calls.at(-1);
            const refreshBody = new URLSearchParams(refreshCall?.[1]?.body);
            expect(refreshBody.has("resource")).toBe(false);
            await provider.close();
        });
        it("should not restore a stored resource from a different issuer", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            const clientId = "registered-client";
            await secretStorage.saveOAuthData(serverUrl, {
                tokens: {
                    access_token: "expired-access",
                    refresh_token: "valid-refresh",
                    token_type: "Bearer",
                },
                expires_at: Date.now() - 1000,
                issuer: "https://other.example.com",
                resource_indicator: "https://stored.example.com/",
            }, clientId);
            mockOAuthDiscovery();
            const provider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, { clientId });
            mockFetch.mockClear();
            expect(await provider.tokens()).toBeUndefined();
            expect(mockFetch).not.toHaveBeenCalled();
            expect(await secretStorage.getOAuthData(serverUrl, clientId)).toBeDefined();
        });
        it("does not give the SDK the refresh token of a current access token", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await provider.saveTokens({
                access_token: "current",
                refresh_token: "secret",
                token_type: "Bearer",
                expires_in: 3600,
            });
            expect(await provider.tokens()).toEqual({ access_token: "current", token_type: "Bearer", expires_in: 3600 });
            expect((await secretStorage.getOAuthData("https://example.com/mcp"))?.tokens.refresh_token).toBe("secret");
            await provider.close();
        });
        // Invariant: McpOAuthRefreshToken.NoLostCredential.
        it.each([
            ["discovery is not available", true, undefined],
            ["the token endpoint returns HTTP 500", false, { ok: false, status: 500, text: async () => "unavailable" }],
            ["the network fails", false, new Error("offline")],
        ])("keeps the stored data when %s", async (_label, skipDiscovery, outcome) => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage, undefined, {
                skipDiscovery,
            });
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired", refresh_token: "usable", token_type: "Bearer" },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            });
            if (outcome instanceof Error)
                mockFetch.mockRejectedValueOnce(outcome);
            else if (outcome)
                mockFetch.mockResolvedValueOnce(outcome);
            expect(await provider.tokens()).toBeUndefined();
            expect(secretStorage.deleteOAuthData).not.toHaveBeenCalled();
            await provider.close();
        });
        // Invariant: McpOAuthRefreshToken.ExactRejection. Only a parsed HTTP 400 invalid_grant deletes data.
        it.each([
            [400, '{"error":"invalid_grant"}', true, undefined],
            [400, '{"error":"invalid_grant"}', true, "static-client"],
            [500, '{"error":"invalid_grant"}', false, undefined],
            [400, '{"error":"server_error","error_description":"invalid_grant"}', false, undefined],
            [400, "invalid_grant", false, undefined],
        ])("checks refresh rejection status %s and body %s (deletes %s, client %s)", async (status, body, rejected, clientId) => {
            const storage = createMockSecretStorage();
            if (clientId) {
                setupCallbackServerMock();
                mockOAuthDiscovery();
            }
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage, undefined, {
                clientId,
            });
            await storage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: 0,
                issuer: "https://auth.example.com",
                client_info: { client_id: clientId ?? "registered", redirect_uris: [] },
            }, clientId);
            mockFetch.mockResolvedValueOnce({ ok: false, status, text: async () => body });
            expect(await provider.tokens()).toBeUndefined();
            expect(vi.mocked(storage.deleteOAuthData).mock.calls.map(([, deletedClientId]) => deletedClientId)).toEqual(rejected ? [clientId] : []);
            await provider.close();
        });
        it.each([
            ["the stored token", "current", "fresh"],
            ["a token that a later save replaced", "older", undefined],
        ])("refreshes after the server rejects %s", async (_label, rejected, expected) => {
            const storage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            await storage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "current", refresh_token: "old", token_type: "Bearer" },
                expires_at: Date.now() + 3_600_000,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            });
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer" })));
            expect((await provider.refreshRejectedAccessToken(rejected))?.access_token).toBe(expected);
            expect(mockFetch).toHaveBeenCalledTimes(expected ? 1 : 0);
            expect((await storage.getOAuthData("https://example.com/mcp"))?.tokens.access_token).toBe(expected ?? "current");
            await provider.close();
        });
        // Invariant: McpOAuthRefreshSave.FreshSave. A pending refresh cannot restore deleted or newer data.
        it.each(["close", "delete", "replace", "accept"])("guards a refresh after %s", async (action) => {
            const storage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            const data = {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: 0,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            };
            await storage.saveOAuthData("https://example.com/mcp", data);
            const response = deferred();
            mockFetch.mockReturnValueOnce(response.promise);
            const refreshing = provider.tokens();
            await vi.waitFor(() => expect(mockFetch).toHaveBeenLastCalledWith("https://auth.example.com/token", expect.objectContaining({ method: "POST" })));
            if (action === "close")
                await provider.close();
            if (action === "delete")
                await storage.deleteOAuthData("https://example.com/mcp");
            if (action === "replace")
                await storage.saveOAuthData("https://example.com/mcp", {
                    ...data,
                    tokens: { ...data.tokens, access_token: "newer", refresh_token: "newer" },
                });
            vi.mocked(storage.saveOAuthData).mockClear();
            response.resolve(new Response(JSON.stringify({ access_token: "refreshed", token_type: "Bearer" })));
            await refreshing;
            expect(vi.mocked(storage.saveOAuthData).mock.calls.length).toBe(action === "accept" || action === "close" ? 1 : 0);
            await provider.close();
        });
        // Invariant: SharedRefresh. Both providers receive the same rotation result.
        it.each([false, true])("shares a rotating refresh across providers, reverse order %s", async (reverse) => {
            const storage = createMockSecretStorage();
            const providers = await Promise.all([0, 1].map(() => McpOAuthClientProvider.create("https://example.com/mcp", storage)));
            const data = {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: 0,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            };
            await storage.saveOAuthData("https://example.com/mcp", data);
            mockFetch.mockClear();
            const response = deferred();
            mockFetch.mockReturnValueOnce(response.promise);
            const results = (reverse ? [...providers].reverse() : providers).map((provider) => provider.tokens());
            await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
            response.resolve(new Response(JSON.stringify({ access_token: "fresh", refresh_token: "rotated", token_type: "Bearer" })));
            expect(await Promise.all(results)).toEqual([
                expect.objectContaining({ access_token: "fresh" }),
                expect.objectContaining({ access_token: "fresh" }),
            ]);
            expect(mockFetch).toHaveBeenCalledTimes(1);
            expect((await storage.getOAuthData("https://example.com/mcp"))?.tokens.refresh_token).toBe("rotated");
            await Promise.all(providers.map((provider) => provider.close()));
        });
        // Invariants: SharedRefresh and SettledResult. Every caller handles the shared result.
        it.each([true, false].flatMap((sameProvider) => ["ok", "retry", "rejected"].map((outcome) => ({ sameProvider, outcome }))))("shares $outcome and permits a later retry, same provider $sameProvider", async ({ sameProvider, outcome }) => {
            const storage = createMockSecretStorage();
            const first = await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            const second = sameProvider
                ? first
                : await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            const data = {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: 0,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            };
            await storage.saveOAuthData("https://example.com/mcp", data);
            mockFetch.mockClear();
            const response = deferred();
            mockFetch.mockReturnValueOnce(response.promise);
            const calls = Promise.allSettled([first.tokens(), second.tokens()]);
            await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
            response.resolve(outcome === "ok"
                ? new Response(JSON.stringify({
                    access_token: "fresh",
                    refresh_token: "rotated",
                    token_type: "Bearer",
                    expires_in: 3600,
                }))
                : new Response(JSON.stringify({ error: outcome === "rejected" ? "invalid_grant" : "server_error" }), { status: outcome === "rejected" ? 400 : 500 }));
            expect(await calls).toEqual([0, 1].map(() => ({
                status: "fulfilled",
                value: outcome === "ok" ? expect.objectContaining({ access_token: "fresh" }) : undefined,
            })));
            const saved = await storage.getOAuthData("https://example.com/mcp");
            if (outcome === "rejected")
                expect(saved).toBeUndefined();
            else
                expect(saved?.tokens.refresh_token).toBe(outcome === "ok" ? "rotated" : "old");
            await storage.saveOAuthData("https://example.com/mcp", data);
            mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "retry-result", token_type: "Bearer", expires_in: 3600 })));
            expect(await second.tokens()).toMatchObject({ access_token: "retry-result" });
            expect(mockFetch).toHaveBeenCalledTimes(2);
            await Promise.all([first.close(), second.close()]);
        });
        // Invariant: CurrentCredentialResult. A newer stored token has its own pending request.
        it("refreshes a replacement credential while the old refresh is pending", async () => {
            const storage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            const data = {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: 0,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            };
            await storage.saveOAuthData("https://example.com/mcp", data);
            mockFetch.mockClear();
            const oldResponse = deferred();
            mockFetch.mockReturnValueOnce(oldResponse.promise);
            const oldCall = provider.tokens();
            await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
            await storage.saveOAuthData("https://example.com/mcp", {
                ...data,
                tokens: { ...data.tokens, refresh_token: "replacement" },
            });
            mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({
                access_token: "replacement-result",
                refresh_token: "rotated",
                token_type: "Bearer",
                expires_in: 3600,
            })));
            const readsBeforeReplacement = vi.mocked(storage.getOAuthData).mock.calls.length;
            const replacementCall = provider.tokens();
            // Wait for the storage read before releasing the older response.
            await vi.waitFor(() => expect(vi.mocked(storage.getOAuthData).mock.calls.length).toBeGreaterThan(readsBeforeReplacement));
            oldResponse.resolve(new Response(JSON.stringify({ access_token: "stale", token_type: "Bearer" })));
            expect(await replacementCall).toMatchObject({ access_token: "replacement-result" });
            expect(await oldCall).toBeUndefined();
            expect(mockFetch).toHaveBeenCalledTimes(2);
            expect((await storage.getOAuthData("https://example.com/mcp"))?.tokens.refresh_token).toBe("rotated");
            await provider.close();
        });
        // Invariant: BoundRegistration. A refresh uses and saves one complete registration.
        it("uses the registration saved with the refresh token", async () => {
            const storage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            const registration = {
                client_id: "old-id",
                client_secret: "old-secret",
                token_endpoint_auth_method: "client_secret_post",
                redirect_uris: [],
            };
            await provider.saveClientInformation({ ...registration, client_id: "new-id", client_secret: "new-secret" });
            await storage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: 0,
                issuer: "https://auth.example.com",
                client_info: registration,
            });
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer" })));
            await provider.tokens();
            const body = new URLSearchParams(mockFetch.mock.calls[0][1].body);
            expect(body.get("client_id")).toBe("old-id");
            expect(body.get("client_secret")).toBe("old-secret");
            expect((await storage.getOAuthData("https://example.com/mcp"))?.client_info).toEqual(registration);
            await provider.close();
        });
        // Invariants: BoundEndpoint and AvailableEndpoint. Accept advertised HTTPS or loopback HTTP endpoints.
        it.each([
            ["https://auth.example.com/token", true],
            ["http://auth.example.com/token", false],
            ["https://other.example.com/token", true],
            ["https://auth.example.com:444/token", true],
            ["http://localhost:8080/token", true],
            ["http://127.0.0.1:8080/token", true],
            ["http://[::1]:8080/token", true],
            ["http://localhost.evil.example/token", false],
            ["https://user:secret@auth.example.com/token", false],
            ["file:///tmp/token", false],
        ].flatMap(([endpoint, accepted]) => ["refresh", "exchange"].map((request) => ({
            endpoint: String(endpoint),
            accepted: Boolean(accepted),
            request,
        }))))("guards $request endpoint $endpoint", async ({ endpoint, accepted, request }) => {
            const storage = createMockSecretStorage();
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage, undefined, {
                clientId: "static",
            });
            await storage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired", refresh_token: "secret", token_type: "Bearer" },
                expires_at: 0,
            }, "static");
            const metadata = provider["_authServerMeta"];
            if (!metadata)
                throw new Error("Missing discovery metadata");
            metadata.token_endpoint = endpoint;
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer" })));
            provider["_codeVerifier"] = "verifier";
            const refresh = request === "refresh" ? provider.refreshAccessToken("secret") : provider.exchangeCodeForTokens("code");
            if (accepted)
                await refresh;
            else
                await expect(refresh).rejects.toThrow("Unsafe OAuth endpoint");
            expect(mockFetch.mock.calls.length).toBe(accepted ? 1 : 0);
            if (accepted)
                expect(mockFetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: "manual" }));
            await provider.close();
        });
        it.each([
            ["https://accounts.google.com", "https://oauth2.googleapis.com/token"],
            ["http://localhost:8080", "http://localhost:8080/token"],
        ])("refreshes stored credentials for issuer %s at its advertised endpoint", async (issuer, endpoint) => {
            const storage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
                resource: serverUrl,
                authorization_servers: [issuer],
            });
            mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ issuer, token_endpoint: endpoint }) });
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create(serverUrl, storage, undefined, { clientId: "static" });
            try {
                await storage.saveOAuthData(serverUrl, {
                    tokens: { access_token: "expired", refresh_token: "secret", token_type: "Bearer" },
                    expires_at: 0,
                    issuer,
                }, "static");
                mockFetch.mockClear();
                mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer" })));
                expect(await provider.tokens()).toMatchObject({ access_token: "fresh" });
                expect(mockFetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: "manual" }));
                expect(storage.deleteOAuthData).not.toHaveBeenCalled();
            }
            finally {
                await provider.close();
            }
        });
        it("reports deferred refresh without discovery and keeps its credential", async () => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
            const storage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage, undefined, {
                skipDiscovery: true,
            });
            try {
                await storage.saveOAuthData("https://example.com/mcp", {
                    tokens: { access_token: "expired", refresh_token: "secret", token_type: "Bearer" },
                    expires_at: 0,
                });
                expect(await provider.tokens()).toBeUndefined();
                expect(warn).toHaveBeenCalledWith("[MCP OAuth] Token refresh deferred: authorization server discovery is not available");
                expect(storage.deleteOAuthData).not.toHaveBeenCalled();
            }
            finally {
                warn.mockRestore();
                await provider.close();
            }
        });
        it("keeps a newer refresh token that another window saved during a rejected refresh", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            const data = {
                tokens: { access_token: "expired", refresh_token: "old", token_type: "Bearer" },
                expires_at: Date.now() - 1000,
                issuer: "https://auth.example.com",
                client_info: { client_id: "registered", redirect_uris: [] },
            };
            await secretStorage.saveOAuthData("https://example.com/mcp", data);
            mockFetch.mockImplementationOnce(async () => {
                await secretStorage.saveOAuthData("https://example.com/mcp", {
                    ...data,
                    tokens: { ...data.tokens, refresh_token: "newer" },
                });
                return { ok: false, status: 400, text: async () => '{"error":"invalid_grant"}' };
            });
            expect(await provider.tokens()).toBeUndefined();
            expect(secretStorage.deleteOAuthData).not.toHaveBeenCalled();
            await provider.close();
        });
        it("should return undefined for expired tokens without refresh token", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            // Directly store data with an expires_at in the past so tokens() returns undefined
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "expired", token_type: "Bearer" },
                expires_at: Date.now() - 1000, // already expired
            });
            expect(await provider.tokens()).toBeUndefined();
            await provider.close();
        });
    });
    describe("codeVerifier / saveCodeVerifier", () => {
        it("should throw if no verifier saved", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await expect(provider.codeVerifier()).rejects.toThrow("No PKCE code verifier saved");
            await provider.close();
        });
        it("should round-trip code verifier", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await provider.saveCodeVerifier("test-verifier-123");
            expect(await provider.codeVerifier()).toBe("test-verifier-123");
            await provider.close();
        });
    });
    describe("redirectToAuthorization", () => {
        it("should store the authorization URL without opening the browser", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const authUrl = new URL("https://auth.example.com/authorize?client_id=test");
            await provider.redirectToAuthorization(authUrl);
            // Browser must NOT have been opened yet — it is deferred to openBrowser()
            expect(vscode.env.openExternal).not.toHaveBeenCalled();
            await provider.close();
        });
    });
    describe("openBrowser", () => {
        it("should open the pending authorization URL in the browser", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const authUrl = new URL("https://auth.example.com/authorize?client_id=test");
            await provider.redirectToAuthorization(authUrl);
            await provider.openBrowser();
            expect(vscode.env.openExternal).toHaveBeenCalled();
            await provider.close();
        });
        it.each(["file:///etc/passwd", "vscode://extension/command", "javascript:alert(1)"])("does not open %s", async (url) => {
            setupCallbackServerMock();
            vi.mocked(vscode.env.openExternal).mockClear();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            // Discovery replaces the endpoint, so set the URL that the server metadata would select.
            provider["_pendingAuthorizationUrl"] = new URL(url);
            await expect(provider.openBrowser()).rejects.toThrow("unsupported scheme");
            expect(vscode.env.openExternal).not.toHaveBeenCalled();
            await provider.close();
        });
        it("should show URL as fallback if browser open fails", async () => {
            setupCallbackServerMock();
            vscode.env.openExternal.mockRejectedValueOnce(new Error("no browser"));
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const authUrl = new URL("https://auth.example.com/authorize?client_id=test");
            await provider.redirectToAuthorization(authUrl);
            await provider.openBrowser();
            expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("Please open this URL"));
            await provider.close();
        });
        it("should throw if called before redirectToAuthorization", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await expect(provider.openBrowser()).rejects.toThrow("No pending authorization URL");
            await provider.close();
        });
        it("should correct a wrong authorization URL using pre-fetched metadata", async () => {
            // Mock discovery to return an issuer with a path component.
            // The SDK's discoverOAuthMetadata builds the wrong URL for such issuers,
            // so it typically falls back to a bare /authorize path.
            ;
            discoverOAuthProtectedResourceMetadata.mockResolvedValueOnce({
                resource: "https://mcp.kapa.ai/",
                authorization_servers: ["https://mcp.kapa.ai/auth/public"],
            });
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://mcp.kapa.ai/auth/public",
                    authorization_endpoint: "https://mcp.kapa.ai/auth/public/authorize",
                    token_endpoint: "https://mcp.kapa.ai/auth/public/token",
                    registration_endpoint: "https://mcp.kapa.ai/auth/public/register",
                    token_endpoint_auth_methods_supported: ["client_secret_post"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                    scopes_supported: ["openid"],
                }),
            });
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://mcp.kapa.ai/mcp", createMockSecretStorage());
            // Simulate the SDK building the wrong base URL (using bare /authorize) and omitting scope
            const sdkWrongUrl = new URL("https://mcp.kapa.ai/authorize?client_id=abc&code_challenge=xyz&state=123");
            await provider.redirectToAuthorization(sdkWrongUrl);
            await provider.openBrowser();
            // The provider should have corrected the URL to use the real authorization_endpoint
            const openedUri = vscode.env.openExternal.mock.calls[0][0].toString();
            expect(openedUri).toContain("https://mcp.kapa.ai/auth/public/authorize");
            expect(openedUri).toContain("client_id=abc");
            expect(openedUri).toContain("code_challenge=xyz");
            expect(openedUri).toContain("state=123");
            // scope should be injected from metadata
            expect(openedUri).toContain("scope=openid");
            // RFC 8707: resource indicator from protected resource metadata should be injected
            expect(openedUri).toContain("resource=");
            expect(decodeURIComponent(openedUri)).toContain("resource=https://mcp.kapa.ai/");
            await provider.close();
        });
        it("should inject RFC 8707 resource indicator from protected resource metadata", async () => {
            // Mock discovery returning a resource indicator (RFC 9728 `resource` field)
            ;
            discoverOAuthProtectedResourceMetadata.mockResolvedValueOnce({
                resource: "https://temporal.mcp.kapa.ai/",
                authorization_servers: ["https://mcp.kapa.ai/auth/public"],
            });
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://mcp.kapa.ai/auth/public",
                    authorization_endpoint: "https://mcp.kapa.ai/auth/public/authorize",
                    token_endpoint: "https://mcp.kapa.ai/auth/public/token",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code"],
                    scopes_supported: ["openid"],
                }),
            });
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://temporal.mcp.kapa.ai/mcp", createMockSecretStorage());
            const sdkUrl = new URL("https://mcp.kapa.ai/authorize?client_id=abc&state=123");
            await provider.redirectToAuthorization(sdkUrl);
            await provider.openBrowser();
            const openedUri = vscode.env.openExternal.mock.calls[0][0].toString();
            // The resource indicator from the protected resource metadata must appear
            // as the `resource` query parameter (RFC 8707)
            expect(decodeURIComponent(openedUri)).toContain("resource=https://temporal.mcp.kapa.ai/");
            await provider.close();
        });
        it("should preserve an SDK resource when provider discovery finds no resource", async () => {
            vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
                resource: "",
                authorization_servers: ["https://auth.example.com"],
            });
            mockFetch
                .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    token_endpoint: "https://auth.example.com/token",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code"],
                }),
            })
                .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ access_token: "access-token", token_type: "Bearer" }),
            });
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client" });
            const resource = "https://example.com/";
            const sdkUrl = new URL(`https://auth.example.com/authorize?client_id=registered-client&resource=${encodeURIComponent(resource)}&state=123`);
            await provider.redirectToAuthorization(sdkUrl);
            await provider.openBrowser();
            await provider.saveCodeVerifier("verifier");
            await provider.exchangeCodeForTokens("authorization-code");
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            const openedUrl = new URL(openedUri);
            expect(openedUrl.searchParams.get("resource")).toBe(resource);
            expect(openedUrl.searchParams.getAll("resource")).toHaveLength(1);
            const tokenCall = mockFetch.mock.calls.at(-1);
            const tokenBody = new URLSearchParams(tokenCall?.[1]?.body);
            expect(tokenBody.get("resource")).toBe(resource);
            await provider.close();
        });
        it("should not duplicate scope if the SDK already included it", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const sdkUrl = new URL("https://auth.example.com/authorize?client_id=abc&scope=openid&state=123");
            await provider.redirectToAuthorization(sdkUrl);
            await provider.openBrowser();
            const openedUri = vscode.env.openExternal.mock.calls[0][0].toString();
            const openedUrl = new URL(openedUri);
            expect(openedUrl.searchParams.get("scope")).toBe("openid");
            expect(openedUrl.searchParams.getAll("scope")).toHaveLength(1);
            await provider.close();
        });
        it("should normalize and replace an SDK scope with the configured static scope", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client", scope: " openid \t offline_access " });
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize?client_id=registered-client&scope=openid+admin"));
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.get("scope")).toBe("openid offline_access");
            await provider.close();
        });
        it("should use advertised scopes for a static client when scope is not configured", async () => {
            setupCallbackServerMock();
            vi.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
                resource: "https://example.com/",
                authorization_servers: ["https://auth.example.com"],
            });
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    token_endpoint: "https://auth.example.com/token",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code"],
                    scopes_supported: ["openid", "profile"],
                }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client" });
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize?client_id=registered-client"));
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.get("scope")).toBe("openid profile");
            await provider.close();
        });
        it("should remove an SDK scope when the configured static scope is empty", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client", scope: "" });
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize?client_id=registered-client&scope=openid+admin"));
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.has("scope")).toBe(false);
            await provider.close();
        });
        it("should omit a stored resource from another issuer during authorization", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const serverUrl = "https://example.com/mcp";
            const clientId = "registered-client";
            await secretStorage.saveOAuthData(serverUrl, {
                tokens: { access_token: "access-token", token_type: "Bearer" },
                expires_at: Date.now() + 3600_000,
                issuer: "https://other.example.com",
                resource_indicator: "https://stored.example.com/",
            }, clientId);
            mockOAuthDiscovery();
            const provider = await McpOAuthClientProvider.create(serverUrl, secretStorage, undefined, { clientId });
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize?client_id=registered-client"));
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.has("resource")).toBe(false);
            await provider.close();
        });
        it("should omit an SDK resource parameter when resource is false", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client", resource: false });
            const sdkUrl = new URL("https://auth.example.com/authorize?client_id=registered-client&resource=https%3A%2F%2Fexample.com%2F");
            await provider.redirectToAuthorization(sdkUrl);
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.has("resource")).toBe(false);
            await provider.close();
        });
        it("should replace the SDK resource parameter with an explicit configured value", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client", resource: "https://api.example.com/" });
            const sdkUrl = new URL("https://auth.example.com/authorize?client_id=registered-client&resource=https%3A%2F%2Fexample.com%2F");
            await provider.redirectToAuthorization(sdkUrl);
            await provider.openBrowser();
            const openedUri = vi.mocked(vscode.env.openExternal).mock.calls[0][0].toString();
            expect(new URL(openedUri).searchParams.get("resource")).toBe("https://api.example.com/");
            await provider.close();
        });
    });
    describe("exchangeCodeForTokens", () => {
        it("should POST to the token_endpoint and save tokens", async () => {
            ;
            discoverOAuthProtectedResourceMetadata.mockResolvedValueOnce({
                resource: "https://mcp.kapa.ai/",
                authorization_servers: ["https://mcp.kapa.ai/auth/public"],
            });
            const tokenResponse = {
                access_token: "access-token-xyz",
                token_type: "Bearer",
                expires_in: 3600,
            };
            mockFetch
                .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://mcp.kapa.ai/auth/public",
                    authorization_endpoint: "https://mcp.kapa.ai/auth/public/authorize",
                    token_endpoint: "https://mcp.kapa.ai/auth/public/token",
                    registration_endpoint: "https://mcp.kapa.ai/auth/public/register",
                    token_endpoint_auth_methods_supported: ["client_secret_post"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                    scopes_supported: ["openid"],
                }),
            })
                .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve(tokenResponse),
            });
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            const provider = await McpOAuthClientProvider.create("https://mcp.kapa.ai/mcp", secretStorage);
            // Set up client info and code verifier
            await provider.saveClientInformation({
                client_id: "client-id-123",
                client_secret: "client-secret-abc",
                redirect_uris: ["http://localhost:12345/callback"],
            });
            await provider.saveCodeVerifier("pkce-verifier-123");
            await provider.exchangeCodeForTokens("auth-code-abc");
            // Verify the token endpoint was called with correct params
            const tokenCall = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
            expect(tokenCall[0]).toBe("https://mcp.kapa.ai/auth/public/token");
            expect(tokenCall[1].method).toBe("POST");
            const body = new URLSearchParams(tokenCall[1].body);
            expect(body.get("grant_type")).toBe("authorization_code");
            expect(body.get("code")).toBe("auth-code-abc");
            expect(body.get("client_id")).toBe("client-id-123");
            expect(body.get("client_secret")).toBe("client-secret-abc");
            expect(body.get("code_verifier")).toBe("pkce-verifier-123");
            expect(body.get("redirect_uri")).toBe("http://127.0.0.1:0/callback");
            // Verify tokens were saved
            const saved = await provider.tokens();
            expect(saved).toEqual(tokenResponse);
            await provider.close();
        });
        it("should use the static client callback and omit resource when disabled", async () => {
            const tokenResponse = { access_token: "access-token", token_type: "Bearer", expires_in: 3600 };
            mockFetch
                .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    token_endpoint: "https://auth.example.com/token",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                }),
            })
                .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(tokenResponse) });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, {
                clientId: "registered-client",
                redirectUri: "http://localhost:33418/callback",
                resource: false,
            });
            await provider.saveCodeVerifier("verifier");
            await provider.exchangeCodeForTokens("authorization-code");
            const tokenCall = mockFetch.mock.calls.at(-1);
            const body = new URLSearchParams(tokenCall?.[1]?.body);
            expect(body.get("client_id")).toBe("registered-client");
            expect(body.get("redirect_uri")).toBe("http://localhost:33418/callback");
            expect(body.has("resource")).toBe(false);
            await provider.close();
        });
        it("should throw when no token_endpoint is available", async () => {
            ;
            discoverOAuthProtectedResourceMetadata.mockResolvedValueOnce({
                authorization_servers: ["https://auth.example.com"],
            });
            // Return metadata without token_endpoint
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    // no token_endpoint
                }),
            });
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await provider.saveClientInformation({ client_id: "id", redirect_uris: [] });
            await provider.saveCodeVerifier("verifier");
            await expect(provider.exchangeCodeForTokens("code")).rejects.toThrow("No token_endpoint");
            await provider.close();
        });
        it("should throw when no client information is available", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await provider.saveCodeVerifier("verifier");
            // No saveClientInformation called — should throw
            await expect(provider.exchangeCodeForTokens("code")).rejects.toThrow("No client information");
            await provider.close();
        });
        it("should throw when the token endpoint returns a non-OK response", async () => {
            ;
            discoverOAuthProtectedResourceMetadata.mockResolvedValueOnce({
                resource: "https://mcp.kapa.ai/",
                authorization_servers: ["https://mcp.kapa.ai/auth/public"],
            });
            mockFetch
                .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://mcp.kapa.ai/auth/public",
                    authorization_endpoint: "https://mcp.kapa.ai/auth/public/authorize",
                    token_endpoint: "https://mcp.kapa.ai/auth/public/token",
                    token_endpoint_auth_methods_supported: ["client_secret_post"],
                    grant_types_supported: ["authorization_code"],
                }),
            })
                .mockResolvedValueOnce({
                ok: false,
                status: 400,
                text: () => Promise.resolve('{"error":"invalid_grant"}'),
            });
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://mcp.kapa.ai/mcp", createMockSecretStorage());
            await provider.saveClientInformation({ client_id: "id", redirect_uris: [] });
            await provider.saveCodeVerifier("verifier");
            await expect(provider.exchangeCodeForTokens("bad-code")).rejects.toThrow("Token exchange failed: HTTP 400");
            await provider.close();
        });
    });
    describe("waitForAuthCode", () => {
        it("should resolve with auth code from callback server", async () => {
            setupCallbackServerMock("my-code");
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const code = await provider.waitForAuthCode();
            expect(code).toBe("my-code");
            await provider.close();
        });
        it("should reject if callback returns error", async () => {
            const mockServer = { close: vi.fn((cb) => cb()) };
            startCallbackServer.mockResolvedValue({
                server: mockServer,
                port: 12345,
                result: Promise.resolve({ error: "access_denied" }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await expect(provider.waitForAuthCode()).rejects.toThrow("OAuth authorization failed: access_denied");
            await provider.close();
        });
        it("should reject if callback returns no code", async () => {
            const mockServer = { close: vi.fn((cb) => cb()) };
            startCallbackServer.mockResolvedValue({
                server: mockServer,
                port: 12345,
                result: Promise.resolve({}),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await expect(provider.waitForAuthCode()).rejects.toThrow("No authorization code received");
            await provider.close();
        });
        it.each([
            { timing: "before the first caller waits", waitBeforeFailure: false },
            { timing: "while a caller is waiting", waitBeforeFailure: true },
        ])("should report a listener failure $timing once, close the listener, and retry on a fresh listener", async ({ waitBeforeFailure }) => {
            const [first, second] = mockCallbackListeners(2);
            const callbackError = new Error("Callback listener failed");
            vi.mocked(stopCallbackServer).mockRejectedValueOnce(new Error("Listener close failed"));
            const provider = await createStaticProvider();
            const unhandled = await collectUnhandledRejections(async () => {
                // Attach the expectation before the failure so a waiting caller is never unhandled.
                const waitingRejection = waitBeforeFailure
                    ? expect(provider.waitForAuthCode()).rejects.toBe(callbackError)
                    : undefined;
                first.result.reject(callbackError);
                await flushPromises();
                const report = waitingRejection ?? expect(provider.waitForAuthCode()).rejects.toBe(callbackError);
                await flushPromises();
                // Reporting the failure must not start another listener and wait on it instead.
                expect(startCallbackServer).toHaveBeenCalledTimes(1);
                // The cleanup error must not replace the callback error.
                await report;
                expect(stopCallbackServer).toHaveBeenCalledWith(first.server, first.cancel);
                const retry = provider.waitForAuthCode();
                await vi.waitFor(() => expect(startCallbackServer).toHaveBeenCalledTimes(2));
                expect(provider.redirectUrl).toBe("http://127.0.0.1:12346/callback");
                second.result.resolve({ code: "second-code" });
                await expect(retry).resolves.toBe("second-code");
            });
            expect(unhandled).toEqual([]);
            await provider.close();
        });
        it.each([
            { timing: "before the first caller waits", waitBeforeCallback: false },
            { timing: "while a caller is waiting", waitBeforeCallback: true },
        ])("should return a code received $timing without starting another listener", async ({ waitBeforeCallback }) => {
            const [first] = mockCallbackListeners(1);
            const provider = await createStaticProvider();
            const waiting = waitBeforeCallback ? provider.waitForAuthCode() : undefined;
            first.result.resolve({ code: "first-code" });
            await flushPromises();
            await expect(waiting ?? provider.waitForAuthCode()).resolves.toBe("first-code");
            expect(startCallbackServer).toHaveBeenCalledTimes(1);
            // A successful callback is not a failure, so the listener stays attached until close().
            expect(stopCallbackServer).not.toHaveBeenCalled();
            await provider.close();
            expect(stopCallbackServer).toHaveBeenCalledWith(first.server, first.cancel);
        });
        it("should report an immediate listener failure to every caller that waited for the listener to start", async () => {
            vi.mocked(startCallbackServer).mockResolvedValueOnce({
                // The provider only passes the server back to stopCallbackServer(), which is mocked.
                server: { close: vi.fn((cb) => cb()) },
                port: 12345,
                result: Promise.resolve({ error: "access_denied" }),
                cancel: vi.fn(),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            const results = await Promise.allSettled([provider.waitForAuthCode(), provider.waitForAuthCode()]);
            const expected = { status: "rejected", reason: new Error("OAuth authorization failed: access_denied") };
            expect(results).toEqual([expected, expected]);
            expect(startCallbackServer).toHaveBeenCalledTimes(1);
            await provider.close();
        });
        it.each([
            {
                action: "redirectToAuthorization() starts a replacement listener",
                endFailedAttempt: (provider) => provider.redirectToAuthorization(new URL("https://auth.example.com/authorize")),
            },
            {
                action: "close() ends the failed flow",
                endFailedAttempt: (provider) => provider.close(),
            },
        ])("should discard an unreported listener failure after $action", async ({ endFailedAttempt }) => {
            const [first, second] = mockCallbackListeners(2);
            const provider = await createStaticProvider();
            first.result.reject(new Error("Callback listener failed"));
            await flushPromises();
            await endFailedAttempt(provider);
            const wait = provider.waitForAuthCode();
            await vi.waitFor(() => expect(startCallbackServer).toHaveBeenCalledTimes(2));
            second.result.resolve({ code: "second-code" });
            await expect(wait).resolves.toBe("second-code");
            await provider.close();
        });
        it("should report a replacement listener failure that happens before its first caller waits", async () => {
            const [first, second] = mockCallbackListeners(2);
            const provider = await createStaticProvider();
            const firstError = new Error("First listener failed");
            const firstReport = expect(provider.waitForAuthCode()).rejects.toBe(firstError);
            first.result.reject(firstError);
            await firstReport;
            // The SDK starts the next attempt's listener before the user can authenticate.
            await provider.redirectToAuthorization(new URL("https://auth.example.com/authorize"));
            expect(startCallbackServer).toHaveBeenCalledTimes(2);
            const secondError = new Error("Callback timeout");
            second.result.reject(secondError);
            await flushPromises();
            // The earlier caller waited on the first listener, not this one, so this failure is still unreported.
            const secondReport = expect(provider.waitForAuthCode()).rejects.toBe(secondError);
            await flushPromises();
            expect(startCallbackServer).toHaveBeenCalledTimes(2);
            await secondReport;
            await provider.close();
        });
        it("should start a replacement listener only after the failed listener stops", async () => {
            const [first, second] = mockCallbackListeners(2);
            const cleanup = deferred();
            vi.mocked(stopCallbackServer).mockReturnValueOnce(cleanup.promise);
            const provider = await createStaticProvider();
            const callbackError = new Error("Callback listener failed");
            first.result.reject(callbackError);
            await flushPromises();
            await expect(provider.waitForAuthCode()).rejects.toBe(callbackError);
            const retry = provider.waitForAuthCode();
            await flushPromises();
            // The replacement reuses the failed listener's port, so it must wait until that listener closes.
            expect(startCallbackServer).toHaveBeenCalledTimes(1);
            cleanup.resolve();
            await vi.waitFor(() => expect(startCallbackServer).toHaveBeenCalledTimes(2));
            expect(startCallbackServer).toHaveBeenLastCalledWith(first.port, expect.any(String), "127.0.0.1", "/callback");
            second.result.resolve({ code: "second-code" });
            await expect(retry).resolves.toBe("second-code");
            await provider.close();
        });
    });
    describe("close", () => {
        it("should stop the callback server if it was started", async () => {
            const { mockServer } = setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            // Start server lazily
            await provider.waitForAuthCode().catch(() => { });
            await provider.close();
            expect(stopCallbackServer).toHaveBeenCalledWith(mockServer, expect.any(Function));
        });
        it("should be idempotent", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            // Start server lazily
            await provider.waitForAuthCode().catch(() => { });
            await provider.close();
            await provider.close();
            expect(stopCallbackServer).toHaveBeenCalledTimes(1);
        });
        it("should not call stopCallbackServer if server was never started", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage());
            await provider.close();
            expect(stopCallbackServer).not.toHaveBeenCalled();
        });
        it("should wait for a failed listener to stop", async () => {
            const [first] = mockCallbackListeners(1);
            const cleanup = deferred();
            vi.mocked(stopCallbackServer).mockReturnValueOnce(cleanup.promise);
            const provider = await createStaticProvider();
            first.result.reject(new Error("Callback listener failed"));
            await flushPromises();
            let closed = false;
            const closing = provider.close().then(() => {
                closed = true;
            });
            await flushPromises();
            expect(closed).toBe(false);
            cleanup.resolve();
            await closing;
            expect(stopCallbackServer).toHaveBeenCalledTimes(1);
        });
        it.each([
            { outcome: "succeeds", stopListener: async (_server, cancel) => cancel() },
            {
                outcome: "fails",
                stopListener: async (_server, cancel) => {
                    cancel();
                    throw new Error("Listener close failed");
                },
            },
        ])("should start a fresh listener after close() when stopping the old listener $outcome", async ({ stopListener }) => {
            const [first, second] = mockCallbackListeners(2);
            // Like the real listener, cancelling rejects the pending callback result.
            first.cancel.mockImplementation(() => first.result.reject(new Error("Callback cancelled")));
            vi.mocked(stopCallbackServer).mockImplementationOnce(stopListener);
            const provider = await createStaticProvider();
            const unhandled = await collectUnhandledRejections(async () => {
                await provider.close();
                expect(stopCallbackServer).toHaveBeenCalledTimes(1);
                expect(first.cancel).toHaveBeenCalledTimes(1);
                // The cancellation belongs to the closed flow and must not be reported to the next attempt.
                const wait = provider.waitForAuthCode();
                await vi.waitFor(() => expect(startCallbackServer).toHaveBeenCalledTimes(2));
                second.result.resolve({ code: "second-code" });
                await expect(wait).resolves.toBe("second-code");
            });
            expect(unhandled).toEqual([]);
            await provider.close();
        });
        it("should handle cancellation of an eagerly started callback without an unhandled rejection", async () => {
            const result = deferred();
            const cancel = vi.fn(() => result.reject(new Error("Callback cancelled")));
            const mockServer = { close: vi.fn((cb) => cb()) };
            vi.mocked(startCallbackServer).mockResolvedValue({
                server: mockServer,
                port: 12345,
                result: result.promise,
                cancel,
            });
            vi.mocked(stopCallbackServer).mockImplementationOnce(async (_server, cancelCallback) => cancelCallback());
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client" });
            await provider.close();
            await Promise.resolve();
            expect(cancel).toHaveBeenCalledTimes(1);
        });
    });
    describe("registerClientIfNeeded", () => {
        it("should start the callback server eagerly for a static client without a redirectUri", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client" });
            // Without a configured redirectUri, create() must bind the listener before the SDK
            // reads redirect_uris, so the advertised URI carries the real port and never :0.
            expect(startCallbackServer).toHaveBeenCalledTimes(1);
            // Port 0 asks the OS for an ephemeral port; the mock binds it to 12345.
            expect(startCallbackServer).toHaveBeenCalledWith(0, expect.any(String), "127.0.0.1", "/callback");
            expect(provider.redirectUrl).toBe("http://127.0.0.1:12345/callback");
            expect(provider.redirectUrl).not.toContain(":0/");
            expect(provider.clientMetadata.redirect_uris).toEqual(["http://127.0.0.1:12345/callback"]);
            const clientInformation = (await provider.clientInformation());
            expect(clientInformation.client_id).toBe("registered-client");
            expect(clientInformation.redirect_uris).toEqual(["http://127.0.0.1:12345/callback"]);
            await provider.close();
        });
        it("should skip dynamic registration for a configured static client", async () => {
            setupCallbackServerMock();
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", createMockSecretStorage(), undefined, { clientId: "registered-client" });
            mockFetch.mockClear();
            await provider.registerClientIfNeeded();
            expect(mockFetch).not.toHaveBeenCalled();
            expect((await provider.clientInformation())?.client_id).toBe("registered-client");
        });
        it("should reuse cached client_info from previous registration", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            // Pre-populate storage with cached data including full client_info
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "cached-token", token_type: "Bearer" },
                expires_at: Date.now() + 3600000,
                issuer: "https://auth.example.com",
                client_info: {
                    client_id: "cached-client-id",
                    client_name: "Test Client",
                    redirect_uris: ["http://localhost:9999/callback"],
                    grant_types: ["authorization_code", "refresh_token"],
                    response_types: ["code"],
                    token_endpoint_auth_method: "none",
                },
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await provider.registerClientIfNeeded();
            expect((await provider.clientInformation())?.client_id).toBe("cached-client-id");
            await provider.close();
        });
        it("keeps cached registration when the callback listener cannot bind", async () => {
            mockOAuthDiscovery();
            const storage = createMockSecretStorage();
            await storage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "saved", token_type: "Bearer" },
                expires_at: Date.now() + 600_000,
                issuer: "https://auth.example.com",
                client_info: { client_id: "cached-client", redirect_uris: ["http://127.0.0.1:9999/callback"] },
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", storage);
            vi.mocked(startCallbackServer).mockRejectedValueOnce(new Error("listener bind failed"));
            await expect(provider.registerClientIfNeeded()).rejects.toThrow("listener bind failed");
            expect((await provider.clientInformation())?.client_id).toBe("cached-client");
            await provider.close();
        });
        it("should reuse cached client_info even when callback server port has changed", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            // Pre-populate storage with cached data — the callback server port (12345)
            // may differ from the port used in the original registration, but we still
            // reuse the client_id to avoid "refresh token not issued to this client" errors.
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "cached-token", token_type: "Bearer" },
                expires_at: Date.now() + 3600000,
                issuer: "https://auth.example.com",
                client_info: {
                    client_id: "cached-client-id",
                    client_name: "Test Client",
                    redirect_uris: ["http://localhost:9999/callback"],
                    grant_types: ["authorization_code", "refresh_token"],
                    response_types: ["code"],
                    token_endpoint_auth_method: "none",
                },
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await provider.registerClientIfNeeded();
            // Should still reuse the cached client_id, NOT perform a new DCR
            expect((await provider.clientInformation())?.client_id).toBe("cached-client-id");
            await provider.close();
        });
        it("should not reuse cached client_info registered with a different issuer", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "cached-token", token_type: "Bearer" },
                expires_at: Date.now() + 3600000,
                issuer: "https://evil.example.com",
                client_info: {
                    client_id: "cached-client-id",
                    client_secret: "cached-secret",
                    redirect_uris: ["http://localhost:9999/callback"],
                },
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ client_id: "new-client-id", redirect_uris: [provider.redirectUrl] }),
            });
            await provider.registerClientIfNeeded();
            expect((await provider.clientInformation())?.client_id).toBe("new-client-id");
            await provider.close();
        });
        it("should perform DCR when no cached client_id exists", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            // Clear previous mocks and set up for this test
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    token_endpoint: "https://auth.example.com/token",
                    registration_endpoint: "https://auth.example.com/register",
                    response_types_supported: ["code"],
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                }),
            });
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    client_id: "new-client-id",
                    redirect_uris: ["http://localhost:12345/callback"],
                    client_name: "Roo Code",
                    grant_types: ["authorization_code", "refresh_token"],
                    response_types: ["code"],
                    token_endpoint_auth_method: "none",
                }),
            });
            // No cached client_id in storage
            await secretStorage.saveOAuthData("https://example.com/mcp", {
                tokens: { access_token: "cached-token", token_type: "Bearer" },
                expires_at: Date.now() + 3600000,
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await provider.registerClientIfNeeded();
            expect((await provider.clientInformation())?.client_id).toBe("new-client-id");
            await provider.close();
        });
        it("should register when the endpoint rejects unsupported grant types", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            mockFetch.mockClear();
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    token_endpoint: "https://auth.example.com/token",
                    registration_endpoint: "https://auth.example.com/register",
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: [
                        "authorization_code",
                        "refresh_token",
                        "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    ],
                }),
            });
            mockFetch.mockImplementationOnce((_url, init) => {
                const body = JSON.parse(init?.body);
                const hasUnsupportedGrant = body.grant_types.some((grantType) => !["authorization_code", "refresh_token"].includes(grantType));
                return Promise.resolve({
                    ok: !hasUnsupportedGrant,
                    status: hasUnsupportedGrant ? 400 : 200,
                    json: () => Promise.resolve({ client_id: "registered-client-id" }),
                });
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await expect(provider.registerClientIfNeeded()).resolves.toBeUndefined();
            expect((await provider.clientInformation())?.client_id).toBe("registered-client-id");
            await provider.close();
        });
        it("should use the same redirect URI in DCR and authorization flow", async () => {
            setupCallbackServerMock();
            const secretStorage = createMockSecretStorage();
            mockFetch.mockClear();
            // Auth server metadata
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    issuer: "https://auth.example.com",
                    authorization_endpoint: "https://auth.example.com/authorize",
                    token_endpoint: "https://auth.example.com/token",
                    registration_endpoint: "https://auth.example.com/register",
                    response_types_supported: ["code"],
                    token_endpoint_auth_methods_supported: ["none"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                }),
            });
            // DCR response
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({
                    client_id: "consistency-client-id",
                    redirect_uris: ["http://localhost:12345/callback"],
                    client_name: "Roo Code",
                    grant_types: ["authorization_code", "refresh_token"],
                    response_types: ["code"],
                    token_endpoint_auth_method: "none",
                }),
            });
            const provider = await McpOAuthClientProvider.create("https://example.com/mcp", secretStorage);
            await provider.registerClientIfNeeded();
            // The redirect_uri sent in the DCR body must equal the redirectUrl property
            // used during the authorization redirect so RFC 6749 §4.1.3 validation passes.
            const dcrBody = JSON.parse(mockFetch.mock.calls[1][1]?.body);
            expect(dcrBody.redirect_uris).toContain(provider.redirectUrl);
            await provider.close();
        });
    });
});
//# sourceMappingURL=McpOAuthClientProvider.spec.js.map