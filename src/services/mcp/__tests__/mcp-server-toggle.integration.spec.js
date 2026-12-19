import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import delay from "delay";
import * as vscode from "vscode";
import { safeWriteJson } from "../../../utils/safeWriteJson";
import { McpHub } from "../McpHub";
import { getMcpOAuthStorageKey } from "../SecretStorageService";
vi.mock("../../../utils/safeWriteJson", async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, safeWriteJson: vi.fn(actual.safeWriteJson) };
});
vi.mock("delay", () => ({ default: vi.fn(async () => { }) }));
vi.mock("vscode", () => ({
    workspace: {
        createFileSystemWatcher: vi.fn(() => ({
            onDidChange: vi.fn(),
            onDidCreate: vi.fn(),
            onDidDelete: vi.fn(),
            dispose: vi.fn(),
        })),
        onDidSaveTextDocument: () => ({ dispose: vi.fn() }),
        onDidChangeWorkspaceFolders: () => ({ dispose: vi.fn() }),
        workspaceFolders: [],
    },
    RelativePattern: vi.fn(),
    Disposable: { from: vi.fn(() => ({ dispose: vi.fn() })) },
    window: { showErrorMessage: vi.fn(), showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
}));
/** Starts a real hub with one stdio server that exits at once, so no test needs a live server. */
async function startHub(onStarting, initialSource = "global") {
    const directory = await mkdtemp(join(tmpdir(), "mcp-toggle-"));
    const settings = join(directory, "mcp_settings.json");
    const config = { command: process.execPath, args: ["-e", ""] };
    await writeFile(settings, JSON.stringify({ mcpServers: { local: { ...config, disabled: true } } }));
    let initialSettings = settings;
    if (initialSource === "project") {
        await mkdir(join(directory, ".roo"));
        initialSettings = join(directory, ".roo", "mcp.json");
        await writeFile(initialSettings, await readFile(settings));
        await writeFile(settings, JSON.stringify({ mcpServers: {} }));
    }
    // The extension double supplies settings, panel updates, and the extension version.
    const provider = {
        cwd: directory,
        ensureSettingsDirectoryExists: async () => directory,
        postMessageToWebview: vi.fn(),
        getState: async () => ({ mcpEnabled: true }),
        context: { extension: { packageJSON: { version: "1" } } },
    };
    const hub = new McpHub(provider);
    await onStarting?.(hub, initialSettings);
    await hub.waitUntilReady();
    return {
        hub,
        saved: async () => JSON.parse(await readFile(settings, "utf8")).mcpServers,
        settings,
        directory,
        close: async () => {
            await hub.dispose();
            await rm(directory, { recursive: true, force: true });
        },
    };
}
// Invariants: McpServerToggle.Consistent, DisabledStays, and NotStuck.
describe("MCP server toggle and restart", () => {
    let harness;
    beforeEach(async () => {
        vi.mocked(safeWriteJson).mockClear();
        harness = await startHub();
    });
    afterEach(async () => {
        await harness.close();
    });
    const row = () => harness.hub.connections.find((connection) => connection.server.name === "local").server;
    /** Puts a row in the "connecting" state, as during OAuth setup. */
    const setConnecting = async () => {
        await writeFile(harness.settings, JSON.stringify({ mcpServers: { local: { command: "x" } } }));
        row().disabled = false;
        row().status = "connecting";
    };
    it("keeps the saved value after two failed disables", async () => {
        await setConnecting();
        vi.mocked(safeWriteJson).mockRejectedValue(new Error("disk full"));
        const results = await Promise.allSettled([
            harness.hub.toggleServerDisabled("local", true, "global"),
            harness.hub.toggleServerDisabled("local", true, "global"),
        ]);
        vi.mocked(safeWriteJson).mockReset();
        expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
        expect(row().disabled).not.toBe(true);
    });
    it("does not leave the row connecting after a failed disable", async () => {
        await setConnecting();
        vi.mocked(safeWriteJson).mockRejectedValueOnce(new Error("disk full"));
        await expect(harness.hub.toggleServerDisabled("local", true, "global")).rejects.toThrow("disk full");
        expect(row().status).toBe("disconnected");
        expect(row().error).toContain("disk full");
    });
    it("applies two toggles in the order of the requests", async () => {
        const write = vi.mocked(safeWriteJson).getMockImplementation();
        vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
            await new Promise((resolve) => setTimeout(resolve, 100));
            await write(...args);
        });
        await Promise.all([
            harness.hub.toggleServerDisabled("local", false, "global"),
            harness.hub.toggleServerDisabled("local", true, "global"),
        ]);
        expect((await harness.saved()).local.disabled).toBe(true);
        expect(harness.hub.connections).toHaveLength(1);
        expect(row()).toMatchObject({ disabled: true, status: "disconnected" });
    });
    it("keeps a server disabled when the disable arrives during the restart delay", async () => {
        await harness.hub.toggleServerDisabled("local", false, "global");
        vi.mocked(delay).mockImplementationOnce(async () => {
            await harness.hub.toggleServerDisabled("local", true, "global");
        });
        await harness.hub.restartConnection("local", "global");
        expect((await harness.saved()).local.disabled).toBe(true);
        expect(row()).toMatchObject({ disabled: true, status: "disconnected" });
    }, 15000);
    // Restart must clear the same expanded identity that connection setup uses.
    it.each([false, true].flatMap((variableUrl) => [false, true].map((variableClient) => ({ variableUrl, variableClient }))))("clears restart credentials with URL variable=$variableUrl and client variable=$variableClient", async ({ variableUrl, variableClient }) => {
        vi.stubEnv("MCP_RESTART_PATH", "mcp");
        vi.stubEnv("MCP_RESTART_CLIENT", "registered-client");
        try {
            const config = {
                type: "streamable-http",
                url: variableUrl ? "https://example.com/${env:MCP_RESTART_PATH}" : "https://example.com/mcp",
                oauth: { clientId: variableClient ? "${env:MCP_RESTART_CLIENT}" : "registered-client" },
            };
            row().config = JSON.stringify(config);
            row().disabled = false;
            const key = getMcpOAuthStorageKey("https://example.com/mcp", "registered-client");
            const credentials = new Map([[key, "bad-token"]]);
            const storage = {
                deleteOAuthData: vi.fn(async (url, clientId) => {
                    credentials.delete(getMcpOAuthStorageKey(url, clientId));
                }),
            };
            // Restart only calls deleteOAuthData; mocked connection setup does not use other storage methods.
            harness.hub["secretStorage"] = storage;
            const connect = vi.fn(harness.hub["connectToServer"]).mockResolvedValue(undefined);
            harness.hub["connectToServer"] = connect;
            await harness.hub.restartConnection("local", "global");
            expect(storage.deleteOAuthData).toHaveBeenCalledExactlyOnceWith("https://example.com/mcp", "registered-client");
            expect(credentials.has(key)).toBe(false);
            expect(connect).toHaveBeenCalledWith("local", expect.objectContaining(config), "global");
        }
        finally {
            vi.unstubAllEnvs();
        }
    });
    it("keeps a setting that another writer saved before the toggle write", async () => {
        const write = vi.mocked(safeWriteJson).getMockImplementation();
        vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
            const current = await harness.saved();
            await writeFile(harness.settings, JSON.stringify({ mcpServers: { ...current, other: { command: "y" } } }));
            await write(...args);
        });
        await harness.hub.toggleServerDisabled("local", true, "global");
        expect(Object.keys(await harness.saved())).toEqual(["local", "other"]);
    });
    it("does not add a server that the settings file no longer has", async () => {
        await writeFile(harness.settings, JSON.stringify({ mcpServers: {} }));
        await expect(harness.hub.toggleServerDisabled("local", true, "global")).rejects.toThrow("not found");
        expect(await harness.saved()).toEqual({});
    });
});
// Invariants: McpSettingsWriters.KeepToggle, NoPhantom, McpSettingsApply.CurrentTimeout, AppliedEdit.
describe("MCP settings writer properties", () => {
    it.each(["delete", "tool"])("keeps a toggle that commits before the %s writer lock", async (writer) => {
        const harness = await startHub();
        try {
            const before = await harness.saved();
            before.local.disabled = false;
            before.local.customField = "keep";
            before.sibling = { command: "node", disabled: true };
            await writeFile(harness.settings, JSON.stringify({ mcpServers: before }));
            await harness.hub.updateServerConnections(before, "global");
            const write = vi.mocked(safeWriteJson).getMockImplementation();
            vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
                const latest = await harness.saved();
                latest.local.disabled = true;
                await writeFile(harness.settings, JSON.stringify({ mcpServers: latest }));
                await write(...args);
            });
            if (writer === "delete")
                await harness.hub.deleteServer("sibling", "global");
            else
                await harness.hub.toggleToolAlwaysAllow("local", "global", "example", true);
            expect((await harness.saved()).local).toMatchObject({ disabled: true, customField: "keep" });
        }
        finally {
            await harness.close();
        }
    });
    it.each([true, false])("does not create a missing server for tool add=%s", async (add) => {
        const harness = await startHub();
        try {
            await writeFile(harness.settings, JSON.stringify({ mcpServers: {} }));
            await expect(harness.hub.toggleToolAlwaysAllow("local", "global", "example", add)).rejects.toThrow("not found in config");
            expect(await harness.saved()).toEqual({});
        }
        finally {
            await harness.close();
        }
    });
    it.each([30, 120])("updates the runtime timeout to %s", async (timeout) => {
        const harness = await startHub();
        try {
            await harness.hub.updateServerTimeout("local", timeout, "global");
            expect(JSON.parse(harness.hub.connections[0].server.config).timeout).toBe(timeout);
            expect((await harness.saved()).local.timeout).toBe(timeout);
        }
        finally {
            await harness.close();
        }
    });
    it.each(["alwaysAllow", "disabledTools"])("merges concurrent %s edits from the locked value", async (listName) => {
        const harness = await startHub();
        try {
            const edit = (tool) => listName === "alwaysAllow"
                ? harness.hub.toggleToolAlwaysAllow("local", "global", tool, true)
                : harness.hub.toggleToolEnabledForPrompt("local", "global", tool, false);
            await Promise.all([edit("first"), edit("second")]);
            expect((await harness.saved()).local[listName]).toEqual(expect.arrayContaining(["first", "second"]));
            expect(JSON.parse(harness.hub.connections[0].server.config)[listName]).toEqual(expect.arrayContaining(["first", "second"]));
        }
        finally {
            await harness.close();
        }
    });
    it("checks its own completed settings write without reconnecting", async () => {
        const harness = await startHub();
        try {
            const config = await harness.saved();
            config.local.disabled = false;
            config.local.env = { MCP_REVIEW: "${env:PATH}" };
            config.local.watchPaths = [join(harness.settings, "..", "watched")];
            await writeFile(harness.settings, JSON.stringify({ mcpServers: config }));
            await harness.hub.updateServerConnections(config, "global");
            await harness.hub.updateServerTimeout("local", 120, "global");
            const connection = harness.hub.connections[0];
            const watchers = [...harness.hub["fileWatchers"].values()].flat();
            expect(watchers.length).toBeGreaterThan(0);
            const update = vi.spyOn(harness.hub, "updateServerConnections");
            await harness.hub["handleConfigFileChange"](harness.settings, "global");
            expect(update).toHaveBeenCalled();
            expect(harness.hub.connections[0]).toBe(connection);
            expect([...harness.hub["fileWatchers"].values()].flat()).toEqual(watchers);
            expect(JSON.parse(harness.hub.connections[0].server.config).timeout).toBe(120);
        }
        finally {
            await harness.close();
        }
    });
    // Invariants: AppliedEdit and RecreatedVisible. A local write must not hide disk content.
    it.each(["merged", "recreated", "read-error"])("applies an external edit after %s", async (event) => {
        const harness = await startHub();
        try {
            const config = await harness.saved();
            config.local.alwaysAllow = ["external"];
            config.sibling = { command: process.execPath, disabled: true };
            await writeFile(harness.settings, JSON.stringify({ custom: true, mcpServers: config }));
            await harness.hub.updateServerTimeout("local", 120, "global");
            const content = await readFile(harness.settings, "utf8");
            if (event !== "merged") {
                await rm(harness.settings);
                if (event === "read-error")
                    await harness.hub["handleConfigFileChange"](harness.settings, "global");
                else
                    await harness.hub.deleteConnection("local", "global");
                await writeFile(harness.settings, content);
            }
            await harness.hub["handleConfigFileChange"](harness.settings, "global");
            expect(harness.hub.connections.map((connection) => connection.server.name)).toEqual(expect.arrayContaining(["local", "sibling"]));
            expect(JSON.parse(harness.hub.connections.find((connection) => connection.server.name === "local").server.config)).toMatchObject({
                alwaysAllow: ["external"],
                timeout: 120,
            });
            expect(JSON.parse(await readFile(harness.settings, "utf8"))).toHaveProperty("custom", true);
        }
        finally {
            await harness.close();
        }
    });
    it.each(["disable", "revoke"])("updates the replacement row after queued %s", async (action) => {
        const harness = await startHub();
        let resume = () => { };
        const held = new Promise((resolve) => {
            resume = resolve;
        });
        let watching;
        let acting;
        try {
            const config = await harness.saved();
            config.local.disabled = false;
            config.local.alwaysAllow = ["example"];
            await writeFile(harness.settings, JSON.stringify({ mcpServers: config }));
            const original = harness.hub.updateServerConnections.bind(harness.hub);
            const apply = vi.spyOn(harness.hub, "updateServerConnections").mockImplementationOnce(async (...args) => {
                await held;
                await original(...args);
                if (action === "revoke") {
                    const current = harness.hub.connections[0];
                    current.server.tools = [{ name: "example", alwaysAllow: true }];
                    if (current.type !== "connected")
                        throw new Error("Expected a transport row");
                    vi.spyOn(current.client, "request").mockResolvedValue({
                        tools: [{ name: "example", inputSchema: { type: "object" } }],
                    });
                }
            });
            const old = harness.hub.connections[0];
            watching = harness.hub["handleConfigFileChange"](harness.settings, "global");
            await vi.waitFor(() => expect(apply).toHaveBeenCalled());
            const enqueue = vi.spyOn(harness.hub["configLocks"].global, "runExclusive");
            acting =
                action === "disable"
                    ? harness.hub.toggleServerDisabled("local", true, "global")
                    : harness.hub.toggleToolAlwaysAllow("local", "global", "example", false);
            await vi.waitFor(() => expect(enqueue).toHaveBeenCalled());
            resume();
            await Promise.all([watching, acting]);
            expect(harness.hub.connections[0]).not.toBe(old);
            if (action === "disable")
                expect(harness.hub.connections[0].server.disabled).toBe(true);
            else
                expect(harness.hub.connections[0].server.tools).toEqual([
                    expect.objectContaining({ name: "example", alwaysAllow: false }),
                ]);
        }
        finally {
            resume();
            await Promise.allSettled([watching, acting]);
            await harness.close();
        }
    });
    it("keeps unknown document keys when deleting a server", async () => {
        const harness = await startHub();
        try {
            await writeFile(harness.settings, JSON.stringify({ custom: { keep: true }, mcpServers: await harness.saved() }));
            await harness.hub.deleteServer("local", "global");
            expect(JSON.parse(await readFile(harness.settings, "utf8"))).toEqual({
                custom: { keep: true },
                mcpServers: {},
            });
        }
        finally {
            await harness.close();
        }
    });
    it.each(["global", "project"])("recovers the %s queue and retains the newest operation", async (source) => {
        const harness = await startHub();
        let resume = () => { };
        const held = new Promise((resolve) => {
            resume = resolve;
        });
        try {
            const events = [];
            const first = harness.hub["withConfigOperation"](source, async () => {
                throw new Error("first failed");
            });
            const rejected = expect(first).rejects.toThrow("first failed");
            const second = harness.hub["withConfigOperation"](source, async () => {
                events.push(2);
                await held;
            });
            const third = harness.hub["withConfigOperation"](source, async () => {
                events.push(3);
            });
            await rejected;
            await vi.waitFor(() => expect(events).toEqual([2]));
            expect(harness.hub["configLocks"][source].isLocked()).toBe(true);
            await harness.hub["withConfigOperation"](source === "global" ? "project" : "global", async () => {
                events.push(0);
            });
            expect(events).toEqual([2, 0]);
            resume();
            await Promise.all([second, third]);
            expect(events).toEqual([2, 0, 3]);
            expect(harness.hub["configLocks"][source].isLocked()).toBe(false);
        }
        finally {
            resume();
            await harness.close();
        }
    });
    it
        .skipIf(process.platform === "win32")
        .each(["timeout", "disable", "tool", "delete"].flatMap((writer) => [true, false].map((inside) => ({ writer, inside }))))("checks a project $writer inside=$inside", async ({ writer, inside }) => {
        const harness = await startHub();
        const outside = await mkdtemp(join(tmpdir(), "mcp-outside-"));
        try {
            const target = join(inside ? harness.directory : outside, "mcp.json");
            const content = JSON.stringify({ mcpServers: await harness.saved() });
            await writeFile(target, content);
            await mkdir(join(harness.directory, ".roo"));
            await symlink(target, join(harness.directory, ".roo", "mcp.json"));
            await harness.hub.updateServerConnections(await harness.saved(), "project");
            const operation = writer === "timeout"
                ? harness.hub.updateServerTimeout("local", 120, "project")
                : writer === "disable"
                    ? harness.hub.toggleServerDisabled("local", true, "project")
                    : writer === "tool"
                        ? harness.hub.toggleToolAlwaysAllow("local", "project", "example", false)
                        : harness.hub.deleteServer("local", "project");
            if (!inside) {
                await expect(operation).rejects.toThrow("outside the allowed root");
                expect(await readFile(target, "utf8")).toBe(content);
            }
            else {
                await operation;
                const saved = JSON.parse(await readFile(target, "utf8")).mcpServers;
                if (writer === "timeout")
                    expect(saved.local.timeout).toBe(120);
                else if (writer === "disable")
                    expect(saved.local.disabled).toBe(true);
                else if (writer === "tool")
                    expect(saved.local.alwaysAllow).not.toContain("example");
                else
                    expect(saved).not.toHaveProperty("local");
            }
        }
        finally {
            await harness.close();
            await rm(outside, { recursive: true, force: true });
        }
    });
    it.each([null, [], { mcpServers: [] }, { mcpServers: { local: null } }])("keeps invalid delete input %j", async (input) => {
        const harness = await startHub();
        try {
            const content = JSON.stringify(input);
            await writeFile(harness.settings, content);
            await expect(harness.hub.deleteServer("local", "global")).rejects.toThrow("Invalid config structure");
            expect(await readFile(harness.settings, "utf8")).toBe(content);
        }
        finally {
            await harness.close();
        }
    });
    it("keeps global watchers when removing a project server with the same name", async () => {
        const harness = await startHub();
        try {
            const config = await harness.saved();
            config.local.disabled = false;
            config.local.watchPaths = [join(harness.directory, "watched")];
            await harness.hub.updateServerConnections(config, "global");
            const globalWatchers = [...harness.hub["fileWatchers"].values()].flat();
            expect(globalWatchers.length).toBeGreaterThan(0);
            await harness.hub.updateServerConnections(config, "project");
            await harness.hub.deleteConnection("local", "project");
            expect([...harness.hub["fileWatchers"].values()].flat()).toEqual(globalWatchers);
        }
        finally {
            await harness.close();
        }
    });
    // Accepted contract: a same-source action waits until watcher connection setup finishes.
    it.each(["disable", "delete"])("waits for a slow sibling connection before %s", async (action) => {
        const harness = await startHub();
        let resume = () => { };
        const held = new Promise((resolve) => {
            resume = resolve;
        });
        let watching;
        let acting;
        try {
            const config = await harness.saved();
            config.local.disabled = false;
            const row = harness.hub.connections[0].server;
            row.disabled = false;
            row.config = JSON.stringify(config.local);
            const connect = harness.hub["connectToServer"].bind(harness.hub);
            let started = false;
            harness.hub["connectToServer"] = vi.fn(async (name, ...args) => {
                if (name !== "slow")
                    return connect(name, ...args);
                started = true;
                await held;
            });
            await writeFile(harness.settings, JSON.stringify({
                mcpServers: {
                    slow: { command: process.execPath, args: ["-e", ""] },
                    ...config,
                },
            }));
            watching = harness.hub["handleConfigFileChange"](harness.settings, "global");
            await vi.waitFor(() => expect(started).toBe(true));
            let completed = false;
            acting = (action === "disable"
                ? harness.hub.toggleServerDisabled("local", true, "global")
                : harness.hub.deleteServer("local", "global")).then(() => {
                completed = true;
            });
            await new Promise((resolve) => setTimeout(resolve, 50));
            const completedWhileConnecting = completed;
            resume();
            await Promise.all([watching, acting]);
            expect(completedWhileConnecting).toBe(false);
            if (action === "disable")
                expect((await harness.saved()).local.disabled).toBe(true);
            else
                expect(await harness.saved()).not.toHaveProperty("local");
        }
        finally {
            resume();
            await Promise.allSettled([watching, acting]);
            await harness.close();
        }
    });
    // Invariant: OrderedApply. A write waits for the older watcher apply to finish.
    it.each(["timeout", "delete"])("keeps a newer %s after an in-flight watcher apply", async (writer) => {
        const harness = await startHub();
        try {
            const original = harness.hub.updateServerConnections.bind(harness.hub);
            let release = () => { };
            const held = new Promise((resolve) => {
                release = resolve;
            });
            const apply = vi.spyOn(harness.hub, "updateServerConnections").mockImplementationOnce(async (...args) => {
                await held;
                await original(...args);
            });
            const watching = harness.hub["handleConfigFileChange"](harness.settings, "global");
            await vi.waitFor(() => expect(apply).toHaveBeenCalled());
            let completed = false;
            const operation = writer === "timeout"
                ? harness.hub.updateServerTimeout("local", 120, "global")
                : harness.hub.deleteServer("local", "global");
            const writing = operation.then(() => {
                completed = true;
            });
            await new Promise((resolve) => setTimeout(resolve, 50));
            const finishedBeforeApply = completed;
            release();
            await Promise.all([watching, writing]);
            expect(finishedBeforeApply).toBe(false);
            if (writer === "timeout") {
                expect(JSON.parse(harness.hub.connections[0].server.config).timeout).toBe(120);
                expect((await harness.saved()).local.timeout).toBe(120);
            }
            else {
                expect(harness.hub.connections).toHaveLength(0);
                expect(await harness.saved()).toEqual({});
            }
        }
        finally {
            await harness.close();
        }
    });
    it.each(["missing", "malformed"].flatMap((input) => ["update", "delete"].map((writer) => ({ input, writer }))))("handles $input settings during $writer without changing the row", async ({ input, writer }) => {
        const harness = await startHub();
        try {
            const before = harness.hub.connections[0].server.config;
            if (input === "missing")
                await rm(harness.settings);
            else
                await writeFile(harness.settings, "{");
            const operation = writer === "update"
                ? harness.hub.updateServerTimeout("local", 120, "global")
                : harness.hub.deleteServer("local", "global");
            if (input === "missing" && writer === "delete") {
                await operation;
                expect(await harness.saved()).toEqual({});
            }
            else
                await expect(operation).rejects.toThrow();
            expect(harness.hub.connections[0].server.config).toBe(before);
            if (input === "malformed")
                expect(await readFile(harness.settings, "utf8")).toBe("{");
        }
        finally {
            await harness.close();
        }
    });
    it("does not rewrite settings when a server is already absent", async () => {
        const harness = await startHub();
        try {
            const content = '{ "custom": true, "mcpServers": {} }';
            await writeFile(harness.settings, content);
            await harness.hub.deleteServer("local", "global");
            expect(await readFile(harness.settings, "utf8")).toBe(content);
        }
        finally {
            await harness.close();
        }
    });
    it("processes an external edit immediately after a settings write", async () => {
        const harness = await startHub();
        try {
            await harness.hub.updateServerTimeout("local", 120, "global");
            const update = vi.spyOn(harness.hub, "updateServerConnections");
            const config = await harness.saved();
            config.local.timeout = 90;
            await writeFile(harness.settings, JSON.stringify({ mcpServers: config }));
            harness.hub["debounceConfigChange"](harness.settings, "global");
            await vi.waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ local: expect.objectContaining({ timeout: 90 }) }), "global"), { timeout: 2000 });
        }
        finally {
            await harness.close();
        }
    });
});
// McpConnectionOwnership keeps separate removal revisions for each name and source.
it.each(["local", "local:project", "local:global"])("keeps removal sources separate for %s", async (name) => {
    const harness = await startHub();
    try {
        await harness.hub.deleteConnection(name, "global");
        const globalRevision = harness.hub["connectionRemovals"].get(`${name}:global`);
        await harness.hub.deleteConnection(name, "project");
        expect(harness.hub["connectionRemovals"].get(`${name}:global`)).toBe(globalRevision);
        expect(harness.hub["connectionRemovals"].get(`${name}:project`)).toBe(1);
    }
    finally {
        await harness.close();
    }
});
// connectToServer, reconnectOAuthConnection and restartConnection read the revision right after the call.
it("raises the removal revision before deleteConnection yields", async () => {
    const harness = await startHub();
    try {
        const before = harness.hub["connectionRemovals"].get("local:global") ?? 0;
        const removal = harness.hub.deleteConnection("local", "global");
        expect(harness.hub["connectionRemovals"].get("local:global")).toBe(before + 1);
        await removal;
    }
    finally {
        await harness.close();
    }
});
// Each refresh must use both source queues and replace every row exactly once.
it("refreshes both files with new rows after pending source work", async () => {
    const harness = await startHub();
    try {
        const project = join(harness.directory, ".roo", "mcp.json");
        await mkdir(join(harness.directory, ".roo"));
        await writeFile(project, JSON.stringify({ mcpServers: { local: { command: "project", disabled: true } } }));
        await harness.hub["updateProjectMcpServers"]();
        const old = [...harness.hub.connections];
        expect(old).toHaveLength(2);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const pending = harness.hub["withConfigOperation"]("global", () => gate);
        const refresh = harness.hub.refreshAllConnections();
        await Promise.resolve();
        expect(harness.hub.connections).toEqual(old);
        release();
        await pending;
        await refresh;
        expect(harness.hub.connections).toHaveLength(2);
        expect(harness.hub.connections.map((entry) => entry.server.source).sort()).toEqual(["global", "project"]);
        for (const entry of harness.hub.connections)
            expect(old).not.toContain(entry);
    }
    finally {
        await harness.close();
    }
});
it("reloads project settings from the file", async () => {
    const harness = await startHub();
    try {
        await mkdir(join(harness.directory, ".roo"));
        const project = join(harness.directory, ".roo", "mcp.json");
        for (const command of ["first", "second"]) {
            await writeFile(project, JSON.stringify({ mcpServers: { local: { command, disabled: true } } }));
            await harness.hub["updateProjectMcpServers"]();
            const rows = harness.hub.connections.filter((entry) => entry.server.source === "project");
            expect(rows).toHaveLength(1);
            expect(JSON.parse(rows[0].server.config).command).toBe(command);
        }
    }
    finally {
        await harness.close();
    }
});
it("queues project deletion behind a pending apply", async () => {
    const harness = await startHub();
    try {
        await mkdir(join(harness.directory, ".roo"));
        const project = join(harness.directory, ".roo", "mcp.json");
        await writeFile(project, JSON.stringify({ mcpServers: { local: { command: "project", disabled: true } } }));
        await harness.hub["updateProjectMcpServers"]();
        vi.stubEnv("NODE_ENV", "development");
        Object.assign(vscode.workspace, {
            workspaceFolders: [{ uri: { fsPath: harness.directory }, name: "test", index: 0 }],
        });
        let deleted;
        vi.mocked(vscode.workspace.createFileSystemWatcher).mockReturnValueOnce({
            ignoreCreateEvents: false,
            ignoreChangeEvents: false,
            ignoreDeleteEvents: false,
            onDidChange: vi.fn(),
            onDidCreate: vi.fn(),
            onDidDelete: vi.fn((listener) => {
                deleted = listener;
                return { dispose: vi.fn() };
            }),
            dispose: vi.fn(),
        });
        await harness.hub["watchProjectMcpFile"]();
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const pending = harness.hub["withConfigOperation"]("project", () => gate);
        await rm(project);
        const deletion = deleted();
        await Promise.resolve();
        expect(harness.hub.connections.some((entry) => entry.server.source === "project")).toBe(true);
        release();
        await pending;
        await deletion;
        expect(harness.hub.connections.map((entry) => entry.server.source)).toEqual(["global"]);
    }
    finally {
        vi.unstubAllEnvs();
        Object.assign(vscode.workspace, { workspaceFolders: [] });
        vi.restoreAllMocks();
        await harness.close();
    }
});
// Startup reads an old file while a watcher receives a newer empty file.
it.each(["global", "project"])("applies an edit after the first %s load finishes", async (source) => {
    const original = McpHub.prototype.updateServerConnections;
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    let held = false;
    const update = vi.spyOn(McpHub.prototype, "updateServerConnections").mockImplementation(async function (...args) {
        const [, currentSource] = args;
        if (currentSource === source && !held) {
            held = true;
            await gate;
        }
        await original.call(this, ...args);
    });
    let harness;
    try {
        harness = await startHub(async (hub, settings) => {
            await vi.waitFor(() => expect(held).toBe(true));
            await writeFile(settings, JSON.stringify({ mcpServers: {} }));
            const edit = hub["handleConfigFileChange"](settings, source);
            // If startup has no queue, the newer apply finishes before the old load.
            await new Promise((resolve) => setTimeout(resolve, 30));
            release();
            await edit;
        }, source);
        expect(harness.hub.connections).toEqual([]);
    }
    finally {
        release();
        update.mockRestore();
        await harness?.close();
    }
});
// A project reload must wait for earlier work in the same source queue.
it("queues project reload behind pending source work", async () => {
    const harness = await startHub();
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    try {
        await mkdir(join(harness.directory, ".roo"));
        const project = join(harness.directory, ".roo", "mcp.json");
        await writeFile(project, JSON.stringify({ mcpServers: { local: { command: "project", disabled: true } } }));
        // Resolve the location without I/O so the test can observe queue entry after one microtask.
        harness.hub["getProjectMcpPath"] = async () => project;
        const apply = harness.hub["applyConfigFileChange"].bind(harness.hub);
        let applied = false;
        harness.hub["applyConfigFileChange"] = async (...args) => {
            applied = true;
            await apply(...args);
        };
        const pending = harness.hub["withConfigOperation"]("project", () => gate);
        const reload = harness.hub["updateProjectMcpServers"]();
        await Promise.resolve();
        expect(applied).toBe(false);
        release();
        await pending;
        await reload;
        expect(applied).toBe(true);
        expect(harness.hub.connections.filter((entry) => entry.server.source === "project")).toHaveLength(1);
    }
    finally {
        release();
        await harness.close();
    }
});
//# sourceMappingURL=mcp-server-toggle.integration.spec.js.map