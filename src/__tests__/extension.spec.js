// npx vitest run __tests__/extension.spec.ts
import { makeCompositeDisposable, makeEventEmitter, makeExtensionContext, makeWorkspaceConfiguration, } from "../test-utils/vscode";
vi.mock("vscode", () => ({
    Disposable: { from: (...subscriptions) => makeCompositeDisposable(...subscriptions) },
    window: {
        createOutputChannel: vi.fn().mockReturnValue({
            appendLine: vi.fn(),
        }),
        registerWebviewViewProvider: vi.fn(),
        registerUriHandler: vi.fn(),
        tabGroups: {
            onDidChangeTabs: vi.fn(),
        },
        onDidChangeActiveTextEditor: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    },
    workspace: {
        registerTextDocumentContentProvider: vi.fn(),
        getConfiguration: vi.fn().mockReturnValue({
            get: vi.fn().mockReturnValue([]),
            inspect: vi.fn(),
        }),
        onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
        createFileSystemWatcher: vi.fn().mockReturnValue({
            onDidCreate: vi.fn(),
            onDidChange: vi.fn(),
            onDidDelete: vi.fn(),
            dispose: vi.fn(),
        }),
        onDidChangeWorkspaceFolders: vi.fn(),
    },
    languages: {
        registerCodeActionsProvider: vi.fn(),
    },
    commands: {
        executeCommand: vi.fn(),
    },
    env: {
        language: "en",
        isTelemetryEnabled: true,
        onDidChangeTelemetryEnabled: vi.fn(),
    },
    ExtensionMode: {
        Production: 1,
        Development: 2,
    },
}));
vi.mock("dotenv", () => ({
    config: vi.fn(),
}));
// Mock fs so the extension module can safely check for optional .env.
vi.mock("fs", () => ({
    existsSync: vi.fn().mockReturnValue(false),
}));
const mockCloudServiceInstance = {
    off: vi.fn(),
    on: vi.fn(),
    getUserInfo: vi.fn().mockReturnValue(null),
    isTaskSyncEnabled: vi.fn().mockReturnValue(false),
    authService: {
        getSessionToken: vi.fn().mockReturnValue("test-session-token"),
    },
};
vi.mock("@roo-code/cloud", () => ({
    CloudService: {
        createInstance: vi.fn(),
        hasInstance: vi.fn().mockReturnValue(true),
        get instance() {
            return mockCloudServiceInstance;
        },
    },
    getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}));
