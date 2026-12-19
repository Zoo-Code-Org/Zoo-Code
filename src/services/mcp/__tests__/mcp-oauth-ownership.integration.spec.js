import nock from "nock";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { t } from "../../../i18n";
import { McpHub } from "../McpHub";
import { McpOAuthClientProvider } from "../McpOAuthClientProvider";
import { OAUTH_FLOW_TIMEOUT_MS } from "../constants";
vi.mock("vscode", () => ({
    workspace: {
        createFileSystemWatcher: vi.fn(() => ({
            onDidChange: vi.fn(),
            onDidCreate: vi.fn(),
            onDidDelete: vi.fn(),
            dispose: vi.fn(),
        })),
        onDidSaveTextDocument: vi.fn(),
        onDidChangeWorkspaceFolders: vi.fn(),
        workspaceFolders: [],
    },
    window: { showErrorMessage: vi.fn(), showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
    env: { openExternal: vi.fn() },
    Uri: { parse: (url) => ({ toString: () => url }) },
    Disposable: { from: vi.fn() },
    ProgressLocation: { Notification: 15 },
}));
vi.mock("../../../core/webview/ClineProvider");
vi.mock("chokidar", () => ({ default: { watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) } }));
function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
/** Starts a real hub, provider, SDK, callback listener, and local HTTP server. */
async function startHarness(options = {}) {
    const directory = await mkdtemp(join(tmpdir(), "mcp-ownership-"));
    const requests = [];
    let base = "";
    const send = (response, data, status = 200) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(data));
    };
    const server = createServer((request, response) => {
        void (async () => {
            if (request.url?.includes("oauth-protected-resource")) {
                send(response, { resource: `${base}/mcp`, authorization_servers: [base] });
            }
            else if (request.url?.includes(".well-known")) {
                await options.onDiscovery?.();
                send(response, {
                    issuer: base,
                    authorization_endpoint: `${base}/authorize`,
                    token_endpoint: `${base}/token`,
                    registration_endpoint: options.unsafeRegistration
                        ? "http://unsafe.example/register"
                        : `${base}/register`,
                    response_types_supported: ["code"],
                    grant_types_supported: ["authorization_code"],
                    code_challenge_methods_supported: ["S256"],
                    token_endpoint_auth_methods_supported: ["none"],
                });
            }
            else if (request.url === "/register") {
                let body = "";
                for await (const chunk of request)
                    body += String(chunk);
                send(response, { ...JSON.parse(body), client_id: "static-client" }, 201);
            }
            else if (request.url === "/token") {
                requests.push({ method: "token", token: "" });
                await options.onToken?.();
                send(response, { access_token: "accepted", token_type: "Bearer", expires_in: 3600 });
            }
            else if (request.method === "DELETE") {
                response.writeHead(200).end();
            }
            else if (request.method === "GET") {
                requests.push({ method: "GET", token: request.headers.authorization?.replace("Bearer ", "") ?? "" });
                response.writeHead(options.getStatus ?? 405).end();
            }
            else {
                let body = "";
                for await (const chunk of request)
                    body += String(chunk);
                const message = JSON.parse(body);
                const token = request.headers.authorization?.replace("Bearer ", "") ?? "";
                requests.push({ method: message.method, token });
                const status = token ? await options.onRequest?.(message.method, token) : undefined;
                if (status || (token !== "accepted" && token !== options.savedToken)) {
                    response.setHeader("WWW-Authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
                    send(response, { error: "rejected" }, status || 401);
                }
                else if (message.id === undefined) {
                    response.writeHead(202).end();
                }
                else {
                    const result = message.method === "initialize"
                        ? {
                            protocolVersion: "2025-03-26",
                            capabilities: { tools: {}, resources: {} },
                            serverInfo: { name: "local", version: "1" },
                        }
                        : message.method === "tools/call"
                            ? { content: [] }
                            : { tools: [], resources: [], resourceTemplates: [] };
                    send(response, { jsonrpc: "2.0", id: message.id, result });
                }
            }
        })().catch((error) => {
            send(response, { error: String(error) }, 500);
        });
    });
    await new Promise((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
        throw new Error("Missing server address");
    base = `http://127.0.0.1:${address.port}`;
    const url = `${base}/mcp`;
    const oauth = options.knownNonOAuth || options.unsafeRegistration ? undefined : { clientId: "static-client" };
    if (options.knownNonOAuth)
        McpOAuthClientProvider.markNonOAuth(url);
    const previousServerUrl = process.env.MCP_REVIEW_PATH;
    if (options.variableUrl)
        process.env.MCP_REVIEW_PATH = "mcp";
    const config = {
        type: "streamable-http",
        url: options.variableUrl ? `${base}/\${env:MCP_REVIEW_PATH}` : url,
        oauth,
    };
    await writeFile(join(directory, "mcp_settings.json"), JSON.stringify({ mcpServers: { local: config } }));
    const values = new Map();
    if (options.savedToken) {
        values.set(url, {
            tokens: { access_token: options.savedToken, token_type: "Bearer" },
            expires_at: Date.now() + 3_600_000,
            issuer: base,
            client_info: { client_id: "static-client", redirect_uris: [] },
        });
    }
    const listeners = new Set();
    // The store double supplies only the OAuth storage API used by the real provider.
    const storage = {
        hasOAuthData: vi.fn(async (key) => values.has(key)),
        getOAuthData: vi.fn(async (key) => values.get(key)),
        saveOAuthData: async (key, data) => {
            values.set(key, data);
            for (const listener of listeners)
                listener();
        },
        deleteOAuthData: async (key) => {
            values.delete(key);
        },
        onDidChange: (_url, listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
    const panelRows = [];
    // The extension double supplies settings, panel updates, and the extension version.
    const provider = {
        ensureSettingsDirectoryExists: async () => directory,
        postMessageToWebview: vi.fn((message) => {
            if (message.type === "mcpServers" && message.mcpServers)
                panelRows.push(structuredClone(message.mcpServers));
        }),
        getState: async () => ({ mcpEnabled: true }),
        context: { extension: { packageJSON: { version: "1" } } },
    };
    vi.mocked(vscode.env.openExternal).mockReset();
    vi.mocked(vscode.env.openExternal).mockImplementation(async (uri) => {
        await options.onBrowser?.();
        const authorization = new URL(uri.toString());
        const callback = new URL(authorization.searchParams.get("redirect_uri"));
        callback.searchParams.set("code", "authorization-code");
        callback.searchParams.set("state", authorization.searchParams.get("state"));
        await fetch(callback);
        return true;
    });
    const previous = process.env.MCP_OAUTH_TEST_MODE;
    // Test mode skips the notification UI but keeps the full OAuth and HTTP flow.
    if (options.testMode === false)
        delete process.env.MCP_OAUTH_TEST_MODE;
    else
        process.env.MCP_OAUTH_TEST_MODE = "true";
    const cancellationListeners = new Set();
    const cancellationToken = {
        isCancellationRequested: false,
        onCancellationRequested: (listener) => {
            cancellationListeners.add(listener);
            return {
                dispose: () => {
                    cancellationListeners.delete(listener);
                },
            };
        },
    };
    const progress = vi.fn((_options, task) => task({ report: vi.fn() }, cancellationToken));
    Object.assign(vscode.window, { withProgress: progress });
    const hub = new McpHub(provider, storage);
    const completions = [];
    const complete = hub["_completeOAuthFlow"].bind(hub);
    hub["_completeOAuthFlow"] = (...args) => {
        const completion = complete(...args);
        completions.push(completion);
        return completion;
    };
    return {
        hub,
        // McpHub holds only a WeakRef. This reference keeps the double alive during the test.
        provider,
        url,
        values,
        storage,
        panelRows,
        requests,
        count: (method) => requests.filter((request) => request.method === method).length,
        cancel: () => {
            cancellationToken.isCancellationRequested = true;
            for (const listener of cancellationListeners)
                listener();
        },
        resetCancellation: () => {
            cancellationToken.isCancellationRequested = false;
        },
        /** Waits for every flow, including a flow whose listener an external action removed. */
        settle: async () => {
            await vi.waitFor(() => expect(hub["oauthFlows"].size).toBe(0), { timeout: 5000 });
            await Promise.all(progress.mock.results.map((result) => result.value));
            await Promise.all(completions);
        },
        close: async () => {
            await hub.dispose();
            if (options.variableUrl) {
                if (previousServerUrl === undefined)
                    delete process.env.MCP_REVIEW_PATH;
                else
                    process.env.MCP_REVIEW_PATH = previousServerUrl;
            }
            if (previous === undefined)
                delete process.env.MCP_OAUTH_TEST_MODE;
            else
                process.env.MCP_OAUTH_TEST_MODE = previous;
            server.closeAllConnections();
            await new Promise((resolve) => {
                server.close(() => resolve());
            });
            await rm(directory, { recursive: true, force: true });
        },
    };
}
// Invariant: McpOAuthFlowContinuation.NoStaleWrite. The hub, OAuth provider, SDK, and callback listener are real.
describe("OAuth ownership through the HTTP boundary", () => {
    beforeEach(() => nock.enableNetConnect(/^(127\.0\.0\.1|localhost)(:|$)/));
    afterEach(() => nock.disableNetConnect());
    // Invariant: McpOAuthPanelSettle. A real toast approval controls the browser and token request.
    it.each(["authenticate", "dismiss", "timeout"])("settles a real hub after toast %s", async (outcome) => {
        const approve = outcome === "authenticate";
        const timer = global.setTimeout;
        const timeout = vi
            .spyOn(global, "setTimeout")
            .mockImplementation((callback, delay, ...args) => timer(callback, outcome === "timeout" && delay === OAUTH_FLOW_TIMEOUT_MS ? 200 : delay, ...args));
        const harness = await startHarness({ testMode: false });
        // The runtime overload returns a string label; the VS Code type exposes its MessageItem overload.
        const choose = vi.fn(async (_message, ...items) => approve ? items.find((item) => item === t("mcp:oauth.flow.authenticateButton")) : undefined);
        Object.assign(vscode.window, { showInformationMessage: choose });
        try {
            const ready = harness.hub.waitUntilReady();
            if (approve)
                await ready;
            if (!approve) {
                await vi.waitFor(() => expect(vscode.window.showInformationMessage).toHaveBeenCalled());
                expect(harness.count("token")).toBe(0);
                expect(vscode.env.openExternal).not.toHaveBeenCalled();
                if (outcome === "dismiss")
                    harness.cancel();
            }
            await harness.settle();
            await ready;
            expect(harness.hub.connections[0]?.server.status).toBe(approve ? "connected" : "disconnected");
            expect(harness.count("token")).toBe(approve ? 1 : 0);
            expect(vscode.env.openExternal).toHaveBeenCalledTimes(approve ? 1 : 0);
        }
        finally {
            vi.mocked(vscode.window.showInformationMessage).mockReset();
            await harness.close();
            timeout.mockRestore();
        }
    });
    it.each(["browser", "exchange", "reconnect"].flatMap((phase) => [
        "accept",
        "delete",
        "disable",
        "dispose",
        "cancel",
        ...(phase === "reconnect" ? ["cancel-delete"] : []),
    ].map((action) => ({ phase, action }))))("$action during $phase does not restore a removed or disabled server", async ({ phase, action }) => {
        const entered = deferred();
        const release = deferred();
        const hold = async () => {
            entered.resolve();
            await release.promise;
        };
        const harness = await startHarness({
            onBrowser: phase === "browser" ? hold : undefined,
            onToken: phase === "exchange" ? hold : undefined,
            onRequest: async (method, token) => {
                if (phase === "reconnect" && method === "initialize" && token === "accepted")
                    await hold();
            },
        });
        const { hub, panelRows } = harness;
        try {
            await hub.waitUntilReady();
            await entered.promise;
            const before = harness.count("initialize");
            if (action === "delete")
                await hub.deleteConnection("local", "global");
            if (action === "disable")
                await hub.toggleServerDisabled("local", true, "global");
            if (action === "dispose")
                await hub.dispose();
            if (action === "cancel" || action === "cancel-delete")
                harness.cancel();
            if (action === "cancel-delete")
                await hub.deleteConnection("local", "global");
            release.resolve();
            await harness.settle();
            // A late code exchange must not save a token for a flow that ended.
            if (phase === "exchange" && action !== "accept")
                expect(harness.values.size).toBe(0);
            if (action === "accept") {
                expect(hub.connections[0]?.server.status).toBe("connected");
                if (phase === "reconnect")
                    expect(harness.count("initialize")).toBe(before);
                else
                    expect(harness.count("initialize")).toBeGreaterThan(before);
            }
            else {
                expect(harness.count("initialize")).toBe(before);
                if (action === "disable")
                    expect(hub.connections[0]?.server.disabled).toBe(true);
                else if (action === "cancel") {
                    expect(hub.connections).toHaveLength(1);
                    expect(hub.connections[0]?.server.status).toBe("disconnected");
                    expect(hub.connections[0]?.server.disabled).not.toBe(true);
                    expect(hub.connections[0]?.server.error).toBe(t("mcp:oauth.flow.cancelled"));
                    await vi.waitFor(() => expect(panelRows.at(-1)?.[0]).toMatchObject({
                        name: "local",
                        status: "disconnected",
                        error: hub.connections[0]?.server.error,
                    }), { timeout: 5000 });
                    if (phase === "reconnect") {
                        harness.resetCancellation();
                        await hub.restartConnection("local", "global");
                        await vi.waitFor(() => expect(hub.connections[0]?.server.status).toBe("connected"));
                    }
                }
                else
                    expect(hub.connections).toHaveLength(0);
            }
        }
        finally {
            release.resolve();
            await harness.close();
        }
    }, 15000);
    // Invariant: McpServerToggle.DisabledStays. The flag blocks continuations while the write is pending.
    it.each(["disable", "delete"])("%s while the disable write is pending does not reconnect", async (action) => {
        const entered = deferred();
        const release = deferred();
        const exchange = deferred();
        const held = deferred();
        const harness = await startHarness({
            onToken: async () => {
                entered.resolve();
                await release.promise;
            },
        });
        const { hub } = harness;
        const write = hub["updateServerConfig"].bind(hub);
        hub["updateServerConfig"] = async (...args) => {
            held.resolve();
            await exchange.promise;
            await write(...args);
        };
        try {
            await entered.promise;
            const before = harness.count("initialize");
            const toggle = hub.toggleServerDisabled("local", true, "global");
            await held.promise;
            if (action === "delete")
                await hub.deleteConnection("local", "global");
            release.resolve();
            await harness.settle();
            expect(harness.count("initialize")).toBe(before);
            exchange.resolve();
            await toggle;
            expect(harness.count("initialize")).toBe(before);
            expect(hub.connections).toHaveLength(action === "delete" ? 0 : 1);
        }
        finally {
            release.resolve();
            exchange.resolve();
            await harness.close();
        }
    }, 15000);
    it("runs discovery again when a server that skipped discovery requires OAuth", async () => {
        const harness = await startHarness({ knownNonOAuth: true });
        const reconnect = vi.spyOn(harness.hub, "reconnectOAuthConnection");
        try {
            await harness.hub.waitUntilReady();
            // The first reconnect has no flow. It is the rediscovery step.
            expect(reconnect.mock.calls[0]).toHaveLength(2);
        }
        finally {
            await harness.close();
        }
    }, 15000);
    // The rediscovery reconnect has no flow, so only the removal revision can stop it.
    it("does not reconnect a server that is deleted during the rediscovery cleanup", async () => {
        const harness = await startHarness({ knownNonOAuth: true });
        const { hub } = harness;
        const reconnect = hub["reconnectOAuthConnection"].bind(hub);
        const removals = [];
        hub["reconnectOAuthConnection"] = (connection, config, flow) => {
            const close = connection.transport.close.bind(connection.transport);
            if (!flow) {
                connection.transport.close = async () => {
                    connection.transport.close = close;
                    // A user delete is a later event, so it arrives while the cleanup is pending.
                    await Promise.resolve();
                    removals.push(hub.deleteConnection("local", "global"));
                    await close();
                };
            }
            return reconnect(connection, config, flow);
        };
        try {
            await hub.waitUntilReady();
            expect(removals).toHaveLength(1);
            expect(hub.connections).toHaveLength(0);
            // Only the first connect sends a request.
            expect(harness.count("initialize")).toBe(1);
        }
        finally {
            await harness.close();
        }
    }, 15000);
    it("keeps the new row connected when the replaced transport closes late", async () => {
        const harness = await startHarness({ savedToken: "stale" });
        const { hub } = harness;
        try {
            await hub.waitUntilReady();
            const old = hub.connections[0];
            if (old?.type !== "connected")
                throw new Error("Missing connection");
            const onclose = old.transport.onclose;
            await hub.restartConnection("local", "global");
            await harness.settle();
            await vi.waitFor(() => expect(hub.connections[0]?.server.status).toBe("connected"));
            const posts = harness.panelRows.length;
            onclose?.();
            expect(hub.connections[0]?.server.status).toBe("connected");
            expect(harness.panelRows).toHaveLength(posts);
        }
        finally {
            await harness.close();
        }
    }, 15000);
    // Invariant: McpOAuthRefreshToken.NoLeak. The real SDK cannot refresh, so a 401 cannot start a loop.
    it("does not refresh or loop when the SSE request returns HTTP 401", async () => {
        const harness = await startHarness({ savedToken: "stale", getStatus: 401 });
        try {
            harness.values.get(harness.url).tokens.refresh_token = "secret";
            await harness.hub.restartConnection("local", "global");
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(harness.count("token")).toBe(0);
            expect(harness.count("GET")).toBeLessThanOrEqual(3);
        }
        finally {
            await harness.close();
        }
    }, 15000);
    // Invariant: McpOAuthFlowContinuation.NoStaleWrite. A tool call is retried only after an accepted sign-in.
    it.each(["accept", "cancel", "delete", "disable", "abort"])("%s during the sign-in that a rejected tool call starts", async (action) => {
        const entered = deferred();
        const release = deferred();
        let rejectTool = false;
        let browsers = 0;
        const harness = await startHarness({
            onBrowser: async () => {
                if (++browsers === 1)
                    return;
                entered.resolve();
                await release.promise;
            },
            onRequest: async (method) => {
                if (method !== "tools/call" || !rejectTool)
                    return;
                rejectTool = false;
                harness.values.delete(harness.url);
                return 401;
            },
        });
        const { hub } = harness;
        try {
            await hub.waitUntilReady();
            await harness.settle();
            await vi.waitFor(() => expect(hub.connections[0]?.server.status).toBe("connected"));
            rejectTool = true;
            let aborted = false;
            const call = hub
                .callTool("local", "tool", {}, "global", () => aborted)
                .then(() => "resolved", () => "rejected");
            await entered.promise;
            if (action === "cancel")
                harness.cancel();
            if (action === "delete")
                await hub.deleteConnection("local", "global");
            if (action === "disable")
                await hub.toggleServerDisabled("local", true, "global");
            aborted = action === "abort";
            release.resolve();
            expect(await call).toBe(action === "accept" ? "resolved" : "rejected");
            expect(harness.count("tools/call")).toBe(action === "accept" ? 2 : 1);
            await harness.settle();
        }
        finally {
            release.resolve();
            await harness.close();
        }
    }, 15000);
    // A server that is still in setup has no row. A removal must stop that attempt too.
    it.each([
        ["deleted", (hub) => hub.deleteConnection("local", "global")],
        ["removed from the settings", (hub) => hub.updateServerConnections({}, "global")],
    ])("does not connect a server that is %s during setup", async (_label, remove) => {
        const entered = deferred();
        const release = deferred();
        const harness = await startHarness({
            onDiscovery: async () => {
                entered.resolve();
                await release.promise;
            },
        });
        try {
            await entered.promise;
            await remove(harness.hub);
            release.resolve();
            await harness.hub.waitUntilReady();
            await harness.settle();
            expect(harness.hub.connections).toHaveLength(0);
            expect(harness.count("initialize")).toBe(0);
        }
        finally {
            release.resolve();
            await harness.close();
        }
    }, 15000);
    // Invariants: McpOAuthPanelSettle.Settled, PanelMatches, and RowKept.
    it.each(["after the new row", "before the new row"])("posts a disconnected row when the reconnect fails %s", async (point) => {
        let fail = () => { };
        const harness = await startHarness({
            onToken: async () => fail(),
            onRequest: async (method, token) => point === "after the new row" && method === "initialize" && token === "accepted" ? 500 : undefined,
        });
        if (point === "before the new row") {
            fail = () => harness.storage.hasOAuthData.mockRejectedValueOnce(new Error("storage unavailable"));
        }
        try {
            await harness.hub.waitUntilReady();
            await harness.settle();
            expect(harness.hub.connections).toHaveLength(1);
            expect(harness.hub.connections[0]?.server.status).toBe("disconnected");
            expect(harness.hub.connections[0]?.server.error).toBeTruthy();
            await vi.waitFor(() => expect(harness.panelRows.at(-1)?.[0]).toMatchObject({ name: "local", status: "disconnected" }));
        }
        finally {
            await harness.close();
        }
    }, 15000);
    it("keeps the sign-in successful when a panel update fails", async () => {
        const harness = await startHarness();
        const { hub } = harness;
        const notify = hub["notifyWebviewOfServerChanges"].bind(hub);
        let rejected = 0;
        hub["notifyWebviewOfServerChanges"] = async () => {
            // Fail each update that follows the token exchange.
            if (harness.count("token")) {
                rejected++;
                throw new Error("panel closed");
            }
            await notify();
        };
        try {
            await hub.waitUntilReady();
            await harness.settle();
            expect(rejected).toBeGreaterThan(0);
            expect(hub.connections[0]?.server.status).toBe("connected");
            await expect(Promise.all([hub.callTool("local", "tool", {}, "global")])).resolves.toHaveLength(1);
        }
        finally {
            await harness.close();
        }
    }, 15000);
    // Invariant: McpOAuthPanelSettle.Settled. A second 401 must not join a flow that has no more work.
    it("does not stay connecting when a second 401 arrives while the retry limit error is posted", async () => {
        const harness = await startHarness({ savedToken: "stale", onRequest: async () => 401 });
        const { hub } = harness;
        const notify = hub["notifyWebviewOfServerChanges"].bind(hub);
        const joined = [];
        hub["notifyWebviewOfServerChanges"] = async () => {
            // A second 401 is a later event, so it arrives while the panel update is pending.
            await Promise.resolve();
            const connection = hub.connections[0];
            if (!joined.length && connection?.type === "connected" && connection.server.error) {
                connection.server.status = "connecting";
                joined.push(hub["_initiateOAuthFlow"]("local", "global", JSON.parse(connection.server.config), connection.authProvider, connection));
            }
            await notify();
        };
        try {
            await hub.waitUntilReady();
            await vi.waitFor(() => expect(joined).toHaveLength(1), { timeout: 12000 });
            await Promise.all(joined);
            await harness.settle();
            expect(hub.connections[0]?.server.status).toBe("disconnected");
        }
        finally {
            await harness.close();
        }
    }, 30000);
    it("stops before SDK transport creation after unsafe registration", async () => {
        const harness = await startHarness({ unsafeRegistration: true });
        try {
            await harness.hub.waitUntilReady();
            expect(harness.hub.connections[0].server.status).toBe("disconnected");
            expect(harness.hub.connections[0].server.error).toContain("Unsafe OAuth endpoint");
            expect(harness.count("initialize")).toBe(0);
            expect(harness.count("token")).toBe(0);
        }
        finally {
            await harness.close();
        }
    });
    it.each([false, true])("retains the raw URL after OAuth with negative cache=%s", async (knownNonOAuth) => {
        const harness = await startHarness({ variableUrl: true, knownNonOAuth });
        try {
            await harness.hub.waitUntilReady();
            await harness.settle();
            expect(harness.hub.connections[0].server.status).toBe("connected");
            expect(harness.count("token")).toBeGreaterThan(0);
            expect(harness.values.has(harness.url)).toBe(true);
            expect(harness.storage.getOAuthData.mock.calls.every(([key]) => key === harness.url)).toBe(true);
            expect(JSON.parse(harness.hub.connections[0].server.config).url).toContain("${env:MCP_REVIEW_PATH}");
        }
        finally {
            await harness.close();
        }
    });
    it("keeps the raw config after a connect-time token retry", async () => {
        const harness = await startHarness({
            variableUrl: true,
            savedToken: "stale",
            onRequest: async (_method, token) => (token === "stale" ? 401 : undefined),
        });
        try {
            await harness.hub.waitUntilReady();
            await vi.waitFor(() => expect(harness.hub.connections[0]?.server.status).toBe("disconnected"), {
                timeout: 20000,
            });
            expect(JSON.parse(harness.hub.connections[0].server.config).url).toContain("${env:MCP_REVIEW_PATH}");
        }
        finally {
            await harness.close();
        }
    }, 30000);
    // A raw config keeps its variables across initial sign-in and a tool-triggered retry.
    it("expands OAuth identity at use while retaining the config template", async () => {
        let rejected = false;
        const harness = await startHarness({
            variableUrl: true,
            onRequest: async (method) => {
                if (method === "tools/call" && !rejected) {
                    rejected = true;
                    return 401;
                }
                return undefined;
            },
        });
        try {
            await harness.hub.waitUntilReady();
            await harness.settle();
            await harness.hub.callTool("local", "example", {}, "global");
            await harness.settle();
            expect(harness.values.has(harness.url)).toBe(true);
            expect([...harness.values.keys()].some((key) => key.includes("${env:MCP_REVIEW_PATH}"))).toBe(false);
            expect(JSON.parse(harness.hub.connections[0].server.config).url).toContain("${env:MCP_REVIEW_PATH}");
        }
        finally {
            await harness.close();
        }
    });
});
//# sourceMappingURL=mcp-oauth-ownership.integration.spec.js.map