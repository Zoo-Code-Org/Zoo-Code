import * as vscode from "vscode";
import { ClineProvider } from "../../core/webview/ClineProvider";
import { WebviewFocusTracker } from "../../core/webview/WebviewFocusTracker";
import { ContextProxy } from "../../core/config/ContextProxy";
import { makeExtensionContext } from "../../test-utils/vscode";
import { getPanel, getVisibleProviderOrLog, openClineInNewTab, registerCommands, setPanel } from "../registerCommands";
vi.mock("execa", () => ({
    execa: vi.fn(),
}));
vi.mock("vscode", () => ({
    CodeActionKind: {
        QuickFix: { value: "quickfix" },
        RefactorRewrite: { value: "refactor.rewrite" },
    },
    Uri: {
        joinPath: vi.fn((_base, ..._pathSegments) => ({ path: _pathSegments.join("/") })),
    },
    ViewColumn: {
        Two: 2,
    },
    window: {
        createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
        createWebviewPanel: vi.fn(),
        visibleTextEditors: [],
    },
    workspace: {
        workspaceFolders: [
            {
                uri: {
                    fsPath: "/mock/workspace",
                },
            },
        ],
    },
    commands: {
        registerCommand: vi.fn(),
        executeCommand: vi.fn(),
    },
}));
vi.mock("../../core/webview/ClineProvider");
vi.mock("../../shared/package", () => ({
    Package: {
        name: "zoo-code",
    },
}));
vi.mock("@roo-code/telemetry", () => ({
    TelemetryService: {
        instance: {
            captureTitleButtonClicked: vi.fn(),
        },
    },
}));
vi.mock("../../utils/focusPanel", () => ({
    focusPanel: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../handleTask", () => ({
    handleNewTask: vi.fn(),
}));
vi.mock("../../core/config/importExport", () => ({
    importSettingsWithFeedback: vi.fn(),
}));
vi.mock("../../services/code-index/code-index-manager-registry", () => ({
    CodeIndexManagerRegistry: {
        getOrCreate: vi.fn(),
    },
}));
vi.mock("../../services/mdm/MdmService", () => ({
    MdmService: {
        getInstance: vi.fn(),
    },
}));
vi.mock("../../core/config/ContextProxy", () => ({
    ContextProxy: {
        getInstance: vi.fn(),
    },
}));
vi.mock("../../i18n", () => ({
    t: (key) => key,
}));
vi.mock("../../services/ripgrep/diagnostic", () => ({
    registerRipgrepDiagnosticCommand: vi.fn().mockReturnValue({ dispose: vi.fn() }),
}));
vi.mock("../../services/diagnostics", () => ({
    createDiagnosticsReport: vi.fn().mockResolvedValue(undefined),
}));
describe("getVisibleProviderOrLog", () => {
    let mockOutputChannel;
    beforeEach(() => {
        mockOutputChannel = {
            appendLine: vi.fn(),
            append: vi.fn(),
            clear: vi.fn(),
            hide: vi.fn(),
            name: "mock",
            replace: vi.fn(),
            show: vi.fn(),
            dispose: vi.fn(),
        };
        vi.clearAllMocks();
    });
    it("returns the visible provider if found", () => {
        const mockProvider = {};
        ClineProvider.getVisibleInstance.mockReturnValue(mockProvider);
        const result = getVisibleProviderOrLog(mockOutputChannel);
        expect(result).toBe(mockProvider);
        expect(mockOutputChannel.appendLine).not.toHaveBeenCalled();
    });
    it("logs and returns undefined if no provider found", () => {
        ;
        ClineProvider.getVisibleInstance.mockReturnValue(undefined);
        const result = getVisibleProviderOrLog(mockOutputChannel);
        expect(result).toBeUndefined();
        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith("Cannot find any visible Roo Code instances.");
    });
});
describe("registerCommands handlers", () => {
    let mockOutputChannel;
    let mockContext;
    let mockVisibleProvider;
    let mockProvider;
    let mockVisibleProviderInstance;
    let handlers;
    beforeEach(() => {
        vi.clearAllMocks();
        handlers = {};
        mockOutputChannel = {
            appendLine: vi.fn(),
            append: vi.fn(),
            clear: vi.fn(),
            hide: vi.fn(),
            name: "mock",
            replace: vi.fn(),
            show: vi.fn(),
            dispose: vi.fn(),
        };
        mockContext = makeExtensionContext();
        mockVisibleProvider = {
            retryWebviewRecovery: vi.fn().mockResolvedValue(undefined),
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
        };
        // The visible-provider double supplies message posting and explicit recovery retry.
        mockVisibleProviderInstance = mockVisibleProvider;
        mockProvider = {
            retryWebviewRecovery: vi.fn().mockResolvedValue(undefined),
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
            webviewFocusTracker: new WebviewFocusTracker(),
        };
        ClineProvider.getVisibleInstance.mockReturnValue(mockVisibleProvider);
        vscode.commands.registerCommand.mockImplementation((id, cb) => {
            handlers[id] = cb;
            return { dispose: vi.fn() };
        });
        registerCommands({
            context: mockContext,
            outputChannel: mockOutputChannel,
            provider: mockProvider,
        });
    });
    it.each([false, true])("retries the appropriate provider when a visible provider exists: %s", async (visible) => {
        vi.mocked(ClineProvider.getVisibleInstance).mockReturnValue(visible ? mockVisibleProviderInstance : undefined);
        await handlers["zoo-code.retryWebviewRecovery"]();
        expect(mockVisibleProvider.retryWebviewRecovery).toHaveBeenCalledTimes(visible ? 1 : 0);
        expect(mockProvider.retryWebviewRecovery).toHaveBeenCalledTimes(visible ? 0 : 1);
    });
    afterEach(() => {
        // Reset module-level panel state to prevent leakage between tests.
        setPanel(undefined, "sidebar");
        setPanel(undefined, "tab");
    });
    it("registers the ripgrep diagnostic command and stores its disposable in context.subscriptions", async () => {
        const { registerRipgrepDiagnosticCommand } = await import("../../services/ripgrep/diagnostic");
        const mock = vi.mocked(registerRipgrepDiagnosticCommand);
        const disposable = mock.mock.results[0]?.value;
        expect(mock).toHaveBeenCalled();
        expect(mockContext.subscriptions).toContain(disposable);
    });
    it("passes the shared focus tracker to the newTask handler", async () => {
        const { handleNewTask } = await import("../handleTask");
        const params = { prompt: "new task" };
        await handlers["zoo-code.newTask"](params);
        expect(handleNewTask).toHaveBeenCalledWith(params, mockProvider.webviewFocusTracker);
    });
    it.each(["popoutButtonClicked", "openInNewTab"])("%s opens an editor chat using the registered provider's focus tracker", async (command) => {
        const panel = {
            viewType: "zoo-code.TabPanelProvider",
            title: "Zoo Code",
            webview: {
                options: {},
                html: "",
                cspSource: "test-webview",
                postMessage: vi.fn().mockResolvedValue(true),
                onDidReceiveMessage: vi.fn(),
                asWebviewUri: vi.fn((uri) => uri),
            },
            options: {},
            viewColumn: vscode.ViewColumn.Two,
            active: true,
            visible: true,
            onDidChangeViewState: vi.fn(),
            onDidDispose: vi.fn(),
            reveal: vi.fn(),
            dispose: vi.fn(),
        };
        vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(panel);
        const result = await handlers[`zoo-code.${command}`]();
        expect(ClineProvider).toHaveBeenCalledExactlyOnceWith(mockContext, mockOutputChannel, "editor", await ContextProxy.getInstance(mockContext), mockProvider.webviewFocusTracker, undefined);
        const tabProvider = vi.mocked(ClineProvider).mock.results[0].value;
        expect(result).toBe(tabProvider);
        expect(tabProvider.resolveWebviewView).toHaveBeenCalledExactlyOnceWith(panel);
    });
    it("creates diagnostics from all provider instances without requiring a visible provider", async () => {
        const { createDiagnosticsReport } = await import("../../services/diagnostics");
        const providers = [{}, {}];
        ClineProvider.getAllInstances.mockReturnValue(providers);
        ClineProvider.getVisibleInstance.mockReturnValue(undefined);
        await handlers["zoo-code.createDiagnosticsReport"]();
        expect(createDiagnosticsReport).toHaveBeenCalledWith({
            context: mockContext,
            outputChannel: mockOutputChannel,
            providers,
        });
    });
    it("settingsButtonClicked posts both settingsButtonClicked and didBecomeVisible actions", () => {
        handlers["zoo-code.settingsButtonClicked"]();
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "settingsButtonClicked",
        });
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "didBecomeVisible",
        });
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledTimes(2);
    });
    it("settingsButtonClicked is a no-op when no visible provider", () => {
        ;
        ClineProvider.getVisibleInstance.mockReturnValue(undefined);
        handlers["zoo-code.settingsButtonClicked"]();
        expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled();
    });
    it("historyButtonClicked posts historyButtonClicked action", () => {
        handlers["zoo-code.historyButtonClicked"]();
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "historyButtonClicked",
        });
    });
    it("marketplaceButtonClicked posts marketplaceButtonClicked action", () => {
        handlers["zoo-code.marketplaceButtonClicked"]();
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "marketplaceButtonClicked",
        });
    });
    it("acceptInput posts acceptInput message", () => {
        handlers["zoo-code.acceptInput"]();
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "acceptInput",
        });
    });
    it("toggleAutoApprove awaits postMessage with toggleAutoApprove action", async () => {
        // Deferred-promise pattern: pin that the handler actually awaits
        // postMessageToWebview rather than fire-and-forgetting it. If `await`
        // were dropped in the handler, handlerPromise would resolve before
        // resolvePost() is called and `settled` would flip true at the
        // microtask flush below, failing the pending-state assertion.
        let resolvePost;
        const postPromise = new Promise((resolve) => {
            resolvePost = resolve;
        });
        mockVisibleProvider.postMessageToWebview.mockReturnValueOnce(postPromise);
        const handlerPromise = handlers["zoo-code.toggleAutoApprove"]();
        let settled = false;
        void handlerPromise.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        resolvePost();
        await handlerPromise;
        expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "toggleAutoApprove",
        });
    });
    it("focusInput awaits postMessage on the registered provider when a sidebar panel is active", async () => {
        const fakeSidebar = {};
        setPanel(fakeSidebar, "sidebar");
        // Same deferred-promise pattern as above. focusInput first awaits
        // focusPanel() (mocked to resolve sync) and then awaits
        // provider.postMessageToWebview — so we flush two microtasks before
        // asserting the pending state, to let the handler advance past the
        // focusPanel await and suspend on the deferred postPromise.
        let resolvePost;
        const postPromise = new Promise((resolve) => {
            resolvePost = resolve;
        });
        mockProvider.postMessageToWebview.mockReturnValueOnce(postPromise);
        const handlerPromise = handlers["zoo-code.focusInput"]();
        let settled = false;
        void handlerPromise.then(() => {
            settled = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);
        resolvePost();
        await handlerPromise;
        expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
            type: "action",
            action: "focusInput",
        });
    });
    it("focusInput does not post when no sidebar panel is active", async () => {
        await handlers["zoo-code.focusInput"]();
        expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled();
    });
    // Representative coverage for the .catch arm on all five void-prefixed
    // postMessageToWebview sites in registerCommands.ts (settingsButtonClicked
    // posts twice, plus historyButtonClicked, marketplaceButtonClicked, and
    // acceptInput). Each handler is synchronous, so the .catch arm runs on a
    // microtask; setImmediate ensures all microtasks are flushed before we assert. The
    // log messages carry a `[<handlerName>]` prefix so multi-failure logs
    // remain unambiguous; the prefix is per-handler, not per-call (both of
    // settingsButtonClicked's posts share the same prefix).
    it.each([
        { command: "zoo-code.settingsButtonClicked", prefix: "settingsButtonClicked", expectedCalls: 2 },
        { command: "zoo-code.historyButtonClicked", prefix: "historyButtonClicked", expectedCalls: 1 },
        { command: "zoo-code.marketplaceButtonClicked", prefix: "marketplaceButtonClicked", expectedCalls: 1 },
        { command: "zoo-code.acceptInput", prefix: "acceptInput", expectedCalls: 1 },
    ])("$command logs to outputChannel when postMessageToWebview rejects", async ({ command, prefix, expectedCalls }) => {
        const boom = new Error("boom");
        mockVisibleProvider.postMessageToWebview.mockReset();
        mockVisibleProvider.postMessageToWebview.mockRejectedValue(boom);
        handlers[command]();
        // Flush microtasks so the chained .catch arm runs.
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockOutputChannel.appendLine).toHaveBeenCalledTimes(expectedCalls);
        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(`[${prefix}] postMessageToWebview failed: ${boom}`);
    });
    it("toggleAutoApprove logs to outputChannel when postMessageToWebview rejects", async () => {
        // toggleAutoApprove is `async` and awaits postMessageToWebview inside a
        // try/catch (rather than relying on a `.catch` microtask like the
        // void-prefixed sites), so awaiting the handler itself is sufficient to
        // observe the appendLine call.
        const boom = new Error("boom");
        mockVisibleProvider.postMessageToWebview.mockReset();
        mockVisibleProvider.postMessageToWebview.mockRejectedValue(boom);
        await handlers["zoo-code.toggleAutoApprove"]();
        expect(mockOutputChannel.appendLine).toHaveBeenCalledTimes(1);
        expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(`[toggleAutoApprove] postMessageToWebview failed: ${boom}`);
    });
    it("plusButtonClicked calls evictCurrentTask on the visible provider", async () => {
        const evictCurrentTask = vi.fn().mockResolvedValue(undefined);
        const refreshWorkspace = vi.fn().mockResolvedValue(undefined);
        mockVisibleProvider.evictCurrentTask = evictCurrentTask;
        mockVisibleProvider.refreshWorkspace = refreshWorkspace;
        await handlers["zoo-code.plusButtonClicked"]();
        expect(evictCurrentTask).toHaveBeenCalledTimes(1);
    });
    it("plusButtonClicked is a no-op when no visible provider", async () => {
        ;
        ClineProvider.getVisibleInstance.mockReturnValue(undefined);
        // Should not throw even with no visible provider
        await handlers["zoo-code.plusButtonClicked"]();
    });
});
describe("openClineInNewTab", () => {
    let mockOutputChannel;
    let mockContext;
    beforeEach(() => {
        vi.clearAllMocks();
        mockOutputChannel = {
            appendLine: vi.fn(),
            append: vi.fn(),
            clear: vi.fn(),
            hide: vi.fn(),
            name: "mock",
            replace: vi.fn(),
            show: vi.fn(),
            dispose: vi.fn(),
        };
        mockContext = {
            subscriptions: [],
            extensionUri: { path: "/mock/ext" },
        };
        const mockPanel = {
            webview: { postMessage: vi.fn() },
            onDidChangeViewState: vi.fn(),
            onDidDispose: vi.fn(),
        };
        vscode.window.createWebviewPanel.mockReturnValue(mockPanel);
        // Reset module-level panel state.
        setPanel(undefined, "sidebar");
        setPanel(undefined, "tab");
    });
    it.each([false, true])("clears a closed tab reference only if it is still current (replacement: %s)", async (replaced) => {
        await openClineInNewTab({
            context: mockContext,
            outputChannel: mockOutputChannel,
            webviewFocusTracker: new WebviewFocusTracker(),
        });
        const panel = vi.mocked(vscode.window.createWebviewPanel).mock.results[0].value;
        const onDispose = vi.mocked(panel.onDidDispose).mock.calls[0][0];
        const replacement = { ...panel };
        if (replaced)
            setPanel(replacement, "tab");
        onDispose();
        expect(getPanel()).toBe(replaced ? replacement : undefined);
    });
    it("creates a webview panel with title 'Zoo Code'", async () => {
        const webviewFocusTracker = new WebviewFocusTracker();
        await openClineInNewTab({ context: mockContext, outputChannel: mockOutputChannel, webviewFocusTracker });
        expect(ClineProvider).toHaveBeenCalledWith(mockContext, mockOutputChannel, "editor", await ContextProxy.getInstance(mockContext), webviewFocusTracker, undefined);
        expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith("zoo-code.TabPanelProvider", "Zoo Code", expect.any(Number), expect.objectContaining({
            enableScripts: true,
            retainContextWhenHidden: true,
        }));
    });
});
//# sourceMappingURL=registerCommands.spec.js.map