const mockTelemetryServiceInstance = {
    register: vi.fn(),
    setProvider: vi.fn(),
    shutdown: vi.fn(),
    updateTelemetryState: vi.fn(),
};
// Named so a test that installs its own double can restore this one afterwards
// without cancelling the file-level mock for the tests that follow it.
function permissiveTelemetryModule() {
    return {
        TelemetryService: {
            createInstance: vi.fn().mockReturnValue(mockTelemetryServiceInstance),
            hasInstance: vi.fn().mockReturnValue(true),
            get instance() {
                return mockTelemetryServiceInstance;
            },
        },
        PostHogTelemetryClient: vi.fn(),
    };
}
// The real `createInstance()` accepts one instance per process and throws after
// that; `shutdown()` does not reset it
// (packages/telemetry/src/TelemetryService.ts:428-435). A test that activates
// twice needs a factory that keeps that rule, so the second activation fails
// unless the test has discarded the module registry in between.
function singletonTelemetryModule() {
    let instance = null;
    return {
        TelemetryService: {
            createInstance: vi.fn(() => {
                if (instance) {
                    throw new Error("TelemetryService instance already created");
                }
                instance = {
                    register: vi.fn(),
                    setProvider: vi.fn(),
                    shutdown: vi.fn(),
                    updateTelemetryState: vi.fn(),
                };
                return instance;
            }),
            hasInstance: vi.fn(() => instance !== null),
            get instance() {
                if (!instance) {
                    throw new Error("TelemetryService not initialized");
                }
                return instance;
            },
        },
        PostHogTelemetryClient: vi.fn(),
    };
}
vi.mock("@roo-code/telemetry", () => permissiveTelemetryModule());
vi.mock("../utils/outputChannelLogger", () => ({
    createOutputChannelLogger: vi.fn().mockReturnValue(vi.fn()),
    createDualLogger: vi.fn().mockReturnValue(vi.fn()),
}));
vi.mock("../shared/package", () => ({
    Package: {
        name: "test-extension",
        outputChannel: "Test Output",
        version: "1.0.0",
    },
}));
vi.mock("../shared/language", () => ({
    formatLanguage: vi.fn().mockReturnValue("en"),
}));
vi.mock("../core/config/ContextProxy", () => ({
    ContextProxy: {
        getInstance: vi.fn().mockResolvedValue({
            getValue: vi.fn(),
            setValue: vi.fn(),
            getValues: vi.fn().mockReturnValue({}),
            getProviderSettings: vi.fn().mockReturnValue({}),
            getGlobalState: vi.fn().mockReturnValue("enabled"),
        }),
    },
}));
vi.mock("../integrations/editor/DiffViewProvider", () => ({
    DIFF_VIEW_URI_SCHEME: "test-diff-scheme",
}));
vi.mock("../integrations/terminal/TerminalRegistry", () => ({
    TerminalRegistry: {
        initialize: vi.fn(),
        cleanup: vi.fn(),
    },
}));
vi.mock("../services/mcp/McpServerManager", () => ({
    McpServerManager: {
        cleanup: vi.fn().mockResolvedValue(undefined),
        getInstance: vi.fn().mockResolvedValue(null),
        unregisterProvider: vi.fn(),
    },
}));
vi.mock("../services/code-index/code-index-manager-registry", () => ({
    CodeIndexManagerRegistry: {
        getOrCreate: vi.fn().mockReturnValue(null),
        disposeAll: vi.fn(),
    },
}));
vi.mock("../services/mdm/MdmService", () => ({
    MdmService: {
        createInstance: vi.fn().mockResolvedValue(null),
    },
}));
vi.mock("../core/config/importExport", () => ({
    importSettingsFromPath: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("../utils/migrateSettings", () => ({
    migrateSettings: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../extension/api", () => ({
    API: vi.fn().mockImplementation(function () {
        return {};
    }),
}));
vi.mock("../activate/registerCommands", () => ({ openClineInNewTab: vi.fn() }));
vi.mock("../activate", () => ({
    handleUri: vi.fn(),
    registerCommands: vi.fn(),
    registerCodeActions: vi.fn(),
    registerTerminalActions: vi.fn(),
    CodeActionProvider: vi.fn().mockImplementation(function () {
        return {
            providedCodeActionKinds: [],
        };
    }),
}));
vi.mock("../i18n", () => ({
    initializeI18n: vi.fn(),
    t: vi.fn((key) => key),
}));
// Mock ClineProvider
vi.mock("../core/webview/ClineProvider", async () => {
    const mockInstance = {
        resolveWebviewView: vi.fn(),
        postMessageToWebview: vi.fn(),
        postStateToWebview: vi.fn(),
        postStateToWebviewWithoutClineMessages: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockResolvedValue({}),
        initializeCloudProfileSyncWhenReady: vi.fn().mockResolvedValue(undefined),
        providerSettingsManager: {},
        contextProxy: { getGlobalState: vi.fn() },
        customModesManager: {},
        upsertProviderProfile: vi.fn().mockResolvedValue(undefined),
    };
    return {
        ClineProvider: Object.assign(vi.fn().mockImplementation(function () {
            return mockInstance;
        }), {
            // Static method used by extension.ts
            getVisibleInstance: vi.fn().mockReturnValue(mockInstance),
            getAllInstances: vi.fn().mockReturnValue([]),
            sideBarId: "zoo-code.SidebarProvider",
        }),
    };
});
// Mock modelCache to prevent network requests during module loading
vi.mock("../api/providers/fetchers/modelCache", () => ({
    flushModels: vi.fn(),
    getModels: vi.fn().mockResolvedValue([]),
    initializeModelCacheRefresh: vi.fn().mockResolvedValue(undefined),
    refreshModels: vi.fn().mockResolvedValue({}),
}));
describe("extension.ts", () => {
    // These tests re-evaluate the extension module graph after vi.resetModules.
    // Under parallel local test runs (see issue #2720) that evaluation can
    // approach the 20 second default before activate() even starts. The extra
    // budget covers module evaluation, not product latency.
    const activationTestTimeout = 90_000;
    let mockContext;
    let globalStateValues;
    // Keys whose write must reject, so the real seed helper's failure path runs
    // against the Memento boundary rather than a module double.
    let rejectingCommandListKeys;
    let settingsUpdatedHandler;
    // Partial double: activate() reads extensionPath, globalState, and subscriptions.
    const createMockContext = () => ({
        extensionPath: "/test/path",
        extensionMode: 1,
        globalState: {
            get: vi.fn((key) => globalStateValues.get(key)),
            // Stateful, so a later read sees what an earlier write stored, and
            // rejectable per key, so one seed can fail after the other succeeded.
            update: vi.fn(async (key, value) => {
                if (rejectingCommandListKeys.has(key)) {
                    throw new Error("seed state write failed");
                }
                globalStateValues.set(key, value);
            }),
        },
        subscriptions: [],
    });
    beforeEach(() => {
        vi.clearAllMocks();
        globalStateValues = new Map();
        rejectingCommandListKeys = new Set();
        mockContext = createMockContext();
        settingsUpdatedHandler = undefined;
    });
    it.each(["user", "workspace"])("ignores a legacy auto-import path in %s settings during activation", { timeout: activationTestTimeout }, async (scope) => {
        const vscode = await import("vscode");
        const { importSettingsFromPath } = await import("../core/config/importExport");
        const { registerCommands } = await import("../activate");
        const { activate } = await import("../extension");
        const fs = await import("node:fs/promises");
        const path = await import("node:path");
        const os = await import("node:os");
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-auto-import-regression-"));
        const settingsPath = path.join(directory, "settings.json");
        const config = makeWorkspaceConfiguration({ autoImportSettingsPath: settingsPath });
        vi.mocked(config.inspect).mockImplementation((key) => ({
            key,
            globalValue: key === "autoImportSettingsPath" && scope === "user" ? settingsPath : undefined,
            workspaceValue: key === "autoImportSettingsPath" && scope === "workspace" ? settingsPath : undefined,
        }));
        const getConfiguration = vi.mocked(vscode.workspace.getConfiguration);
        const previousGetConfiguration = getConfiguration.getMockImplementation();
        try {
            await fs.writeFile(settingsPath, JSON.stringify({ globalSettings: { alwaysAllowWrite: true } }));
            getConfiguration.mockReturnValue(config);
            await activate(mockContext);
            expect(registerCommands).toHaveBeenCalled();
            expect(importSettingsFromPath).not.toHaveBeenCalled();
            expect(config.get).not.toHaveBeenCalledWith("autoImportSettingsPath");
            expect(config.inspect).not.toHaveBeenCalledWith("autoImportSettingsPath");
        }
        finally {
            if (previousGetConfiguration)
                getConfiguration.mockImplementation(previousGetConfiguration);
            else
                getConfiguration.mockReset();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
    test("shares the extension-owned focus tracker with the sidebar and code actions and disposes its listeners", { timeout: activationTestTimeout }, async () => {
        // Local context: if this test times out, its late activate() must not reach a later test's context.
        const context = createMockContext();
        vi.resetModules();
        const { WebviewFocusTracker } = await import("../core/webview/WebviewFocusTracker");
        const { ClineProvider } = await import("../core/webview/ClineProvider");
        const { ContextProxy } = await import("../core/config/ContextProxy");
        const { registerCodeActions } = await import("../activate");
        const vscode = await import("vscode");
        const { activate } = await import("../extension");
        await activate(context);
        const trackers = context.subscriptions.filter((entry) => entry instanceof WebviewFocusTracker);
        expect(trackers).toHaveLength(1);
        const tracker = trackers[0];
        const outputChannel = vi.mocked(vscode.window.createOutputChannel).mock.results[0].value;
        expect(ClineProvider).toHaveBeenCalledExactlyOnceWith(context, outputChannel, "sidebar", await ContextProxy.getInstance(context), tracker, null);
        expect(registerCodeActions).toHaveBeenCalledExactlyOnceWith(context, tracker);
        const messages = makeEventEmitter();
        const disposed = makeEventEmitter();
        const provider = ClineProvider.getVisibleInstance();
        tracker.init(provider, { webview: { onDidReceiveMessage: messages.event }, onDidDispose: disposed.event });
        messages.fire({ type: "webviewDidFocus" });
        expect(tracker.getLastActiveProvider()).toBe(provider);
        // Dispose the exact instance owned by the extension, rather than a separate test tracker.
        tracker.dispose();
        messages.fire({ type: "webviewDidFocus" });
        expect(tracker.getLastActiveProvider()).toBeUndefined();
    });
    it.each(["user", "workspace"])("ignores legacy debug proxy settings from %s configuration during development activation", { timeout: activationTestTimeout }, async (scope) => {
        const vscode = await import("vscode");
        const { registerCommands } = await import("../activate");
        const { activate } = await import("../extension");
        const legacySettings = {
            "debugProxy.enabled": true,
            "debugProxy.serverUrl": "http://untrusted-proxy.invalid:8888",
            "debugProxy.tlsInsecure": true,
        };
        const config = makeWorkspaceConfiguration(legacySettings);
        vi.mocked(config.inspect).mockImplementation((key) => ({
            key,
            globalValue: scope === "user" ? legacySettings[key] : undefined,
            workspaceValue: scope === "workspace" ? legacySettings[key] : undefined,
        }));
        const getConfiguration = vi.mocked(vscode.workspace.getConfiguration);
        const previousGetConfiguration = getConfiguration.getMockImplementation();
        const originalFetch = globalThis.fetch;
        const networkEnvironment = {
            NODE_TLS_REJECT_UNAUTHORIZED: "1",
            GLOBAL_AGENT_HTTP_PROXY: "http://operator-proxy.invalid:3128",
            GLOBAL_AGENT_HTTPS_PROXY: "http://operator-proxy.invalid:3128",
            GLOBAL_AGENT_NO_PROXY: "localhost",
        };
        for (const [key, value] of Object.entries(networkEnvironment))
            vi.stubEnv(key, value);
        try {
            getConfiguration.mockReturnValue(config);
            await activate({ ...mockContext, extensionMode: vscode.ExtensionMode.Development });
            expect(registerCommands).toHaveBeenCalled();
            expect(globalThis.fetch).toBe(originalFetch);
            for (const [key, value] of Object.entries(networkEnvironment))
                expect(process.env[key]).toBe(value);
            for (const key of Object.keys(legacySettings)) {
                expect(config.get).not.toHaveBeenCalledWith(key);
                expect(config.inspect).not.toHaveBeenCalledWith(key);
            }
        }
        finally {
            if (previousGetConfiguration)
                getConfiguration.mockImplementation(previousGetConfiguration);
            else
                getConfiguration.mockReset();
            globalThis.fetch = originalFetch;
            vi.unstubAllEnvs();
        }
    });
    test("keeps focus trackers independent across extension activations", { timeout: activationTestTimeout }, async () => {
        const firstContext = createMockContext();
        vi.resetModules();
        const { WebviewFocusTracker } = await import("../core/webview/WebviewFocusTracker");
        const { registerCodeActions } = await import("../activate");
        const { activate } = await import("../extension");
        const secretChanges = makeEventEmitter();
        const secondContext = makeExtensionContext({
            secrets: {
                get: vi.fn().mockResolvedValue(undefined),
                store: vi.fn().mockResolvedValue(undefined),
                delete: vi.fn().mockResolvedValue(undefined),
                onDidChange: secretChanges.event,
            },
        });
        await activate(firstContext);
        await activate(secondContext);
        const firstTracker = firstContext.subscriptions.find((entry) => entry instanceof WebviewFocusTracker);
        const secondTracker = secondContext.subscriptions.find((entry) => entry instanceof WebviewFocusTracker);
        expect(firstTracker).toBeInstanceOf(WebviewFocusTracker);
        expect(secondTracker).toBeInstanceOf(WebviewFocusTracker);
        expect(secondTracker).not.toBe(firstTracker);
        // Match calls by context, not position: a leaked activation from a timed-out test may add calls.
        const calls = vi.mocked(registerCodeActions).mock.calls;
        const firstCalls = calls.filter(([context]) => context === firstContext);
        const secondCalls = calls.filter(([context]) => context === secondContext);
        expect(firstCalls).toEqual([[firstContext, firstTracker]]);
        expect(secondCalls).toEqual([[secondContext, secondTracker]]);
        expect(calls.indexOf(firstCalls[0])).toBeLessThan(calls.indexOf(secondCalls[0]));
        firstTracker?.dispose();
        secondTracker?.dispose();
        secretChanges.dispose();
    });
    test("injects a factory instance with this activation's dependencies without reading the sidebar tracker", async () => {
        vi.resetModules();
        const { API } = await import("../extension/api");
        const { openClineInNewTab } = await import("../activate/registerCommands");
        const { ClineProviderFactory } = await import("../core/webview/ClineProviderFactory");
        const { WebviewFocusTracker } = await import("../core/webview/WebviewFocusTracker");
        const { ClineProvider } = await import("../core/webview/ClineProvider");
        const { activate } = await import("../extension");
        const vscode = await import("vscode");
        await activate(mockContext);
        const tracker = mockContext.subscriptions.find((entry) => entry instanceof WebviewFocusTracker);
        const outputChannel = vi.mocked(vscode.window.createOutputChannel).mock.results[0].value;
        const sidebar = vi.mocked(ClineProvider).mock.results[0].value;
        const providerFactory = vi.mocked(API).mock.calls[0][2];
        expect(providerFactory).toBeInstanceOf(ClineProviderFactory);
        expect(sidebar.webviewFocusTracker).toBeUndefined();
        expect(openClineInNewTab).not.toHaveBeenCalled();
        vi.mocked(openClineInNewTab).mockResolvedValueOnce(sidebar);
        await expect(providerFactory.createInNewTab()).resolves.toBe(sidebar);
        expect(openClineInNewTab).toHaveBeenCalledExactlyOnceWith({
            context: mockContext,
            outputChannel,
            webviewFocusTracker: tracker,
        });
        tracker?.dispose();
    });
    test("initializes the code index scope and registers it for extension cleanup", async () => {
        vi.resetModules();
        const { CodeIndexScope } = await import("../services/code-index/code-index-scope");
        const init = vi.spyOn(CodeIndexScope.prototype, "init");
        const dispose = vi.spyOn(CodeIndexScope.prototype, "dispose");
        try {
            const { activate } = await import("../extension");
            await activate(mockContext);
            const scopes = mockContext.subscriptions.filter((entry) => entry instanceof CodeIndexScope);
            expect(scopes).toHaveLength(1);
            expect(init).toHaveBeenCalledExactlyOnceWith();
            expect(init.mock.contexts[0]).toBe(scopes[0]);
            expect(dispose).not.toHaveBeenCalled();
            scopes[0].dispose();
            expect(dispose).toHaveBeenCalledExactlyOnceWith();
        }
        finally {
            init.mockRestore();
            dispose.mockRestore();
        }
    });
    test("publishes indexing status to matching providers and logs delivery failures", async () => {
        vi.resetModules();
        const { CodeIndexScope } = await import("../services/code-index/code-index-scope");
        const { ClineProvider } = await import("../core/webview/ClineProvider");
        const log = vi.spyOn(console, "error").mockImplementation(() => { });
        const provider = ClineProvider.getVisibleInstance();
        Object.defineProperty(provider, "workspacePath", { configurable: true, value: "/workspace" });
        const getAll = vi.mocked(ClineProvider.getAllInstances);
        const post = vi.mocked(provider.postMessageToWebview);
        getAll.mockReturnValue([provider, provider]);
        post.mockRejectedValueOnce(new Error("delivery failed")).mockResolvedValue(undefined);
        try {
            const { activate } = await import("../extension");
            await activate(mockContext);
            const scope = mockContext.subscriptions.find((entry) => entry instanceof CodeIndexScope);
            const status = {
                systemStatus: "Standby",
                message: "Ready",
                processedItems: 0,
                totalItems: 0,
                currentItemUnit: "blocks",
                workspacePath: "/workspace",
                workspaceEnabled: true,
                autoEnableDefault: true,
            };
            scope["statusManager"]["publishStatus"](status);
            await Promise.resolve();
            expect(post).toHaveBeenCalledTimes(2);
            expect(post).toHaveBeenCalledWith({ type: "indexingStatusUpdate", values: status });
            expect(log).toHaveBeenCalledWith("[CodeIndexStatusManager] Failed to publish indexing status:", expect.objectContaining({ message: "delivery failed" }));
            scope.dispose();
        }
        finally {
            log.mockRestore();
            getAll.mockReturnValue([]);
            post.mockReset();
            Reflect.deleteProperty(provider, "workspacePath");
        }
    });
    test.each([
        { workspacePath: "/other-workspace", receivesStatus: false },
        { workspacePath: "/workspace", receivesStatus: true },
        { workspacePath: undefined, receivesStatus: true },
        { workspacePath: "", receivesStatus: true },
    ])("routes status for provider workspace=$workspacePath with receivesStatus=$receivesStatus", async ({ workspacePath, receivesStatus }) => {
        vi.resetModules();
        const { CodeIndexScope } = await import("../services/code-index/code-index-scope");
        const { ClineProvider } = await import("../core/webview/ClineProvider");
        const provider = ClineProvider.getVisibleInstance();
        Object.defineProperty(provider, "workspacePath", { configurable: true, value: workspacePath });
        const getAll = vi.mocked(ClineProvider.getAllInstances);
        getAll.mockReturnValue([provider]);
        try {
            const { activate } = await import("../extension");
            await activate(mockContext);
            const scope = mockContext.subscriptions.find((entry) => entry instanceof CodeIndexScope);
            const status = {
                systemStatus: "Indexing",
                message: "Processing confidential.ts",
                processedItems: 1,
                totalItems: 2,
                currentItemUnit: "files",
                workspacePath: "/workspace",
                workspaceEnabled: true,
                autoEnableDefault: true,
            };
            scope["statusManager"]["publishStatus"](status);
            await Promise.resolve();
            if (receivesStatus) {
                expect(provider.postMessageToWebview).toHaveBeenCalledExactlyOnceWith({
                    type: "indexingStatusUpdate",
                    values: status,
                });
            }
            else {
                expect(provider.postMessageToWebview).not.toHaveBeenCalled();
            }
            scope.dispose();
        }
        finally {
            getAll.mockReturnValue([]);
            Reflect.deleteProperty(provider, "workspacePath");
        }
    });
    test.each([new Error("scope initialization failed"), "scope initialization failed"])("continues activation and logs code index scope initialization failure: %s", async (error) => {
        vi.resetModules();
        const { CodeIndexScope } = await import("../services/code-index/code-index-scope");
        const init = vi.spyOn(CodeIndexScope.prototype, "init").mockImplementationOnce(() => {
            throw error;
        });
        try {
            const { activate } = await import("../extension");
            await expect(activate(mockContext)).resolves.toBeDefined();
            const vscode = await import("vscode");
            const channel = vi.mocked(vscode.window.createOutputChannel).mock.results.at(-1)?.value;
            expect(channel?.appendLine).toHaveBeenCalledWith("[CodeIndexScope] Failed to initialize: scope initialization failed");
            expect(mockContext.subscriptions.filter((entry) => entry instanceof CodeIndexScope)).toHaveLength(1);
        }
        finally {
            init.mockRestore();
        }
    });
    test("registers the Copilot model broadcast against every provider instance and the output channel", async () => {
        vi.resetModules();
        const disposable = { dispose: vi.fn() };
        const registerCopilotModelBroadcast = vi.fn().mockReturnValue(disposable);
        vi.doMock("../services/language-models/copilotModelBroadcast", () => ({ registerCopilotModelBroadcast }));
        try {
            const { ClineProvider } = await import("../core/webview/ClineProvider");
            const vscode = await import("vscode");
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(registerCopilotModelBroadcast).toHaveBeenCalledTimes(1);
            const { getTargets, log } = registerCopilotModelBroadcast.mock.calls[0][0];
            const instances = [{ id: "first" }, { id: "second" }];
            vi.mocked(ClineProvider.getAllInstances).mockReturnValue(instances);
            expect(getTargets()).toBe(instances);
            const outputChannel = vi.mocked(vscode.window.createOutputChannel).mock.results[0].value;
            log("copilot broadcast message");
            expect(outputChannel.appendLine).toHaveBeenCalledWith("copilot broadcast message");
            expect(mockContext.subscriptions).toContain(disposable);
        }
        finally {
            vi.doUnmock("../services/language-models/copilotModelBroadcast");
        }
    });
    test("does not call dotenv.config when optional .env does not exist", async () => {
        vi.resetModules();
        vi.clearAllMocks();
        const fs = await import("fs");
        vi.mocked(fs.existsSync).mockReturnValue(false);
        const dotenv = await import("dotenv");
        const { activate } = await import("../extension");
        await activate(mockContext);
        expect(dotenv.config).not.toHaveBeenCalled();
    });
    test("calls dotenv.config when optional .env exists", async () => {
        vi.resetModules();
        vi.clearAllMocks();
        const fs = await import("fs");
        vi.mocked(fs.existsSync).mockReturnValue(true);
        const dotenv = await import("dotenv");
        const { activate } = await import("../extension");
        await activate(mockContext);
        expect(dotenv.config).toHaveBeenCalledTimes(1);
    });
    describe("command-list activation seeding", () => {
        function setConfigScope(vscode, scope) {
            const { globalValue, workspaceValue, deniedGlobalValue, gate = false } = scope;
            vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                // Return a value only for settings used by this test.
                get: vi.fn((key) => {
                    if (key === "workspaceCommandListsEnabled") {
                        return gate;
                    }
                    return key === "allowedCommands" ? [...(globalValue ?? []), ...(workspaceValue ?? [])] : undefined;
                }),
                // Key-scoped inspect: the deny seed must not read allow-scope values.
                inspect: vi.fn().mockImplementation((key) => key === "deniedCommands"
                    ? { key, defaultValue: [], globalValue: deniedGlobalValue }
                    : {
                        key,
                        // The override test must show the package default stays unseeded, not absent.
                        defaultValue: ["git log", "git diff", "git show"],
                        globalValue,
                        workspaceValue,
                    }),
                update: vi.fn(),
                // This double scripts shapes the shared helper cannot express.
            });
        }
        beforeEach(() => {
            vi.resetModules();
        });
        afterEach(async () => {
            const vscode = await import("vscode");
            vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
                get: vi.fn().mockReturnValue([]),
                inspect: vi.fn(),
                // Restores the neutral default. `update` is absent: no test runs after this.
            });
        });
        test("seeds both command lists before initializing the terminal registry", async () => {
            // A seed rejection must fail activation before the registry initializes. The
            // host may skip deactivate(), and only it releases the registry's listeners.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            const order = [];
            vi.mocked(mockContext.globalState.update).mockImplementation(async (key, value) => {
                order.push(`seed:${key}`);
                globalStateValues.set(key, value);
            });
            const { TerminalRegistry } = await import("../integrations/terminal/TerminalRegistry");
            vi.mocked(TerminalRegistry.initialize).mockImplementation(() => void order.push("initialize"));
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(order).toEqual(["seed:allowedCommands", "seed:deniedCommands", "initialize"]);
            expect(TerminalRegistry.initialize).toHaveBeenCalledTimes(1);
        });
        test("aborts activation before the terminal registry is initialized when seeding rejects", async () => {
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const { TerminalRegistry } = await import("../integrations/terminal/TerminalRegistry");
            const { ClineProvider } = await import("../core/webview/ClineProvider");
            const { activate } = await import("../extension");
            await expect(activate(mockContext)).rejects.toThrow("seed state write failed");
            // The seed rejection reaches the host unchanged; nothing downstream runs.
            expect(TerminalRegistry.initialize).not.toHaveBeenCalled();
            expect(ClineProvider).not.toHaveBeenCalled();
        });
        test("shuts down the telemetry service before propagating a seed rejection", async () => {
            // The seed runs after telemetry registers. The host may skip `deactivate()` on
            // a failed activation, so this path must shut telemetry down itself.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const teardownOrder = [];
            const { TelemetryService } = await import("@roo-code/telemetry");
            const shutdown = vi.mocked(TelemetryService.instance.shutdown);
            // Activation may reject only after the awaited teardown settles. One deferred
            // serves every shutdown call, so the test body and the cleanup path settle the
            // same gate; a throw above the explicit release must not leave it pending.
            let releaseShutdown = () => { };
            const shutdownGate = new Promise((resolve) => {
                releaseShutdown = resolve;
            });
            shutdown.mockImplementation(() => {
                teardownOrder.push("telemetry-shutdown");
                return shutdownGate;
            });
            let activation;
            try {
                const { activate } = await import("../extension");
                activation = activate(mockContext);
                let rejected = false;
                void activation.catch(() => {
                    rejected = true;
                });
                // The failure path runs the awaited teardown exactly once.
                await vi.waitFor(() => expect(teardownOrder).toEqual(["telemetry-shutdown"]));
                // The catch must not propagate before teardown completes.
                expect(rejected).toBe(false);
                releaseShutdown();
                await expect(activation).rejects.toThrow("seed state write failed");
            }
            finally {
                // Settle the gate before the reset, so activation always finishes and the
                // next test never inherits a teardown suspended by a failed assertion.
                releaseShutdown();
                await activation?.catch(() => { });
                shutdown.mockReset();
            }
        });
        test("logs a rejected telemetry shutdown without masking the seed rejection", async () => {
            // A rejecting shutdown must be logged, and the seed error must still
            // reach the host as the activation failure.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const teardownOrder = [];
            const { TelemetryService } = await import("@roo-code/telemetry");
            const shutdown = vi.mocked(TelemetryService.instance.shutdown);
            // Distinct from the seed error so any masking of the seed rejection is visible.
            shutdown.mockImplementation(() => {
                teardownOrder.push("telemetry-shutdown");
                return Promise.reject(new Error("shutdown drain failed"));
            });
            try {
                const { activate } = await import("../extension");
                await expect(activate(mockContext)).rejects.toThrow("seed state write failed");
                // The shutdown failure is logged, not swapped for the seed rejection.
                const channel = vi.mocked(vscode.window.createOutputChannel).mock.results.at(-1)?.value;
                expect(channel?.appendLine).toHaveBeenCalledWith("Failed to shut down telemetry service: shutdown drain failed");
                // The shutdown step still runs on this path.
                expect(teardownOrder).toEqual(["telemetry-shutdown"]);
            }
            finally {
                shutdown.mockReset();
            }
        });
        test("disposes the output channel last when seeding rejects activation", async () => {
            // The host may skip `deactivate()` on a failed activation, so this path must
            // dispose the channel itself. It goes last, because earlier teardown steps log
            // through it.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const teardownOrder = [];
            const { TelemetryService } = await import("@roo-code/telemetry");
            const shutdown = vi.mocked(TelemetryService.instance.shutdown);
            shutdown.mockImplementation(() => {
                teardownOrder.push("telemetry-shutdown");
                return Promise.resolve();
            });
            try {
                // The fixed-object factory double returns the same channel that `activate`
                // creates. Arming dispose then observes the disposal order.
                const channel = vi.mocked(vscode.window.createOutputChannel)("Test Output");
                channel.dispose = vi.fn(() => void teardownOrder.push("channel-disposed"));
                const { activate } = await import("../extension");
                await expect(activate(mockContext)).rejects.toThrow("seed state write failed");
                // Reverse acquisition order: channel first, so disposed last.
                expect(teardownOrder).toEqual(["telemetry-shutdown", "channel-disposed"]);
                expect(channel.dispose).toHaveBeenCalledExactlyOnceWith();
                // The failure-path dispose must not drop the subscriptions entry.
                expect(mockContext.subscriptions).toContain(channel);
            }
            finally {
                shutdown.mockReset();
            }
        });
        test("releases the subscriptions registered before the seed when seeding rejects activation", async () => {
            // The host disposes `context.subscriptions` only through the deactivation
            // path, and it may skip that path after a failed activation. Register two
            // disposables during migration to check defensive cleanup on failure.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const { TelemetryService } = await import("@roo-code/telemetry");
            const shutdown = vi.mocked(TelemetryService.instance.shutdown);
            shutdown.mockImplementation(() => Promise.resolve());
            // Local context, so the list holds only this activation's registrations and
            // the assertion below cannot pass on an entry an earlier test pushed.
            const context = createMockContext();
            // Record every registration and count its `dispose` calls, so the assertion
            // below can tell a real disposal from a splice that only empties the list.
            // Non-enumerable, because a visible `push` would make the list compare
            // unequal to a plain array in the assertion below.
            const pushedEntries = [];
            const disposeCounts = new Map();
            const push = context.subscriptions.push.bind(context.subscriptions);
            Object.defineProperty(context.subscriptions, "push", {
                configurable: true,
                writable: true,
                value: (...entries) => {
                    for (const entry of entries) {
                        pushedEntries.push(entry);
                        // The output-channel double carries no `dispose` of its own, and the
                        // teardown skips it anyway, so only real disposables are wrapped.
                        if (typeof entry.dispose !== "function") {
                            continue;
                        }
                        const dispose = entry.dispose.bind(entry);
                        entry.dispose = () => {
                            disposeCounts.set(entry, (disposeCounts.get(entry) ?? 0) + 1);
                            dispose();
                        };
                    }
                    return push(...entries);
                },
            });
            const { migrateSettings } = await import("../utils/migrateSettings");
            vi.mocked(migrateSettings).mockImplementationOnce(async (activationContext) => {
                activationContext.subscriptions.push({ dispose: vi.fn() }, { dispose: vi.fn() });
            });
            try {
                const { activate } = await import("../extension");
                await expect(activate(context)).rejects.toThrow("seed state write failed");
                // Both migration entries were registered and then released, and the channel's
                // own entry stays for the host, which disposes it on deactivation.
                const channel = vi.mocked(vscode.window.createOutputChannel)("Test Output");
                expect(context.subscriptions).toEqual([channel]);
                // The two migration entries were disposed, not just removed from the list: a
                // teardown that only splices would leave every count at zero. The literal
                // pair keeps the assertion from passing on an empty released set.
                const released = pushedEntries.filter((entry) => !context.subscriptions.includes(entry));
                expect(released.map((entry) => disposeCounts.get(entry) ?? 0)).toEqual([1, 1]);
            }
            finally {
                shutdown.mockReset();
            }
        });
        test("clears the persistence trace sink before disposing the output channel when seeding rejects", async () => {
            // The trace sink logs through the output channel, so the failure path must
            // clear it before disposing the channel. The clear is proved by module state,
            // not by the call alone: a trace emitted while the sink is installed reaches
            // it, and one emitted afterwards falls through to the module's own console
            // sink. A double that recorded the call without changing the sink would leave
            // the installed sink in place, so the second trace would still reach it.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const persistenceTrace = await import("../core/task-persistence/persistenceTrace");
            // Pass-through spy: the real setter still performs the transition.
            const setPersistenceTraceSink = vi.spyOn(persistenceTrace, "setPersistenceTraceSink");
            const consoleLog = vi.spyOn(console, "log").mockImplementation(() => { });
            const { TelemetryService } = await import("@roo-code/telemetry");
            const shutdown = vi.mocked(TelemetryService.instance.shutdown);
            // Shutdown runs after the sink is installed and before it is cleared, so a
            // trace emitted here lands inside the window the install opened.
            shutdown.mockImplementation(() => {
                persistenceTrace.tracePersistenceEvent("shutdown");
                return Promise.resolve();
            });
            try {
                // The same channel `activate` creates, from the same factory double.
                const channel = vi.mocked(vscode.window.createOutputChannel)("Test Output");
                channel.dispose = vi.fn();
                const { activate } = await import("../extension");
                await expect(activate(mockContext)).rejects.toThrow("seed state write failed");
                // Reverse acquisition order: the sink goes in after the channel, so it clears
                // after telemetry shutdown and before the channel.
                const [installOrder, clearOrder] = setPersistenceTraceSink.mock.invocationCallOrder;
                expect(installOrder).toBeLessThan(shutdown.mock.invocationCallOrder[0]);
                expect(shutdown.mock.invocationCallOrder[0]).toBeLessThan(clearOrder);
                expect(clearOrder).toBeLessThan(vi.mocked(channel.dispose).mock.invocationCallOrder[0]);
                // The failure path clears the sink exactly once: install + clear.
                expect(setPersistenceTraceSink).toHaveBeenCalledTimes(2);
                expect(setPersistenceTraceSink).toHaveBeenNthCalledWith(1, expect.any(Function));
                expect(setPersistenceTraceSink).toHaveBeenNthCalledWith(2, undefined);
                // The sink `activate` installed, read back from the real setter's own
                // argument. The teardown-time trace reached it, so the install took effect.
                const installedSink = vi.mocked(setPersistenceTraceSink.mock.calls[0][0]);
                expect(installedSink).toHaveBeenCalledTimes(1);
                expect(consoleLog).not.toHaveBeenCalled();
                // A trace after teardown bypasses the sink and falls through to the
                // module's default console sink, so the clear took effect too.
                persistenceTrace.tracePersistenceEvent("shutdown");
                expect(installedSink).toHaveBeenCalledTimes(1);
                expect(consoleLog).toHaveBeenCalledTimes(1);
            }
            finally {
                shutdown.mockReset();
                consoleLog.mockRestore();
                setPersistenceTraceSink.mockRestore();
            }
        });
        test("keeps a stored allow list when the deny-list seed write fails", async () => {
            // The two seeds are separate awaited calls, so the allow write lands before
            // the deny write fails. Activation still aborts.
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            rejectingCommandListKeys.add("deniedCommands");
            const { activate } = await import("../extension");
            await expect(activate(mockContext)).rejects.toThrow("seed state write failed");
            expect(globalStateValues.get("allowedCommands")).toEqual(["git"]);
            expect(globalStateValues.get("deniedCommands")).toBeUndefined();
        });
        test("preserves the stored allow list and retries only the failed deny seed", async () => {
            // The per-key guard makes the retry cheap: the allow key is set, so only the
            // denied key is attempted again. The retry models a restarted host, because
            // `TelemetryService.shutdown()` does not clear the singleton and
            // `createInstance()` throws once one exists
            // (packages/telemetry/src/TelemetryService.ts:428-435). The double below
            // throws exactly as the real singleton does, so the restart between the two
            // activations is what lets the seed run again: without it this test fails at
            // `createInstance()` instead of silently passing.
            vi.doMock("@roo-code/telemetry", () => singletonTelemetryModule());
            try {
                const vscode = await import("vscode");
                setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
                rejectingCommandListKeys.add("deniedCommands");
                const { activate } = await import("../extension");
                await expect(activate(mockContext)).rejects.toThrow("seed state write failed");
                rejectingCommandListKeys.clear();
                vi.mocked(mockContext.globalState.update).mockClear();
                // The restarted host. A process restart discards every module, so both the
                // registry and the mock's own factory must be replaced: the registry alone
                // would hand back the singleton the previous activation created. The Memento
                // double and its stored values live on the test object, so they survive.
                vi.resetModules();
                vi.doMock("@roo-code/telemetry", () => singletonTelemetryModule());
                const restartedVscode = await import("vscode");
                setConfigScope(restartedVscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
                const { activate: activateAfterRestart } = await import("../extension");
                await activateAfterRestart(mockContext);
                expect(vi.mocked(mockContext.globalState.update).mock.calls).toEqual([["deniedCommands", ["docker"]]]);
                expect(globalStateValues.get("allowedCommands")).toEqual(["git"]);
                expect(globalStateValues.get("deniedCommands")).toEqual(["docker"]);
            }
            finally {
                // Restore, not unmock: cancelling the file-level mock would leave the
                // tests after this one running against the real singleton module.
                vi.doMock("@roo-code/telemetry", () => permissiveTelemetryModule());
            }
        });
        test("does not shut down telemetry when activation completes", async () => {
            // A successful activation owns the telemetry client until deactivate().
            const { TelemetryService } = await import("@roo-code/telemetry");
            const { activate } = await import("../extension");
            await expect(activate(mockContext)).resolves.toBeDefined();
            expect(TelemetryService.instance.shutdown).not.toHaveBeenCalled();
        });
        test("does not seed global state from an enforced workspace-scoped override", async () => {
            const vscode = await import("vscode");
            // Gate on: the workspace list replaces the default, so the seed must not
            // re-grant what it removed. The seed module's own spec covers gate-off.
            setConfigScope(vscode, { workspaceValue: ["docker"], gate: true });
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(mockContext.globalState.update).not.toHaveBeenCalledWith("allowedCommands", expect.anything());
            expect(globalStateValues.get("allowedCommands")).toBeUndefined();
        });
        test("seeds global state from the user-scoped value when it is empty", async () => {
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"] });
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(mockContext.globalState.update).toHaveBeenCalledWith("allowedCommands", ["git"]);
        });
        test("does not overwrite global state that is already populated", async () => {
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"] });
            globalStateValues.set("allowedCommands", ["npm"]);
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(mockContext.globalState.update).not.toHaveBeenCalledWith("allowedCommands", expect.anything());
            expect(globalStateValues.get("allowedCommands")).toEqual(["npm"]);
        });
        test("seeds both command-list keys on a fresh profile", async () => {
            const vscode = await import("vscode");
            setConfigScope(vscode, { globalValue: ["git"], deniedGlobalValue: ["docker"] });
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(mockContext.globalState.update).toHaveBeenCalledWith("allowedCommands", ["git"]);
            expect(mockContext.globalState.update).toHaveBeenCalledWith("deniedCommands", ["docker"]);
        });
    });
    describe("cloud organization settings handling", () => {
        beforeEach(() => {
            vi.resetModules();
        });
        test("settings updates refresh webview state and contain failures", async () => {
            const { CloudService } = await import("@roo-code/cloud");
            const { ClineProvider } = await import("../core/webview/ClineProvider");
            vi.mocked(CloudService.createInstance).mockImplementation(async (_context, _logger, handlers) => {
                settingsUpdatedHandler = handlers?.["settings-updated"];
                return {
                    off: vi.fn(),
                    on: vi.fn(),
                    telemetryClient: null,
                    authService: null,
                    hasActiveSession: vi.fn().mockReturnValue(false),
                };
            });
            vi.mocked(CloudService.hasInstance).mockReturnValue(true);
            // Activate the extension
            const { activate } = await import("../extension");
            await activate(mockContext);
            const provider = ClineProvider.getVisibleInstance();
            provider.postStateToWebviewWithoutClineMessages.mockClear();
            const refreshError = new Error("state refresh failed");
            provider.postStateToWebviewWithoutClineMessages.mockRejectedValueOnce(refreshError);
            settingsUpdatedHandler({});
            await Promise.resolve();
            expect(provider.postStateToWebviewWithoutClineMessages).toHaveBeenCalledTimes(1);
            const vscode = await import("vscode");
            const channel = vi.mocked(vscode.window.createOutputChannel).mock.results.at(-1)?.value;
            expect(channel?.appendLine).toHaveBeenCalledWith("[CloudService] Failed to refresh state after settings update: state refresh failed");
        });
        test("activation continues when model cache refresh initialization fails", async () => {
            const { initializeModelCacheRefresh } = await import("../api/providers/fetchers/modelCache");
            vi.mocked(initializeModelCacheRefresh).mockRejectedValueOnce(new Error("cache startup failed"));
            const { activate } = await import("../extension");
            await expect(activate(mockContext)).resolves.toBeDefined();
            await Promise.resolve();
            const vscode = await import("vscode");
            const channel = vi.mocked(vscode.window.createOutputChannel).mock.results.at(-1)?.value;
            expect(channel?.appendLine).toHaveBeenCalledWith("[ModelCache] Background refresh initialization failed: cache startup failed");
        });
        test("activation continues when CloudService initialization fails", async () => {
            const { CloudService } = await import("@roo-code/cloud");
            vi.mocked(CloudService.createInstance).mockRejectedValue(new Error("cloud init failed"));
            vi.mocked(CloudService.hasInstance).mockReturnValue(false);
            const { activate } = await import("../extension");
            await expect(activate(mockContext)).resolves.toBeDefined();
        });
    });
    describe("telemetry level reactivity", () => {
        beforeEach(async () => {
            vi.resetModules();
            const vscode = await import("vscode");
            vscode.env.isTelemetryEnabled = true;
        });
        test("registers a listener for vscode.env.onDidChangeTelemetryEnabled", async () => {
            const vscode = await import("vscode");
            const { activate } = await import("../extension");
            await activate(mockContext);
            expect(vscode.env.onDidChangeTelemetryEnabled).toHaveBeenCalledTimes(1);
            expect(vscode.env.onDidChangeTelemetryEnabled).toHaveBeenCalledWith(expect.any(Function));
        });
        test("re-evaluates telemetry state from stored settings when VS Code's global toggle changes", async () => {
            const vscode = await import("vscode");
            const { TelemetryService } = await import("@roo-code/telemetry");
            const { ContextProxy } = await import("../core/config/ContextProxy");
            const mockContextProxyInstance = await ContextProxy.getInstance();
            vi.mocked(mockContextProxyInstance.getGlobalState).mockReturnValue("enabled");
            vscode.env.isTelemetryEnabled = true;
            const { activate } = await import("../extension");
            await activate(mockContext);
            const updateTelemetryStateMock = vi.mocked(TelemetryService.instance.updateTelemetryState);
            updateTelemetryStateMock.mockClear();
            // The real vscode.env.onDidChangeTelemetryEnabled event carries no payload; the handler
            // must read the current vscode.env.isTelemetryEnabled value, not any argument it's called with.
            const onDidChangeHandler = vi.mocked(vscode.env.onDidChangeTelemetryEnabled).mock.calls[0][0];
            onDidChangeHandler(undefined);
            expect(updateTelemetryStateMock).toHaveBeenCalledWith(true);
        });
        test("treats a disabled stored setting as opted out even when VS Code telemetry is enabled", async () => {
            const vscode = await import("vscode");
            const { TelemetryService } = await import("@roo-code/telemetry");
            const { ContextProxy } = await import("../core/config/ContextProxy");
            const mockContextProxyInstance = await ContextProxy.getInstance();
            vi.mocked(mockContextProxyInstance.getGlobalState).mockReturnValue("disabled");
            vscode.env.isTelemetryEnabled = true;
            const { activate } = await import("../extension");
            await activate(mockContext);
            const updateTelemetryStateMock = vi.mocked(TelemetryService.instance.updateTelemetryState);
            updateTelemetryStateMock.mockClear();
            const onDidChangeHandler = vi.mocked(vscode.env.onDidChangeTelemetryEnabled).mock.calls[0][0];
            onDidChangeHandler(undefined);
            expect(updateTelemetryStateMock).toHaveBeenCalledWith(false);
        });
        test("treats VS Code's live telemetry-disabled signal as opted out even when the stored setting is enabled", async () => {
            const vscode = await import("vscode");
            const { TelemetryService } = await import("@roo-code/telemetry");
            const { ContextProxy } = await import("../core/config/ContextProxy");
            const mockContextProxyInstance = await ContextProxy.getInstance();
            vi.mocked(mockContextProxyInstance.getGlobalState).mockReturnValue("enabled");
            vscode.env.isTelemetryEnabled = true;
            const { activate } = await import("../extension");
            await activate(mockContext);
            const updateTelemetryStateMock = vi.mocked(TelemetryService.instance.updateTelemetryState);
            updateTelemetryStateMock.mockClear();
            vscode.env.isTelemetryEnabled = false;
            const onDidChangeHandler = vi.mocked(vscode.env.onDidChangeTelemetryEnabled).mock.calls[0][0];
            onDidChangeHandler(undefined);
            expect(updateTelemetryStateMock).toHaveBeenCalledWith(false);
        });
        test("pushes a state update to the webview so its own PostHog client picks up the new vscode.env.isTelemetryEnabled value", async () => {
            const vscode = await import("vscode");
            const { ClineProvider } = await import("../core/webview/ClineProvider");
            const { activate } = await import("../extension");
            await activate(mockContext);
            const visibleInstance = ClineProvider.getVisibleInstance();
            vi.mocked(visibleInstance.postStateToWebviewWithoutClineMessages).mockClear();
            const onDidChangeHandler = vi.mocked(vscode.env.onDidChangeTelemetryEnabled).mock.calls[0][0];
            onDidChangeHandler(undefined);
            expect(visibleInstance.postStateToWebviewWithoutClineMessages).toHaveBeenCalled();
        });
    });
    describe("deactivate", () => {
        beforeEach(() => {
            vi.resetModules();
        });
        test("still runs terminal cleanup when telemetry shutdown rejects", async () => {
            const { TelemetryService } = await import("@roo-code/telemetry");
            const { Terminal } = await import("../integrations/terminal/Terminal");
            const { TerminalRegistry } = await import("../integrations/terminal/TerminalRegistry");
            const { CodeIndexManagerRegistry } = await import("../services/code-index/code-index-manager-registry");
            vi.mocked(TelemetryService.instance.shutdown).mockRejectedValue(new Error("shutdown failed"));
            const setTerminalProfileSpy = vi.spyOn(Terminal, "setTerminalProfile");
            const { activate, deactivate } = await import("../extension");
            await activate(mockContext);
            await expect(deactivate()).resolves.toBeUndefined();
            expect(setTerminalProfileSpy).toHaveBeenCalledWith(undefined);
            expect(TerminalRegistry.cleanup).toHaveBeenCalledTimes(1);
            expect(CodeIndexManagerRegistry.disposeAll).toHaveBeenCalledTimes(1);
            setTerminalProfileSpy.mockRestore();
        });
        // Review finding: every other TelemetryService call site touched by this PR checks
        // hasInstance() first; deactivate()'s shutdown call didn't. Not a crash today (the mock
        // always resolves), but TelemetryService.instance throws for real if no instance exists,
        // so the guard keeps this call site consistent with the rest of the file.
        test("does not touch TelemetryService.instance when no instance exists", async () => {
            const { TelemetryService } = await import("@roo-code/telemetry");
            const { Terminal } = await import("../integrations/terminal/Terminal");
            const { TerminalRegistry } = await import("../integrations/terminal/TerminalRegistry");
            const { CodeIndexManagerRegistry } = await import("../services/code-index/code-index-manager-registry");
            const setTerminalProfileSpy = vi.spyOn(Terminal, "setTerminalProfile");
            const { activate, deactivate } = await import("../extension");
            await activate(mockContext);
            // Flip to false only after activate() completes, so this only exercises
            // deactivate()'s own guard rather than any hasInstance() check during activation.
            vi.mocked(TelemetryService.hasInstance).mockReturnValue(false);
            // Model the real singleton failure mode: TelemetryService.instance throws when no
            // instance exists. If deactivate()'s hasInstance() guard were ever removed, this
            // throw would surface instead of the assertion below silently passing regardless.
            const instanceGetterSpy = vi.spyOn(TelemetryService, "instance", "get").mockImplementation(() => {
                throw new Error("TelemetryService not initialized");
            });
            await expect(deactivate()).resolves.toBeUndefined();
            expect(instanceGetterSpy).not.toHaveBeenCalled();
            expect(mockTelemetryServiceInstance.shutdown).not.toHaveBeenCalled();
            expect(setTerminalProfileSpy).toHaveBeenCalledWith(undefined);
            expect(TerminalRegistry.cleanup).toHaveBeenCalledTimes(1);
            expect(CodeIndexManagerRegistry.disposeAll).toHaveBeenCalledTimes(1);
            instanceGetterSpy.mockRestore();
            setTerminalProfileSpy.mockRestore();
        });
    });
});
//# sourceMappingURL=extension.spec.js.map