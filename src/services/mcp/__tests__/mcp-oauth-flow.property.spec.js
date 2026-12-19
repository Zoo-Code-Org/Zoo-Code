import * as fs from "fs/promises";
import delay from "delay";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { McpHub } from "../McpHub";
import { McpOAuthClientProvider } from "../McpOAuthClientProvider";
// The provider mock stands in for the McpHub tests. The redirect property
// drives the real provider implementation, so it imports the actual module.
async function realProvider() {
    const actual = await vi.importActual("../McpOAuthClientProvider");
    return actual.McpOAuthClientProvider;
}
// ---------------------------------------------------------------------------
// Module doubles, mirroring the sibling spec files in this folder.
// ---------------------------------------------------------------------------
vi.mock("fs/promises", () => {
    const access = vi.fn().mockRejectedValue(new Error("no project config"));
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const readFile = vi.fn().mockResolvedValue("{}");
    const unlink = vi.fn().mockResolvedValue(undefined);
    const rename = vi.fn().mockResolvedValue(undefined);
    const lstat = vi.fn().mockImplementation(() => Promise.resolve({ isDirectory: () => true }));
    const mkdir = vi.fn().mockResolvedValue(undefined);
    const shared = { access, writeFile, readFile, unlink, rename, lstat, mkdir };
    return { default: shared, ...shared };
});
vi.mock("../../../utils/safeWriteJson", () => ({
    safeWriteJson: vi.fn(async (filePath) => {
        const fsModule = await import("fs/promises");
        return fsModule.writeFile(filePath, "{}", "utf8");
    }),
}));
vi.mock("delay", () => ({ default: vi.fn().mockResolvedValue(undefined) }));
vi.mock("vscode", () => ({
    workspace: {
        createFileSystemWatcher: vi.fn().mockReturnValue({
            onDidChange: vi.fn(),
            onDidCreate: vi.fn(),
            onDidDelete: vi.fn(),
            dispose: vi.fn(),
        }),
        onDidSaveTextDocument: vi.fn(),
        onDidChangeWorkspaceFolders: vi.fn(),
        workspaceFolders: [],
    },
    window: {
        showErrorMessage: vi.fn(),
        showInformationMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        withProgress: vi.fn().mockImplementation((_options, task) => {
            const progress = { report: vi.fn() };
            const token = {
                isCancellationRequested: false,
                onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
            };
            return task(progress, token);
        }),
    },
    env: {
        openExternal: vi.fn().mockResolvedValue(true),
    },
    Uri: {
        parse: vi.fn((url) => ({ toString: () => url })),
    },
    ProgressLocation: {
        Notification: 15,
    },
    Disposable: {
        from: vi.fn(),
    },
}));
vi.mock("../../../core/webview/ClineProvider");
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
    StdioClientTransport: vi.fn(),
    getDefaultEnvironment: vi.fn().mockReturnValue({ PATH: "/usr/bin" }),
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
    Client: vi.fn(),
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
    StreamableHTTPClientTransport: vi.fn(),
}));
vi.mock("../McpOAuthClientProvider", () => ({
    McpOAuthClientProvider: {
        create: vi.fn(),
        isKnownNonOAuth: vi.fn().mockReturnValue(false),
        clearNonOAuthCache: vi.fn(),
    },
}));
vi.mock("chokidar", () => ({
    default: {
        watch: vi.fn().mockReturnValue({
            on: vi.fn().mockReturnThis(),
            close: vi.fn(),
        }),
    },
}));
vi.mock("../utils/callbackServer", () => ({
    startCallbackServer: vi.fn(),
    stopCallbackServer: vi.fn().mockResolvedValue(undefined),
}));
import * as vscode from "vscode";
import { startCallbackServer, stopCallbackServer } from "../utils/callbackServer";
import { TOKEN_EXPIRY_BUFFER_MS } from "../constants";
// ---------------------------------------------------------------------------
// Deterministic pseudo-random histories (mulberry32), seeded per property.
// ---------------------------------------------------------------------------
function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function pick(random, items) {
    return items[Math.floor(random() * items.length)];
}
async function flushPromises() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}
// ---------------------------------------------------------------------------
// Provider doubles.
// ---------------------------------------------------------------------------
function createMockSecretStorage() {
    const store = new Map();
    const key = (url, clientId) => `${url}:${clientId ?? "dynamic"}`;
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
        hasOAuthData: vi.fn(async (url, clientId) => store.has(key(url, clientId))),
        onDidChange: vi.fn(() => vi.fn()),
    };
}
/** Queues one callback listener whose port is 30000 + index. */
function queueListener(index) {
    const server = { close: vi.fn((cb) => cb()) };
    const result = new Promise(() => { });
    vi.mocked(startCallbackServer).mockResolvedValueOnce({
        server: server,
        port: 30000 + index,
        result,
        cancel: vi.fn(),
    });
}
const mockFetch = vi.fn();
const originalFetch = global.fetch;
global.fetch = mockFetch;
vi.mock("@modelcontextprotocol/sdk/client/auth.js", async (importOriginal) => ({
    ...(await importOriginal()),
    discoverOAuthProtectedResourceMetadata: vi.fn().mockResolvedValue({
        resource: "",
        authorization_servers: ["https://auth.example.com"],
    }),
}));
function queueDiscoveryFetch() {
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
// ---------------------------------------------------------------------------
// Hub doubles for the flow and status properties.
// ---------------------------------------------------------------------------
const mockProvider = {
    ensureSettingsDirectoryExists: vi.fn().mockResolvedValue("/mock/settings/path"),
    postMessageToWebview: vi.fn(),
    getState: vi.fn().mockResolvedValue({ mcpEnabled: true }),
    context: {
        extension: { packageJSON: { version: "1.0.0" } },
    },
};
function createTestSecretStorage(oauthData) {
    return {
        hasOAuthData: vi.fn().mockResolvedValue(oauthData !== undefined),
        getOAuthData: vi.fn().mockResolvedValue(oauthData),
        deleteOAuthData: vi.fn().mockResolvedValue(undefined),
        onDidChange: vi.fn(() => vi.fn()),
    };
}
const serverName = "property-server";
const serverUrl = "https://property.example.com/mcp";
const oauthConfig = { type: "streamable-http", url: serverUrl };
async function createFlowHub() {
    const hub = new McpHub(mockProvider);
    // Settle the background initialization first: its updateServerConnections pass
    // would otherwise delete test connections that are absent from the settings file.
    await hub.waitUntilReady();
    hub.connections = [];
    hub.secretStorage = createTestSecretStorage(undefined);
    hub.notifyWebviewOfServerChanges = vi.fn().mockResolvedValue(undefined);
    hub.findConnection = vi.fn(() => hub.connections[0]);
    hub.validateServerConfig = vi.fn().mockReturnValue(oauthConfig);
    hub.appendErrorMessage = vi.fn().mockImplementation((connection, cause) => {
        connection.server.error = cause instanceof Error ? cause.message : String(cause);
    });
    return hub;
}
/** Runs the browser step as a claimed flow, as the Authenticate click does. */
function completeClaimedFlow(hub, provider, connection) {
    const owner = hub["createOAuthFlow"](connection, provider);
    owner.claim();
    return hub["_completeOAuthFlow"](provider, connection, owner);
}
/** Starts one real _runOAuthFlow with a toast that never resolves. */
function startFlow(hub, tool = false) {
    const connection = {
        type: "connected",
        server: { name: serverName, config: JSON.stringify(oauthConfig), status: "connecting", source: "global" },
        client: { request: vi.fn(), close: vi.fn().mockResolvedValue(undefined) },
        transport: { close: vi.fn().mockResolvedValue(undefined) },
    };
    const authProvider = { close: vi.fn().mockResolvedValue(undefined) };
    hub.connections = [connection];
    const cancellationToken = {
        isCancellationRequested: false,
        onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
    };
    if (tool) {
        connection.authProvider = authProvider;
        connection.client.request.mockRejectedValue(new UnauthorizedError());
    }
    const flowPromise = tool
        ? hub.callTool(serverName, "tool", {}, "global").then(() => { }, () => { })
        : hub._runOAuthFlow(serverName, "global", oauthConfig, serverUrl, authProvider, connection, { report: vi.fn() }, cancellationToken, undefined, hub.createOAuthFlow(connection, authProvider));
    const handle = {
        connection,
        authProvider,
        promise: flowPromise,
        resolved: false,
    };
    void flowPromise.then(() => {
        handle.resolved = true;
    });
    return handle;
}
// ---------------------------------------------------------------------------
// The properties, one per invariant sentence in the TLA+ specs.
// ---------------------------------------------------------------------------
describe("MCP OAuth flow property tests", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockFetch.mockReset();
        vi.mocked(startCallbackServer).mockReset();
        vi.mocked(stopCallbackServer).mockReset().mockResolvedValue(undefined);
        McpOAuthClientProvider.clearNonOAuthCache();
    });
    // Invariants: McpConnectionOwnership.NoStaleAccess and ReplacementRetained.
    it.each([false, true])("closing registry property: detach before cleanup (replacement=%s)", async (replace) => {
        const hub = new McpHub(mockProvider);
        await hub.waitUntilReady();
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        const connection = {
            type: "connected",
            server: { name: serverName, source: "global", config: JSON.stringify(oauthConfig), status: "connected" },
            // These SDK doubles supply only resource cleanup for the removal test.
            client: { close: vi.fn().mockResolvedValue(undefined) },
            transport: { close: vi.fn(() => held) },
        };
        hub.connections = [connection];
        const removal = hub.deleteConnection(serverName, "global");
        try {
            expect(hub.connections).not.toContain(connection);
            expect(hub["isCurrentOAuthConnection"](connection)).toBe(false);
            if (replace) {
                const replacement = { ...connection, server: { ...connection.server } };
                hub.connections = [replacement];
                release();
                await removal;
                expect(hub.connections).toEqual([replacement]);
            }
        }
        finally {
            release();
            await removal;
            hub.connections = [];
            await hub.dispose();
        }
    });
    it("ownership property: removal during the panel update cannot report reconnect success", async () => {
        const hub = new McpHub(mockProvider);
        await hub.waitUntilReady();
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        const original = {
            type: "connected",
            server: { name: serverName, source: "global", status: "connecting", config: JSON.stringify(oauthConfig) },
            // Only resource cleanup runs on these SDK doubles.
            client: { close: vi.fn().mockResolvedValue(undefined) },
            transport: { close: vi.fn().mockResolvedValue(undefined) },
        };
        const replacement = { ...original, server: { ...original.server, status: "connected" } };
        hub.connections = [original];
        hub["connectToServer"] = vi.fn(async () => {
            hub.connections = [replacement];
        });
        hub["notifyWebviewOfServerChanges"] = vi.fn(() => held);
        const reconnect = hub["reconnectOAuthConnection"](original, hub["validateServerConfig"](oauthConfig, serverName));
        try {
            await flushPromises();
            expect(hub.connections).toEqual([replacement]);
            await hub.deleteConnection(serverName, "global");
            release();
            expect(await reconnect).toBe(false);
        }
        finally {
            release();
            await reconnect;
            await hub.dispose();
        }
    });
    // Invariant: McpOAuthFlowContinuation.NoStaleWrite.
    it.each(["token-read", "backoff", "browser", "exchange", "close"].flatMap((phase) => ["accept", "delete", "disable", "replace", "dispose"].map((action) => ({ phase, action }))))("ownership property: $action during $phase", async ({ phase, action }) => {
        const hub = new McpHub(mockProvider);
        await hub.waitUntilReady();
        let release;
        const held = new Promise((resolve) => {
            release = resolve;
        });
        const saved = { tokens: { access_token: "saved", token_type: "Bearer" }, expires_at: Date.now() + 600_000 };
        const storage = createTestSecretStorage(phase === "backoff" ? saved : undefined);
        hub["secretStorage"] = storage;
        const auth = {
            openBrowser: vi.fn().mockResolvedValue(undefined),
            waitForAuthCode: vi.fn().mockResolvedValue("code"),
            exchangeCodeForTokens: vi.fn().mockResolvedValue(undefined),
            refreshRejectedAccessToken: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
        };
        // The provider double supplies the five methods used by the flow.
        const provider = auth;
        const connection = {
            type: "connected",
            server: { name: serverName, source: "global", config: JSON.stringify(oauthConfig), status: "connecting" },
            // These SDK doubles only provide resource cleanup for this ownership test.
            client: { close: vi.fn().mockResolvedValue(undefined) },
            transport: { close: vi.fn().mockResolvedValue(undefined) },
            authProvider: provider,
        };
        hub.connections = [connection];
        const methods = {
            connect: hub["connectToServer"].bind(hub),
            notify: hub["notifyWebviewOfServerChanges"].bind(hub),
        };
        const connect = vi.fn(methods.connect).mockResolvedValue(undefined);
        hub["connectToServer"] = connect;
        hub["notifyWebviewOfServerChanges"] = vi.fn(methods.notify).mockResolvedValue(undefined);
        if (phase === "token-read")
            vi.mocked(storage.getOAuthData).mockImplementationOnce(async () => {
                await held;
                return saved;
            });
        if (phase === "backoff")
            vi.mocked(delay).mockImplementationOnce(() => held);
        if (phase === "browser")
            auth.openBrowser.mockImplementationOnce(() => held);
        if (phase === "exchange")
            auth.exchangeCodeForTokens.mockImplementationOnce(() => held);
        if (phase === "close")
            auth.close.mockImplementationOnce(() => held);
        const flow = phase === "token-read" || phase === "backoff"
            ? hub["_initiateOAuthFlow"](serverName, "global", hub["validateServerConfig"](oauthConfig, serverName), provider, connection)
            : completeClaimedFlow(hub, provider, connection);
        await flushPromises();
        expect(connect).not.toHaveBeenCalled();
        if (action === "delete")
            await hub.deleteConnection(serverName, "global");
        if (action === "disable")
            connection.server.disabled = true;
        if (action === "replace")
            hub.connections = [{ ...connection, server: { ...connection.server } }];
        if (action === "dispose")
            await hub.dispose();
        const expected = hub.connections[0];
        release();
        await flow;
        expect(connect).toHaveBeenCalledTimes(action === "accept" ? 1 : 0);
        if (action === "replace" || action === "disable")
            expect(hub.connections[0]).toBe(expected);
        await hub.dispose();
    });
    // Invariant: McpOAuthFlowContinuation.ToolRequiresSuccess.
    it.each(["connected", "cancelled", "removed", "failed", "timed-out"])("tool retry property: OAuth outcome %s controls the retry", async (outcome) => {
        const hub = new McpHub(mockProvider);
        await hub.waitUntilReady();
        const retry = vi.fn().mockResolvedValue({ content: [] });
        const connection = (request) => ({
            type: "connected",
            server: {
                name: serverName,
                source: "global",
                status: "connected",
                config: JSON.stringify(oauthConfig),
            },
            // The SDK doubles provide only the request and cleanup operations used here.
            client: { request, close: vi.fn().mockResolvedValue(undefined) },
            transport: { close: vi.fn().mockResolvedValue(undefined) },
            authProvider: { close: vi.fn().mockResolvedValue(undefined) },
        });
        const original = connection(vi.fn().mockRejectedValue(new UnauthorizedError()));
        const replacement = connection(retry);
        hub.connections = [original];
        hub["_initiateOAuthFlow"] = vi.fn(async () => {
            hub.connections = [replacement];
            return outcome;
        });
        const call = hub.callTool(serverName, "tool", {}, "global");
        if (outcome === "connected") {
            await expect(call).resolves.toEqual({ content: [] });
            expect(retry).toHaveBeenCalledOnce();
        }
        else {
            await expect(call).rejects.toThrow("Failed to reconnect");
            expect(retry).not.toHaveBeenCalled();
        }
        await hub.dispose();
    });
    it("a replacement tool connection starts its own re-auth flow", async () => {
        const hub = new McpHub(mockProvider);
        await hub.waitUntilReady();
        const releases = [];
        const initiate = vi.fn(() => new Promise((resolve) => releases.push(resolve)));
        hub["performOAuthFlow"] = initiate;
        const makeConnection = () => ({
            type: "connected",
            server: { name: serverName, source: "global", config: JSON.stringify(oauthConfig), status: "connected" },
            // Only request and close are used by this tool-call scenario.
            client: {
                request: vi.fn().mockRejectedValue(new UnauthorizedError()),
                close: vi.fn().mockResolvedValue(undefined),
            },
            transport: { close: vi.fn().mockResolvedValue(undefined) },
            authProvider: { close: vi.fn().mockResolvedValue(undefined) },
        });
        const first = makeConnection();
        hub.connections = [first];
        const firstCall = hub.callTool(serverName, "tool", {}, "global").catch((error) => error);
        await flushPromises();
        const replacement = makeConnection();
        hub.connections = [replacement];
        const secondCall = hub.callTool(serverName, "tool", {}, "global").catch((error) => error);
        await flushPromises();
        expect(initiate).toHaveBeenCalledTimes(2);
        expect(hub["oauthFlows"].size).toBe(1);
        for (const release of releases)
            release();
        expect(await firstCall).toBeInstanceOf(Error);
        expect(await secondCall).toBeInstanceOf(Error);
        expect(hub["oauthFlows"].size).toBe(0);
        await hub.dispose();
    });
    // Invariant: McpOAuthRedirectUrl.NoBadOpen.
    it("redirect property: every opened URL carries the active listener port and never port 0", async () => {
        const random = makeRandom(20261127);
        const histories = 24;
        for (let history = 0; history < histories; history++) {
            // The client registration may be cached, which skips DCR entirely.
            const cached = random() < 0.5;
            const secretStorage = createMockSecretStorage();
            queueDiscoveryFetch();
            if (cached) {
                await secretStorage.saveOAuthData("https://example.com/mcp", {
                    tokens: { access_token: "seed", token_type: "Bearer" },
                    expires_at: Date.now() + TOKEN_EXPIRY_BUFFER_MS + 60 * 1000,
                    issuer: "https://auth.example.com",
                    client_info: { client_id: "cached-client", redirect_uris: [] },
                });
            }
            queueListener(0);
            const RealProvider = await realProvider();
            const provider = await RealProvider.create("https://example.com/mcp", secretStorage);
            await provider.registerClientIfNeeded();
            if (cached)
                expect((await provider.clientInformation())?.client_id).toBe("cached-client");
            // A later 401 round re-auths through a replacement listener.
            const rounds = 1 + Math.floor(random() * 2);
            for (let round = 0; round < rounds; round++) {
                if (round > 0) {
                    await provider.close();
                    queueListener(round);
                }
                const url = new URL("https://auth.example.com/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A0%2Fcallback");
                await provider.redirectToAuthorization(url);
                const redirectUri = url.searchParams.get("redirect_uri") ?? "";
                const redirectPort = Number(new URL(redirectUri).port);
                expect(redirectPort).toBe(30000 + round);
                expect(redirectPort).not.toBe(0);
                // The opened URL is the stored one.
                await provider.openBrowser();
                const openedUri = vi.mocked(vscode.env.openExternal).mock.calls.at(-1)?.[0];
                expect(new URL(String(openedUri)).searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${30000 + round}/callback`);
            }
            await provider.close();
        }
    });
    // Invariants: McpOAuthFlowEnd.NoDuplicateFlow and NoOrphanFlow. The final loop releases each tool wait.
    it("flow-end property: a removed flow always ends", async () => {
        const random = makeRandom(486);
        const histories = 16;
        const actions = ["start", "replace", "delete", "tool", "dispose"];
        for (let history = 0; history < histories; history++) {
            const hub = await createFlowHub();
            const flows = [];
            const steps = 3 + Math.floor(random() * 4);
            for (let step = 0; step < steps; step++) {
                const action = pick(random, actions);
                if (action === "start" || action === "replace" || action === "tool") {
                    // Starting a flow replaces the current flow through the shared path.
                    flows.push(startFlow(hub, action === "tool"));
                }
                else if (action === "delete") {
                    await hub.deleteConnection(serverName, "global");
                }
                else {
                    // Dispose ends every flow; the history stops here.
                    await hub.dispose();
                    await flushPromises();
                    break;
                }
                await flushPromises();
                // NoDuplicateFlow: at most one unresolved flow.
                const unresolved = flows.filter((flow) => !flow.resolved);
                expect(unresolved.length).toBeLessThanOrEqual(1);
                // NoOrphanFlow: a pending flow stays registered.
                expect(unresolved.length === 1).toBe(hub.oauthFlows.size === 1);
            }
            // Every flow promise settles once the hub goes away.
            await hub.dispose();
            await flushPromises();
            for (const flow of flows) {
                await flow.promise;
                expect(flow.resolved).toBe(true);
            }
        }
    });
    // Invariant: McpOAuthFlowEnd.NoErrorLeak.
    it("error-leak property: a rejected reconnect ends the flow and preserves the error", async () => {
        const message = "OAuth reconnect rejected";
        const hub = await createFlowHub();
        const flow = startFlow(hub);
        hub.validateServerConfig.mockImplementationOnce(() => {
            throw new Error(message);
        });
        vi.mocked(hub.secretStorage.getOAuthData).mockResolvedValue({
            tokens: { access_token: "token", token_type: "Bearer" },
            expires_at: Date.now() + 600_000,
        });
        const callbacks = vi.mocked(hub.secretStorage.onDidChange).mock.calls;
        callbacks[0][1]();
        await flow.promise;
        expect(flow.resolved).toBe(true);
        expect(flow.connection.server.status).toBe("disconnected");
        expect(flow.connection.server.error).toBe(message);
        expect(flow.authProvider.close).toHaveBeenCalled();
        expect(hub.oauthFlows.size).toBe(0);
        await hub.dispose();
    });
    // Invariant: McpOAuthStatusHandoff.PanelShowsConnected.
    it("status-handoff property: the panel shows connected before slow lists finish, then updates again", async () => {
        const random = makeRandom(13579);
        const histories = 10;
        const streamableModule = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
        const clientModule = await import("@modelcontextprotocol/sdk/client/index.js");
        for (let history = 0; history < histories; history++) {
            // The lists finish in a random order, possibly after other work.
            const toolsDeferred = deferred();
            const resourcesDeferred = deferred();
            vi.mocked(streamableModule.StreamableHTTPClientTransport).mockImplementation(function () {
                return { close: vi.fn().mockResolvedValue(undefined) };
            });
            vi.mocked(clientModule.Client).mockImplementation(function () {
                return {
                    connect: vi.fn().mockResolvedValue(undefined),
                    close: vi.fn().mockResolvedValue(undefined),
                    getInstructions: vi.fn(),
                    request: vi.fn((request) => {
                        if (request.method === "tools/list")
                            return toolsDeferred.promise;
                        return resourcesDeferred.promise;
                    }),
                };
            });
            const authProvider = {
                hasMetadata: true,
                registerClientIfNeeded: vi.fn().mockResolvedValue(undefined),
                close: vi.fn().mockResolvedValue(undefined),
            };
            vi.mocked(McpOAuthClientProvider.create).mockResolvedValue(authProvider);
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: { [serverName]: oauthConfig } }));
            const hub = new McpHub(mockProvider, createTestSecretStorage(undefined));
            const hubDouble = hub;
            const notifySpy = vi.spyOn(hubDouble, "notifyWebviewOfServerChanges").mockResolvedValue(undefined);
            try {
                const ready = hub.waitUntilReady();
                const conn = () => hubDouble.connections.find((c) => c.server.name === serverName);
                // PanelShowsConnected: connected at the status change, before any list.
                await vi.waitFor(() => {
                    expect(conn()?.server.status).toBe("connected");
                    expect(notifySpy).toHaveBeenCalledTimes(1);
                });
                expect(conn()?.server.tools).toBeUndefined();
                // The lists finish in a random order and the panel updates again.
                const order = random() < 0.5 ? [toolsDeferred, resourcesDeferred] : [resourcesDeferred, toolsDeferred];
                for (const entry of order) {
                    entry.resolve();
                    await flushPromises();
                }
                await ready;
                await vi.waitFor(() => expect(notifySpy.mock.calls.length).toBeGreaterThanOrEqual(2));
                expect(conn()?.server.tools).toEqual([]);
            }
            finally {
                await hubDouble.dispose();
            }
        }
    });
});
function deferred() {
    let resolve;
    const promise = new Promise((res) => {
        resolve = res;
    });
    return { promise, resolve };
}
afterAll(async () => {
    global.fetch = originalFetch;
});
//# sourceMappingURL=mcp-oauth-flow.property.spec.js.map