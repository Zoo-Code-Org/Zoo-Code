import { WebviewFocusTracker } from "../WebviewFocusTracker";
import { makeCompositeDisposable } from "../../../test-utils/vscode";
import { providerIdentifiers, RooCodeEventName } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { ContextProxy } from "../../config/ContextProxy";
import { Task } from "../../task/Task";
import { ProfileValidator } from "../../../shared/ProfileValidator";
import { ClineProvider } from "../ClineProvider";
import { safeWriteJson } from "../../../utils/safeWriteJson";
import { ShadowCheckpointService } from "../../../services/checkpoints/ShadowCheckpointService";
// Mock setup
vi.mock("p-wait-for", () => ({
    __esModule: true,
    default: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("fs/promises", () => ({
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(""),
    readdir: vi.fn().mockResolvedValue([]),
    unlink: vi.fn().mockResolvedValue(undefined),
    rmdir: vi.fn().mockResolvedValue(undefined),
    access: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("axios", () => ({
    default: {
        get: vi.fn().mockResolvedValue({ data: { data: [] } }),
        post: vi.fn(),
    },
    get: vi.fn().mockResolvedValue({ data: { data: [] } }),
    post: vi.fn(),
}));
vi.mock("delay", () => {
    const delayFn = (_ms) => Promise.resolve();
    delayFn.createDelay = () => delayFn;
    delayFn.reject = () => Promise.reject(new Error("Delay rejected"));
    delayFn.range = () => Promise.resolve();
    return { default: delayFn };
});
vi.mock("../../prompts/sections/custom-instructions");
vi.mock("../../../utils/storage", () => ({
    getSettingsDirectoryPath: vi.fn().mockResolvedValue("/test/settings/path"),
    getTaskDirectoryPath: vi.fn().mockResolvedValue("/test/task/path"),
    getGlobalStoragePath: vi.fn().mockResolvedValue("/test/storage/path"),
    getStorageBasePath: vi.fn().mockImplementation((defaultPath) => {
        return defaultPath;
    }),
}));
vi.mock("../../../utils/safeWriteJson", () => ({
    safeWriteJson: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@modelcontextprotocol/sdk/types.js", () => ({
    CallToolResultSchema: {},
    ListResourcesResultSchema: {},
    ListResourceTemplatesResultSchema: {},
    ListToolsResultSchema: {},
    ReadResourceResultSchema: {},
    ErrorCode: {
        InvalidRequest: "InvalidRequest",
        MethodNotFound: "MethodNotFound",
        InternalError: "InternalError",
    },
    McpError: class McpError extends Error {
        code;
        constructor(code, message) {
            super(message);
            this.code = code;
            this.name = "McpError";
        }
    },
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
    Client: vi.fn().mockImplementation(function () {
        return {
            connect: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
            listTools: vi.fn().mockResolvedValue({ tools: [] }),
            callTool: vi.fn().mockResolvedValue({ content: [] }),
        };
    }),
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
    StdioClientTransport: vi.fn().mockImplementation(function () {
        return {
            connect: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
        };
    }),
}));
vi.mock("vscode", () => ({
    ExtensionContext: vi.fn(),
    OutputChannel: vi.fn(),
    WebviewView: vi.fn(),
    Disposable: { from: (...subscriptions) => makeCompositeDisposable(...subscriptions) },
    Uri: {
        joinPath: vi.fn(),
        file: vi.fn(),
    },
    CodeActionKind: {
        QuickFix: { value: "quickfix" },
        RefactorRewrite: { value: "refactor.rewrite" },
    },
    commands: {
        executeCommand: vi.fn().mockResolvedValue(undefined),
    },
    window: {
        showInformationMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        showErrorMessage: vi.fn(),
        onDidChangeActiveTextEditor: vi.fn(() => ({ dispose: vi.fn() })),
    },
    workspace: {
        getConfiguration: vi.fn().mockReturnValue({
            get: vi.fn().mockReturnValue([]),
            update: vi.fn(),
        }),
        onDidChangeConfiguration: vi.fn().mockImplementation(() => {
            return {
                dispose: vi.fn(),
            };
        }),
        onDidSaveTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
        onDidChangeTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
        onDidOpenTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
        onDidCloseTextDocument: vi.fn(() => ({ dispose: vi.fn() })),
    },
    env: {
        uriScheme: "vscode",
        language: "en",
        appName: "Visual Studio Code",
    },
    ExtensionMode: {
        Production: 1,
        Development: 2,
        Test: 3,
    },
    version: "1.85.0",
}));
vi.mock("../../../utils/tts", () => ({
    setTtsEnabled: vi.fn(),
    setTtsSpeed: vi.fn(),
}));
vi.mock("../../../api", () => ({
    buildApiHandler: vi.fn().mockReturnValue({
        getModel: vi.fn().mockReturnValue({
            id: "claude-3-sonnet",
        }),
    }),
}));
vi.mock("../../prompts/system", () => ({
    SYSTEM_PROMPT: vi.fn().mockImplementation(async () => "mocked system prompt"),
    codeMode: "code",
}));
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => {
    return {
        default: vi.fn().mockImplementation(function () {
            return {
                initializeFilePaths: vi.fn(),
                dispose: vi.fn(),
            };
        }),
    };
});
vi.mock("../../task/Task", () => ({
    Task: vi.fn().mockImplementation(function (options) {
        return {
            api: undefined,
            abortTask: vi.fn(),
            handleWebviewAskResponse: vi.fn(),
            clineMessages: [],
            apiConversationHistory: [],
            overwriteClineMessages: vi.fn(),
            overwriteApiConversationHistory: vi.fn(),
            getTaskNumber: vi.fn().mockReturnValue(0),
            setTaskNumber: vi.fn(),
            setParentTask: vi.fn(),
            setRootTask: vi.fn(),
            taskId: options?.historyItem?.id || "test-task-id",
            emit: vi.fn(),
        };
    }),
}));
vi.mock("../../../integrations/misc/extract-text", () => ({
    extractTextFromFile: vi.fn().mockResolvedValue("file content"),
}));
vi.mock("../../../api/providers/fetchers/modelCache", () => ({
    getModels: vi.fn().mockResolvedValue({}),
    flushModels: vi.fn(),
    getModelsFromCache: vi.fn().mockReturnValue(undefined),
}));
vi.mock("../../../shared/modes", () => ({
    modes: [{ slug: "code", name: "Code Mode", roleDefinition: "You are a code assistant", groups: ["read", "edit"] }],
    getModeBySlug: vi.fn().mockReturnValue({
        slug: "code",
        name: "Code Mode",
        roleDefinition: "You are a code assistant",
        groups: ["read", "edit"],
    }),
    getGroupName: vi.fn().mockReturnValue("General Tools"),
    defaultModeSlug: "code",
}));
vi.mock("../diff/strategies/multi-search-replace", () => ({
    MultiSearchReplaceDiffStrategy: vi.fn().mockImplementation(function () {
        return {
            getName: () => "test-strategy",
            applyDiff: vi.fn(),
        };
    }),
}));
vi.mock("@roo-code/cloud", () => ({
    CloudService: {
        hasInstance: vi.fn().mockReturnValue(true),
        get instance() {
            return {
                isAuthenticated: vi.fn().mockReturnValue(false),
                getAllowList: vi.fn().mockResolvedValue("*"),
                getUserInfo: vi.fn().mockReturnValue(null),
                canShareTask: vi.fn().mockResolvedValue(false),
                canSharePublicly: vi.fn().mockResolvedValue(false),
                getOrganizationSettings: vi.fn().mockReturnValue(null),
                getOrganizationMemberships: vi.fn().mockResolvedValue([]),
                getUserSettings: vi.fn().mockReturnValue(null),
                isTaskSyncEnabled: vi.fn().mockReturnValue(false),
                off: vi.fn(),
            };
        },
    },
    getRooCodeApiUrl: vi.fn().mockReturnValue("https://app.roocode.com"),
}));
afterAll(() => {
    vi.restoreAllMocks();
});
describe("ClineProvider Task History Synchronization", () => {
    let provider;
    let mockContext;
    let mockOutputChannel;
    let mockWebviewView;
    let mockPostMessage;
    let taskHistoryState;
    beforeEach(async () => {
        vi.clearAllMocks();
        if (!TelemetryService.hasInstance()) {
            TelemetryService.createInstance([]);
        }
        // Initialize task history state
        taskHistoryState = [];
        const globalState = {
            mode: "code",
            currentApiConfigName: "current-config",
            taskHistory: taskHistoryState,
        };
        const secrets = {};
        mockContext = {
            extensionPath: "/test/path",
            extensionUri: { fsPath: "/test/path" },
            globalState: {
                get: vi.fn().mockImplementation((key) => {
                    return globalState[key];
                }),
                update: vi.fn().mockImplementation((key, value) => {
                    globalState[key] = value;
                    if (key === "taskHistory") {
                        taskHistoryState = value;
                    }
                }),
                keys: vi.fn().mockImplementation(() => {
                    return Object.keys(globalState);
                }),
            },
            secrets: {
                get: vi.fn().mockImplementation((key) => {
                    return secrets[key];
                }),
                store: vi.fn().mockImplementation((key, value) => {
                    return (secrets[key] = value);
                }),
                delete: vi.fn().mockImplementation((key) => {
                    return delete secrets[key];
                }),
            },
            workspaceState: {
                get: vi.fn().mockReturnValue(undefined),
                update: vi.fn().mockResolvedValue(undefined),
                keys: vi.fn().mockReturnValue([]),
            },
            subscriptions: [],
            extension: {
                packageJSON: { version: "1.0.0" },
            },
            globalStorageUri: {
                fsPath: "/test/storage/path",
            },
        };
        mockOutputChannel = {
            appendLine: vi.fn(),
            clear: vi.fn(),
            dispose: vi.fn(),
        };
        mockPostMessage = vi.fn();
        mockWebviewView = {
            webview: {
                postMessage: mockPostMessage,
                html: "",
                options: {},
                onDidReceiveMessage: vi.fn(),
                asWebviewUri: vi.fn(),
                cspSource: "vscode-webview://test-csp-source",
            },
            visible: true,
            onDidDispose: vi.fn().mockImplementation(() => {
                return { dispose: vi.fn() };
            }),
            onDidChangeVisibility: vi.fn().mockImplementation(() => {
                return { dispose: vi.fn() };
            }),
        };
        provider = new ClineProvider(mockContext, mockOutputChannel, "sidebar", new ContextProxy(mockContext), new WebviewFocusTracker());
        // Wait for the async TaskHistoryStore initialization to complete
        // (fire-and-forget from the constructor; microtasks need to flush)
        await new Promise((resolve) => setTimeout(resolve, 10));
        provider.customModesManager = {
            updateCustomMode: vi.fn().mockResolvedValue(undefined),
            getCustomModes: vi.fn().mockResolvedValue([]),
            dispose: vi.fn(),
        };
        // Mock getMcpHub
        provider.getMcpHub = vi.fn().mockReturnValue({
            listTools: vi.fn().mockResolvedValue([]),
            callTool: vi.fn().mockResolvedValue({ content: [] }),
            listResources: vi.fn().mockResolvedValue([]),
            readResource: vi.fn().mockResolvedValue({ contents: [] }),
            getAllServers: vi.fn().mockReturnValue([]),
        });
    });
    // Helper to create valid HistoryItem with required fields
    const createHistoryItem = (overrides) => ({
        number: 1,
        ts: Date.now(),
        tokensIn: 100,
        tokensOut: 50,
        totalCost: 0.01,
        ...overrides,
    });
    // Helper to find calls by message type
    const findCallsByType = (calls, type) => {
        return calls.filter((call) => call[0]?.type === type);
    };
    it("uses per-task files without registering a globalState write-through callback", () => {
        expect(provider.taskHistoryStore["onWrite"]).toBeUndefined();
    });
    it("does not write task history to globalState after a history mutation", async () => {
        vi.mocked(mockContext.globalState.update).mockClear();
        await provider.updateTaskHistory(createHistoryItem({ id: "file-backed-task", task: "File-backed task" }), {
            broadcast: false,
        });
        expect(mockContext.globalState.update).not.toHaveBeenCalledWith("taskHistory", expect.anything());
    });
    it("does not write task history to globalState during disposal", async () => {
        await provider.updateTaskHistory(createHistoryItem({ id: "disposed-file-backed-task", task: "Disposed file-backed task" }), { broadcast: false });
        vi.mocked(mockContext.globalState.update).mockClear();
        await provider.dispose();
        expect(mockContext.globalState.update).not.toHaveBeenCalledWith("taskHistory", expect.anything());
    });
    describe("updateTaskHistory", () => {
        it("broadcasts task history update by default", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            const historyItem = createHistoryItem({
                id: "task-1",
                task: "Test task",
            });
            await provider.updateTaskHistory(historyItem);
            // Should have called postMessage with taskHistoryItemUpdated
            const taskHistoryItemUpdatedCalls = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated");
            expect(taskHistoryItemUpdatedCalls.length).toBeGreaterThanOrEqual(1);
            const lastCall = taskHistoryItemUpdatedCalls[taskHistoryItemUpdatedCalls.length - 1];
            expect(lastCall[0].type).toBe("taskHistoryItemUpdated");
            expect(lastCall[0].taskHistoryItem).toBeDefined();
            expect(lastCall[0].taskHistoryItem.id).toBe("task-1");
        });
        it("does not broadcast when broadcast option is false", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            // Clear previous calls
            mockPostMessage.mockClear();
            const historyItem = createHistoryItem({
                id: "task-2",
                task: "Test task 2",
            });
            await provider.updateTaskHistory(historyItem, { broadcast: false });
            // Should NOT have called postMessage with taskHistoryItemUpdated
            const taskHistoryItemUpdatedCalls = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated");
            expect(taskHistoryItemUpdatedCalls.length).toBe(0);
        });
        it("does not broadcast when view is not launched", async () => {
            // Do not resolve webview and keep isViewLaunched false
            provider.isViewLaunched = false;
            const historyItem = createHistoryItem({
                id: "task-3",
                task: "Test task 3",
            });
            await provider.updateTaskHistory(historyItem);
            // Should NOT have called postMessage with taskHistoryItemUpdated
            const taskHistoryItemUpdatedCalls = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated");
            expect(taskHistoryItemUpdatedCalls.length).toBe(0);
        });
        it("preserves delegated metadata on partial update unless explicitly overwritten (UTH-02)", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            const initial = createHistoryItem({
                id: "task-delegated-metadata",
                task: "Delegated task",
                status: "delegated",
                delegatedToId: "child-1",
                awaitingChildId: "child-1",
                childIds: ["child-1"],
            });
            await provider.updateTaskHistory(initial, { broadcast: false });
            // Partial update intentionally omits delegated metadata fields.
            const partialUpdate = {
                ...createHistoryItem({ id: "task-delegated-metadata", task: "Delegated task (updated)" }),
                status: "active",
            };
            const updatedHistory = await provider.updateTaskHistory(partialUpdate, { broadcast: false });
            const updatedItem = updatedHistory.find((item) => item.id === "task-delegated-metadata");
            expect(updatedItem).toBeDefined();
            expect(updatedItem?.status).toBe("active");
            expect(updatedItem?.delegatedToId).toBe("child-1");
            expect(updatedItem?.awaitingChildId).toBe("child-1");
            expect(updatedItem?.childIds).toEqual(["child-1"]);
        });
        it("invalidates recentTasksCache on updateTaskHistory (UTH-04)", async () => {
            const workspace = provider.cwd;
            const tsBase = Date.now();
            await provider.updateTaskHistory(createHistoryItem({
                id: "cache-seed",
                task: "Cache seed",
                workspace,
                ts: tsBase,
            }), { broadcast: false });
            const initialRecent = provider.getRecentTasks();
            expect(initialRecent).toContain("cache-seed");
            // Prime cache and verify internal cache is set.
            expect(provider.recentTasksCache).toEqual(initialRecent);
            await provider.updateTaskHistory(createHistoryItem({
                id: "cache-new",
                task: "Cache new",
                workspace,
                ts: tsBase + 1,
            }), { broadcast: false });
            // Direct assertion for invalidation side-effect.
            expect(provider.recentTasksCache).toBeUndefined();
            const recomputedRecent = provider.getRecentTasks();
            expect(recomputedRecent).toContain("cache-new");
        });
        it("updates existing task in history", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            const historyItem = createHistoryItem({
                id: "task-update",
                task: "Original task",
            });
            await provider.updateTaskHistory(historyItem);
            // Update the same task
            const updatedItem = {
                ...historyItem,
                task: "Updated task",
                tokensIn: 200,
            };
            await provider.updateTaskHistory(updatedItem);
            // Verify the update was persisted in the store
            const storeHistory = provider.taskHistoryStore.getAll();
            expect(storeHistory).toEqual(expect.arrayContaining([expect.objectContaining({ id: "task-update", task: "Updated task" })]));
            // Should not have duplicates
            const matchingItems = storeHistory.filter((item) => item.id === "task-update");
            expect(matchingItems.length).toBe(1);
        });
        it("returns the updated task history array", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            const historyItem = createHistoryItem({
                id: "task-return",
                task: "Return test task",
            });
            const result = await provider.updateTaskHistory(historyItem);
            expect(Array.isArray(result)).toBe(true);
            expect(result.some((item) => item.id === "task-return")).toBe(true);
        });
    });
    describe("autoTitle", () => {
        const getStored = (id) => provider.taskHistoryStore.get(id);
        beforeEach(() => {
            // fs is mocked in this suite, so serve the persisted record from the store cache.
            vi.mocked(safeWriteJson).mockImplementation(async (_path, data, options) => {
                // Apply the merge callback against the cached record, as the real writer does against disk.
                const existing = provider.taskHistoryStore.get(data.id) ?? null;
                options?.merge?.(existing, data);
            });
            Reflect.set(provider.taskHistoryStore, "readTaskFileForAutoTitle", async (id) => {
                const cached = provider.taskHistoryStore.get(id);
                return cached ? { kind: "found", item: structuredClone(cached) } : { kind: "missing" };
            });
        });
        afterEach(() => {
            vi.mocked(safeWriteJson).mockResolvedValue(undefined);
        });
        it("does not let a stale snapshot overwrite or clear a stored autoTitle", async () => {
            await provider.updateTaskHistory(createHistoryItem({ id: "task-auto", task: "Long prompt" }), {
                broadcast: false,
            });
            await provider.setAutoTitle("task-auto", "Generated title");
            await provider.updateTaskHistory({ ...createHistoryItem({ id: "task-auto", task: "Long prompt" }), autoTitle: "Stale", tokensIn: 5 }, { broadcast: false });
            await provider.updateTaskHistory(createHistoryItem({ id: "task-auto", task: "Long prompt" }), {
                broadcast: false,
            });
            expect(getStored("task-auto")).toMatchObject({ autoTitle: "Generated title" });
        });
        it("does not let updateTaskHistory write an autoTitle", async () => {
            await provider.updateTaskHistory({ ...createHistoryItem({ id: "task-new", task: "New task" }), autoTitle: "Sneaky" }, {
                broadcast: false,
            });
            expect(getStored("task-new")?.autoTitle).toBeUndefined();
        });
        it("setAutoTitle broadcasts the updated item", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            await provider.updateTaskHistory(createHistoryItem({ id: "task-bc", task: "Long prompt" }));
            mockPostMessage.mockClear();
            await provider.setAutoTitle("task-bc", "Generated");
            const updates = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated");
            expect(updates.at(-1)?.[0].taskHistoryItem).toMatchObject({ id: "task-bc", autoTitle: "Generated" });
        });
        it("setAutoTitle keeps the first title and ignores unknown tasks", async () => {
            await provider.updateTaskHistory(createHistoryItem({ id: "task-once", task: "Long prompt" }), {
                broadcast: false,
            });
            await provider.setAutoTitle("task-once", "First");
            await provider.setAutoTitle("task-once", "Second");
            await provider.setAutoTitle("missing-task", "Nope");
            expect(getStored("task-once")?.autoTitle).toBe("First");
            expect(getStored("missing-task")).toBeUndefined();
        });
    });
    describe("renameTaskWithId", () => {
        const getStored = (id) => provider.taskHistoryStore.get(id);
        it("stores a trimmed title and broadcasts the updated item", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            await provider.updateTaskHistory(createHistoryItem({ id: "task-rename", task: "Original prompt" }));
            mockPostMessage.mockClear();
            await provider.renameTaskWithId("task-rename", "  Renamed  ");
            expect(getStored("task-rename")).toMatchObject({ title: "Renamed", task: "Original prompt" });
            const updates = findCallsByType(mockPostMessage.mock.calls, "taskHistoryItemUpdated");
            expect(updates.at(-1)?.[0].taskHistoryItem).toMatchObject({ id: "task-rename", title: "Renamed" });
        });
        it.each([
            ["an empty string", ""],
            ["whitespace", "   "],
            ["undefined", undefined],
        ])("clears the title when given %s", async (_label, title) => {
            // Set the starting title through the rename path: updateTaskHistory drops `title`.
            await provider.updateTaskHistory(createHistoryItem({ id: "task-clear", task: "Original prompt" }), {
                broadcast: false,
            });
            await provider.renameTaskWithId("task-clear", "Old title");
            expect(getStored("task-clear")?.title).toBe("Old title");
            await provider.renameTaskWithId("task-clear", title);
            expect(getStored("task-clear")?.title).toBeUndefined();
            expect(getStored("task-clear")?.task).toBe("Original prompt");
        });
        it("keeps the title when the task later saves metadata without one", async () => {
            const item = createHistoryItem({ id: "task-keep", task: "Original prompt", status: "active" });
            await provider.updateTaskHistory(item, { broadcast: false });
            await provider.renameTaskWithId("task-keep", "Renamed");
            // Mirrors Task.saveClineMessages(), whose taskMetadata() result never carries a title.
            await provider.updateTaskHistory({ ...item, tokensIn: 500 }, { broadcast: false });
            expect(getStored("task-keep")).toMatchObject({ title: "Renamed", tokensIn: 500 });
        });
        it("keeps a concurrent task save that is queued before the rename", async () => {
            const item = createHistoryItem({ id: "task-race", task: "Original prompt", status: "active" });
            await provider.updateTaskHistory(item, { broadcast: false });
            // Start the save without awaiting it, so the rename runs while the save is queued.
            const save = provider.updateTaskHistory({ ...item, tokensIn: 500 }, { broadcast: false });
            const rename = provider.renameTaskWithId("task-race", "Renamed");
            await Promise.all([save, rename]);
            expect(getStored("task-race")).toMatchObject({ title: "Renamed", tokensIn: 500 });
        });
        it("does not write a title through a full-item update", async () => {
            await provider.updateTaskHistory(createHistoryItem({ id: "task-title-owner", task: "Original prompt", title: "Stale title" }), { broadcast: false });
            expect(getStored("task-title-owner")).toMatchObject({ id: "task-title-owner", task: "Original prompt" });
            expect(getStored("task-title-owner")?.title).toBeUndefined();
        });
        it("does not revert a rename when a full-item update from an older snapshot lands", async () => {
            const item = createHistoryItem({ id: "task-stale-write", task: "Original prompt", status: "active" });
            await provider.updateTaskHistory(item, { broadcast: false });
            // A prior rename leaves a title on the record; a caller reading the item now
            // (e.g. onTaskCompleted, mode or profile switch) captures it in a pre-lock snapshot.
            await provider.renameTaskWithId("task-stale-write", "Old title");
            const staleSnapshot = { ...item, title: "Old title" };
            // A queued rename completes after the snapshot was taken.
            await provider.renameTaskWithId("task-stale-write", "Renamed");
            await provider.updateTaskHistory({ ...staleSnapshot, status: "completed" }, { broadcast: false });
            expect(getStored("task-stale-write")).toMatchObject({ title: "Renamed", status: "completed" });
        });
        it("does nothing for an unknown task", async () => {
            const logSpy = vi.spyOn(provider, "log");
            await provider.renameTaskWithId("missing-task", "Renamed");
            expect(getStored("missing-task")).toBeUndefined();
            expect(logSpy).toHaveBeenCalledWith("[renameTaskWithId] task missing-task not found in history");
        });
    });
    describe("broadcastTaskHistoryUpdate", () => {
        it("sends taskHistoryUpdated message with sorted history", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            const now = Date.now();
            const items = [
                createHistoryItem({ id: "old", ts: now - 10000, task: "Old task" }),
                createHistoryItem({ id: "new", ts: now, task: "New task", number: 2 }),
            ];
            // Clear previous calls
            mockPostMessage.mockClear();
            await provider.broadcastTaskHistoryUpdate(items);
            expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({
                type: "taskHistoryUpdated",
                taskHistory: expect.any(Array),
            }));
            // Verify the history is sorted (newest first)
            const calls = mockPostMessage.mock.calls;
            const call = calls.find((c) => c[0]?.type === "taskHistoryUpdated");
            const sentHistory = call?.[0]?.taskHistory;
            expect(sentHistory[0].id).toBe("new"); // Newest should be first
            expect(sentHistory[1].id).toBe("old"); // Oldest should be second
        });
        it("filters out invalid history items", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            const now = Date.now();
            const items = [
                createHistoryItem({ id: "valid", ts: now, task: "Valid task" }),
                createHistoryItem({ id: "no-ts", ts: 0, task: "No timestamp", number: 2 }), // Invalid: ts is 0/falsy
                createHistoryItem({ id: "no-task", ts: now, task: "", number: 3 }), // Invalid: empty task
            ];
            // Clear previous calls
            mockPostMessage.mockClear();
            await provider.broadcastTaskHistoryUpdate(items);
            const calls = mockPostMessage.mock.calls;
            const call = calls.find((c) => c[0]?.type === "taskHistoryUpdated");
            const sentHistory = call?.[0]?.taskHistory;
            // Only valid item should be included
            expect(sentHistory.length).toBe(1);
            expect(sentHistory[0].id).toBe("valid");
        });
        it("reads from store when no history is provided", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            provider.isViewLaunched = true;
            // Populate the store with an item
            const now = Date.now();
            await provider.updateTaskHistory(createHistoryItem({ id: "from-store", ts: now, task: "Store task" }), {
                broadcast: false,
            });
            // Clear previous calls
            mockPostMessage.mockClear();
            await provider.broadcastTaskHistoryUpdate();
            const calls = mockPostMessage.mock.calls;
            const call = calls.find((c) => c[0]?.type === "taskHistoryUpdated");
            const sentHistory = call?.[0]?.taskHistory;
            expect(sentHistory.length).toBeGreaterThanOrEqual(1);
            expect(sentHistory.some((item) => item.id === "from-store")).toBe(true);
        });
    });
    describe("task history includes all workspaces", () => {
        it("uses the default profile name when no task is active and no profile is saved", async () => {
            await provider["updateGlobalState"]("currentApiConfigName", undefined);
            const state = await provider.getStateToPostToWebview();
            expect(state.currentTaskId).toBeUndefined();
            expect(state.currentApiConfigName).toBe("default");
        });
        it("projects the active task's local mode and provider profile", async () => {
            const activeTask = {
                taskId: "task-local-context",
                taskMode: "ask",
                taskApiConfigName: undefined,
                apiConfiguration: {
                    apiProvider: providerIdentifiers.openrouter,
                    openRouterModelId: "task-local-model",
                },
                clineMessages: [],
                todoList: [],
                messageQueueService: { messages: [] },
            };
            // The module-level Task mock intentionally implements only the fields this provider-state test reads.
            provider["taskRegistry"].push(activeTask);
            await provider.updateTaskHistory(createHistoryItem({
                id: activeTask.taskId,
                task: "Task-local context",
                mode: "ask",
                apiConfigName: undefined,
            }), { broadcast: false });
            const state = await provider.getStateToPostToWebview();
            expect(state.mode).toBe("ask");
            expect(state.currentApiConfigName).toBeUndefined();
            expect(state.apiConfiguration).toEqual(activeTask.apiConfiguration);
            expect(state.currentTaskId).toBe(activeTask.taskId);
        });
        it("passes the profile's tool repetition limits to the Task when resuming from history", async () => {
            const state = await provider.getState();
            vi.spyOn(provider, "getState").mockResolvedValue({
                ...state,
                apiConfiguration: { ...state.apiConfiguration, consecutiveMistakeLimit: 6, toolRepetitionSoftLimit: 4 },
            });
            await provider.createTaskWithHistoryItem(createHistoryItem({ id: "resumed-task", task: "Resumed task" }), {
                startTask: false,
            });
            expect(vi.mocked(Task)).toHaveBeenCalledWith(expect.objectContaining({
                historyItem: expect.objectContaining({ id: "resumed-task" }),
                consecutiveMistakeLimit: 6,
                toolRepetitionSoftLimit: 4,
            }));
        });
        it("validates and applies the delegated child's effective profile", async () => {
            const effectiveConfiguration = {
                apiProvider: providerIdentifiers.openrouter,
                openRouterModelId: "allowed-child-model",
                consecutiveMistakeLimit: 7,
                toolRepetitionSoftLimit: 4,
            };
            const isProfileAllowed = vi.spyOn(ProfileValidator, "isProfileAllowed").mockReturnValue(true);
            const parentTask = { taskId: "parent", workspacePath: "/test/workspace" };
            await provider.createTask("child", undefined, parentTask, {
                startTask: false,
                handoffExecutionContext: {
                    mode: "ask",
                    apiConfigName: "allowed-child",
                    apiConfiguration: effectiveConfiguration,
                },
            });
            expect(isProfileAllowed).toHaveBeenCalledWith(effectiveConfiguration, expect.anything());
            expect(vi.mocked(Task)).toHaveBeenCalledWith(expect.objectContaining({ consecutiveMistakeLimit: 7, toolRepetitionSoftLimit: 4 }));
        });
        it("rejects a delegated child when its effective profile is not allowed", async () => {
            const effectiveConfiguration = {
                apiProvider: providerIdentifiers.openrouter,
                openRouterModelId: "blocked-child-model",
            };
            vi.spyOn(ProfileValidator, "isProfileAllowed").mockReturnValue(false);
            const parentTask = { taskId: "parent", workspacePath: "/test/workspace" };
            await expect(provider.createTask("child", undefined, parentTask, {
                startTask: false,
                handoffExecutionContext: {
                    mode: "ask",
                    apiConfigName: "blocked-child",
                    apiConfiguration: effectiveConfiguration,
                },
            })).rejects.toThrow("errors.violated_organization_allowlist");
            expect(vi.mocked(Task)).not.toHaveBeenCalled();
        });
        it("getStateToPostToWebview returns tasks from all workspaces", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            const now = Date.now();
            // Populate the store with multi-workspace items
            await provider.updateTaskHistory(createHistoryItem({
                id: "ws1-task",
                ts: now,
                task: "Workspace 1 task",
                workspace: "/path/to/workspace1",
            }), { broadcast: false });
            await provider.updateTaskHistory(createHistoryItem({
                id: "ws2-task",
                ts: now - 1000,
                task: "Workspace 2 task",
                workspace: "/path/to/workspace2",
                number: 2,
            }), { broadcast: false });
            await provider.updateTaskHistory(createHistoryItem({
                id: "ws3-task",
                ts: now - 2000,
                task: "Workspace 3 task",
                workspace: "/different/workspace",
                number: 3,
            }), { broadcast: false });
            const state = await provider.getStateToPostToWebview();
            // All tasks from all workspaces should be included
            expect(state.taskHistory.length).toBe(3);
            expect(state.taskHistory.some((item) => item.workspace === "/path/to/workspace1")).toBe(true);
            expect(state.taskHistory.some((item) => item.workspace === "/path/to/workspace2")).toBe(true);
            expect(state.taskHistory.some((item) => item.workspace === "/different/workspace")).toBe(true);
        });
    });
    describe("taskHistory write lock (mutex)", () => {
        it("serializes concurrent updateTaskHistory calls so no entries are lost", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            // Fire 5 concurrent updateTaskHistory calls
            const items = Array.from({ length: 5 }, (_, i) => createHistoryItem({ id: `concurrent-${i}`, task: `Task ${i}` }));
            await Promise.all(items.map((item) => provider.updateTaskHistory(item, { broadcast: false })));
            // All 5 entries must survive (read from store, not debounced globalState)
            const history = provider.taskHistoryStore.getAll();
            const ids = history.map((h) => h.id);
            for (const item of items) {
                expect(ids).toContain(item.id);
            }
            expect(history.length).toBe(5);
        });
        it("serializes concurrent update and deleteTaskFromState so they don't corrupt each other", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            // Seed with two items
            const keep = createHistoryItem({ id: "keep-me", task: "Keep" });
            const remove = createHistoryItem({ id: "remove-me", task: "Remove" });
            await provider.updateTaskHistory(keep, { broadcast: false });
            await provider.updateTaskHistory(remove, { broadcast: false });
            // Concurrently: add a new item AND delete "remove-me"
            const newItem = createHistoryItem({ id: "new-item", task: "New" });
            await Promise.all([
                provider.updateTaskHistory(newItem, { broadcast: false }),
                provider.deleteTaskFromState("remove-me"),
            ]);
            const history = provider.taskHistoryStore.getAll();
            const ids = history.map((h) => h.id);
            expect(ids).toContain("keep-me");
            expect(ids).toContain("new-item");
            expect(ids).not.toContain("remove-me");
        });
        it("does not block subsequent writes when a previous store write errors", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            // Temporarily make the store's safeWriteJson throw
            const { safeWriteJson } = await import("../../../utils/safeWriteJson");
            const mockSafeWriteJson = vi.mocked(safeWriteJson);
            let callCount = 0;
            mockSafeWriteJson.mockImplementation(async () => {
                callCount++;
                if (callCount === 1) {
                    throw new Error("simulated write failure");
                }
            });
            // First call should fail (store write failure)
            const item1 = createHistoryItem({ id: "fail-item", task: "Fail" });
            await expect(provider.updateTaskHistory(item1, { broadcast: false })).rejects.toThrow("simulated write failure");
            // Restore mock
            mockSafeWriteJson.mockResolvedValue(undefined);
            // Second call should still succeed (store lock not stuck)
            const item2 = createHistoryItem({ id: "ok-item", task: "OK" });
            const result = await provider.updateTaskHistory(item2, { broadcast: false });
            expect(result.some((h) => h.id === "ok-item")).toBe(true);
        });
        it("serializes concurrent updates to the same item preserving the last write", async () => {
            await provider.resolveWebviewView(mockWebviewView);
            const base = createHistoryItem({ id: "race-item", task: "Original" });
            await provider.updateTaskHistory(base, { broadcast: false });
            // Fire two concurrent updates to the same item
            await Promise.all([
                provider.updateTaskHistory(createHistoryItem({ id: "race-item", task: "Original", tokensIn: 111 }), {
                    broadcast: false,
                }),
                provider.updateTaskHistory(createHistoryItem({ id: "race-item", task: "Original", tokensIn: 222 }), {
                    broadcast: false,
                }),
            ]);
            const history = provider.taskHistoryStore.getAll();
            const item = history.find((h) => h.id === "race-item");
            expect(item).toBeDefined();
            // The second write (tokensIn: 222) should be the last one since writes are serialized
            expect(item.tokensIn).toBe(222);
        });
    });
    describe("taskCreationCallback — onTaskCompleted listener", () => {
        function makeFakeTask(taskId) {
            const listeners = {};
            return {
                taskId,
                on: (event, fn) => {
                    listeners[event] = listeners[event] ?? [];
                    listeners[event].push(fn);
                },
                // Returns a promise that resolves when all async listeners have settled.
                emit: async (event, ...args) => {
                    await Promise.all((listeners[event] ?? []).map((fn) => Promise.resolve(fn(...args))));
                },
            };
        }
        it("writes completed status when task is not already completed", async () => {
            const existing = createHistoryItem({ id: "task-cb-1", task: "T" });
            await provider.updateTaskHistory(existing, { broadcast: false });
            const fakeTask = makeFakeTask("task-cb-1");
            provider.taskCreationCallback(fakeTask);
            await fakeTask.emit(RooCodeEventName.TaskCompleted, "task-cb-1", {}, {});
            const stored = provider.taskHistoryStore.get("task-cb-1");
            expect(stored?.status).toBe("completed");
        });
        it("skips the write when task is already completed", async () => {
            const existing = createHistoryItem({ id: "task-cb-2", task: "T", status: "completed" });
            await provider.updateTaskHistory(existing, { broadcast: false });
            const updateSpy = vi.spyOn(provider, "updateTaskHistory");
            const fakeTask = makeFakeTask("task-cb-2");
            provider.taskCreationCallback(fakeTask);
            await fakeTask.emit(RooCodeEventName.TaskCompleted, "task-cb-2", {}, {});
            // updateTaskHistory is called initially to store the item, but should NOT be
            // called again by onTaskCompleted since it's already completed.
            const onTaskCompletedCalls = updateSpy.mock.calls.filter((c) => {
                const item = c[0];
                return item?.id === "task-cb-2" && item?.status === "completed";
            });
            // It was written with completed status already; the callback must not re-write.
            expect(onTaskCompletedCalls.length).toBe(0);
        });
        it("logs and does not throw when updateTaskHistory rejects", async () => {
            const existing = createHistoryItem({ id: "task-cb-3", task: "T" });
            await provider.updateTaskHistory(existing, { broadcast: false });
            vi.spyOn(provider, "updateTaskHistory").mockRejectedValueOnce(new Error("disk full"));
            const logSpy = vi.spyOn(provider, "log");
            const fakeTask = makeFakeTask("task-cb-3");
            provider.taskCreationCallback(fakeTask);
            await fakeTask.emit(RooCodeEventName.TaskCompleted, "task-cb-3", {}, {});
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("[onTaskCompleted] Failed to write"));
        });
        it("onTaskAborted does not call createTaskWithHistoryItem", async () => {
            // Store the item so getTaskWithId succeeds: without it, the old branch's catch
            // swallows the error and the test passes even if the branch comes back.
            const existing = createHistoryItem({ id: "task-abort-1", task: "T" });
            await provider.updateTaskHistory(existing, { broadcast: false });
            const createSpy = vi.spyOn(provider, "createTaskWithHistoryItem");
            const abortedListener = vi.fn();
            provider.on(RooCodeEventName.TaskAborted, abortedListener);
            const fakeTask = { ...makeFakeTask("task-abort-1"), abortReason: "streaming_failed" };
            // Double cast: taskCreationCallback reads only on/taskId/abortReason from the fake.
            provider["taskCreationCallback"](fakeTask);
            await fakeTask.emit(RooCodeEventName.TaskAborted);
            expect(abortedListener).toHaveBeenCalledExactlyOnceWith("task-abort-1");
            expect(createSpy).not.toHaveBeenCalled();
        });
        it("emits delegated completion through the provider after the child is disposed", () => {
            const listener = vi.fn();
            provider.on(RooCodeEventName.TaskCompleted, listener);
            provider.emitDelegatedTaskCompleted("child-task", {}, {});
            expect(listener).toHaveBeenCalledTimes(1);
            expect(listener).toHaveBeenCalledWith("child-task", {}, {});
        });
    });
    describe("taskCreationCallback — task title wiring", () => {
        function makeTitleTask(taskId, abortReason) {
            const listeners = new Map();
            return {
                taskId,
                abortReason,
                apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
                on: (event, fn) => {
                    listeners.set(event, [...(listeners.get(event) ?? []), fn]);
                },
                off: (event, fn) => {
                    listeners.set(event, (listeners.get(event) ?? []).filter((listener) => listener !== fn));
                },
                emit: async (event, ...args) => {
                    await Promise.all((listeners.get(event) ?? []).map((fn) => Promise.resolve(fn(...args))));
                },
            };
        }
        function register(fakeTask) {
            // Double cast: taskCreationCallback reads only on/off/taskId/abortReason/apiConfiguration from the fake.
            const task = fakeTask;
            provider["taskCreationCallback"](task);
            return task;
        }
        it("registers a new task as a title candidate", () => {
            const onTaskCreated = vi.spyOn(provider["taskTitleService"], "onTaskCreated");
            const fakeTask = makeTitleTask("title-created");
            register(fakeTask);
            expect(onTaskCreated).toHaveBeenCalledExactlyOnceWith(fakeTask);
        });
        it.each([
            { totalTokensIn: 0, scheduled: false },
            { totalTokensIn: 12, scheduled: true },
        ])("schedules a title only after real input usage ($totalTokensIn tokens in)", async ({ totalTokensIn, scheduled }) => {
            const schedule = vi.spyOn(provider["taskTitleService"], "schedule").mockImplementation(() => { });
            const fakeTask = makeTitleTask("title-usage");
            register(fakeTask);
            await fakeTask.emit(RooCodeEventName.TaskTokenUsageUpdated, "title-usage", { totalTokensIn }, {});
            if (scheduled) {
                expect(schedule).toHaveBeenCalledExactlyOnceWith("title-usage");
            }
            else {
                expect(schedule).not.toHaveBeenCalled();
            }
        });
        it.each([
            { abortReason: "user_cancelled", cancelled: true },
            { abortReason: "streaming_failed", cancelled: false },
            { abortReason: undefined, cancelled: false },
        ])("cancels the title request on abort only for a user cancel ($abortReason)", async ({ abortReason, cancelled }) => {
            const cancel = vi.spyOn(provider["taskTitleService"], "cancel");
            const forget = vi.spyOn(provider["taskTitleService"], "forget");
            const fakeTask = makeTitleTask("title-abort", abortReason);
            register(fakeTask);
            await fakeTask.emit(RooCodeEventName.TaskAborted);
            if (cancelled) {
                expect(cancel).toHaveBeenCalledExactlyOnceWith("title-abort", "user");
            }
            else {
                expect(cancel).not.toHaveBeenCalled();
            }
            expect(forget).not.toHaveBeenCalled();
        });
        it("forgets an unscheduled candidate when the task's listeners are removed", () => {
            const forget = vi.spyOn(provider["taskTitleService"], "forget");
            const task = register(makeTitleTask("title-evicted"));
            for (const cleanup of provider["taskEventListeners"].get(task) ?? [])
                cleanup();
            expect(forget).toHaveBeenCalledExactlyOnceWith("title-evicted");
            expect(provider["taskTitleService"]["candidates"].has("title-evicted")).toBe(false);
        });
        it.each([
            {
                name: "deleteTaskWithId",
                remove: () => provider.deleteTaskWithId("title-parent"),
                storeMethod: "deleteMany",
                cancelledIds: ["title-parent", "title-child"],
            },
            {
                name: "deleteTaskFromState",
                remove: () => provider.deleteTaskFromState("title-parent"),
                storeMethod: "delete",
                cancelledIds: ["title-parent"],
            },
        ])("cancels title requests as deleted before $name removes the history", async ({ remove, storeMethod, cancelledIds }) => {
            await provider.updateTaskHistory(createHistoryItem({ id: "title-parent", task: "Parent", childIds: ["title-child"] }), { broadcast: false });
            await provider.updateTaskHistory(createHistoryItem({ id: "title-child", task: "Child", parentTaskId: "title-parent" }), { broadcast: false });
            vi.spyOn(ShadowCheckpointService, "deleteTask").mockResolvedValue(undefined);
            const cancel = vi.spyOn(provider["taskTitleService"], "cancel");
            const removeHistory = vi.spyOn(provider.taskHistoryStore, storeMethod);
            await remove();
            expect(cancel.mock.calls).toEqual(cancelledIds.map((id) => [id, "deleted"]));
            expect(removeHistory).toHaveBeenCalledOnce();
            for (const order of cancel.mock.invocationCallOrder) {
                expect(order).toBeLessThan(removeHistory.mock.invocationCallOrder[0]);
            }
        });
    });
});
//# sourceMappingURL=ClineProvider.taskHistory.spec.js.map