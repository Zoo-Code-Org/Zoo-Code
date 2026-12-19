import { WebviewFocusTracker } from "../../webview/WebviewFocusTracker";
// cd src && npx vitest run core/task/__tests__/Task.persistence.spec.ts
import * as os from "os";
import * as path from "path";
import { DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS, RooCodeEventName, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { PendingActionSettlementError, Task } from "../Task";
import { parseMentions } from "../../mentions";
import { ClineProvider } from "../../webview/ClineProvider";
import { ContextProxy } from "../../config/ContextProxy";
import { providerIdentifiers } from "@roo-code/types/provider-identifiers";
import { attemptCompletionTool } from "../../tools/AttemptCompletionTool";
import { setAbortLatch } from "../../../test-utils/run-state";
import { ToolRouter } from "../../../services/tools/ToolRouter";
import { summarizeConversation } from "../../condense";
import { computeHistoryDelta, mergeHistoryDelta } from "../../task-persistence/taskStoreConcurrency";
const limits = (initialK) => ({ initialK, searchTurns: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS });
function getTaskPersistenceAccess(task) {
    return task;
}
function requireLastMetadata() {
    const call = mockTaskMetadata.mock.calls.at(-1);
    if (!call)
        throw new Error("Expected a saved history item");
    return call[0];
}
function createDeferred() {
    let resolve;
    const promise = new Promise((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}
// ─── Hoisted mocks ───────────────────────────────────────────────────────────
const { mockSaveApiMessages, mockSaveTaskMessages, mockReadApiMessages, mockReadTaskMessages, mockTaskMetadata, mockPWaitFor, } = vi.hoisted(() => ({
    mockSaveApiMessages: vi.fn().mockResolvedValue(undefined),
    mockSaveTaskMessages: vi.fn().mockResolvedValue(undefined),
    mockReadApiMessages: vi.fn().mockResolvedValue([]),
    mockReadTaskMessages: vi.fn().mockResolvedValue([]),
    mockTaskMetadata: vi.fn().mockResolvedValue({
        historyItem: { id: "test-id", ts: Date.now(), task: "test" },
        tokenUsage: {
            totalTokensIn: 0,
            totalTokensOut: 0,
            totalCacheWrites: 0,
            totalCacheReads: 0,
            totalCost: 0,
            contextTokens: 0,
        },
    }),
    mockPWaitFor: vi.fn().mockResolvedValue(undefined),
}));
// ─── Module mocks ────────────────────────────────────────────────────────────
vi.mock("delay", () => ({
    __esModule: true,
    default: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("execa", () => ({
    execa: vi.fn(),
}));
vi.mock("fs/promises", async (importOriginal) => {
    const actual = (await importOriginal());
    return {
        ...actual,
        mkdir: vi.fn().mockResolvedValue(undefined),
        writeFile: vi.fn().mockResolvedValue(undefined),
        readFile: vi.fn().mockResolvedValue("[]"),
        unlink: vi.fn().mockResolvedValue(undefined),
        rmdir: vi.fn().mockResolvedValue(undefined),
        default: {
            mkdir: vi.fn().mockResolvedValue(undefined),
            writeFile: vi.fn().mockResolvedValue(undefined),
            readFile: vi.fn().mockResolvedValue("[]"),
            unlink: vi.fn().mockResolvedValue(undefined),
            rmdir: vi.fn().mockResolvedValue(undefined),
        },
    };
});
vi.mock("p-wait-for", () => ({
    default: mockPWaitFor,
}));
vi.mock("../../task-persistence", async (importOriginal) => {
    const mod = await importOriginal();
    return {
        ...mod,
        saveApiMessages: mockSaveApiMessages,
        saveTaskMessages: mockSaveTaskMessages,
        readApiMessages: mockReadApiMessages,
        readTaskMessages: mockReadTaskMessages,
        taskMetadata: mockTaskMetadata,
        TaskHistoryStore: vi.fn().mockImplementation(function () {
            return {
                initialize: vi.fn().mockResolvedValue(undefined),
                dispose: vi.fn(),
                get: vi.fn(),
                getAll: vi.fn().mockReturnValue([]),
                upsert: vi.fn().mockResolvedValue([]),
                delete: vi.fn().mockResolvedValue(undefined),
                deleteMany: vi.fn().mockResolvedValue(undefined),
                reconcile: vi.fn().mockResolvedValue(undefined),
                initialized: Promise.resolve(),
            };
        }),
    };
});
vi.mock("vscode", () => {
    const mockDisposable = { dispose: vi.fn() };
    const mockEventEmitter = { event: vi.fn(), fire: vi.fn() };
    const mockTextDocument = { uri: { fsPath: "/mock/workspace/path/file.ts" } };
    const mockTextEditor = { document: mockTextDocument };
    const mockTab = { input: { uri: { fsPath: "/mock/workspace/path/file.ts" } } };
    const mockTabGroup = { tabs: [mockTab] };
    return {
        TabInputTextDiff: vi.fn(),
        CodeActionKind: {
            QuickFix: { value: "quickfix" },
            RefactorRewrite: { value: "refactor.rewrite" },
        },
        window: {
            createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
            visibleTextEditors: [mockTextEditor],
            tabGroups: {
                all: [mockTabGroup],
                close: vi.fn(),
                onDidChangeTabs: vi.fn(() => ({ dispose: vi.fn() })),
            },
            showErrorMessage: vi.fn(),
        },
        workspace: {
            workspaceFolders: [
                {
                    uri: { fsPath: "/mock/workspace/path" },
                    name: "mock-workspace",
                    index: 0,
                },
            ],
            createFileSystemWatcher: vi.fn(() => ({
                onDidCreate: vi.fn(() => mockDisposable),
                onDidDelete: vi.fn(() => mockDisposable),
                onDidChange: vi.fn(() => mockDisposable),
                dispose: vi.fn(),
            })),
            fs: {
                stat: vi.fn().mockResolvedValue({ type: 1 }),
            },
            onDidSaveTextDocument: vi.fn(() => mockDisposable),
            getConfiguration: vi.fn(() => ({ get: (_key, defaultValue) => defaultValue })),
        },
        env: {
            uriScheme: "vscode",
            language: "en",
        },
        EventEmitter: vi.fn().mockImplementation(function () {
            return mockEventEmitter;
        }),
        Disposable: {
            from: vi.fn(),
        },
        TabInputText: vi.fn(),
    };
});
vi.mock("../../mentions", () => ({
    parseMentions: vi.fn().mockImplementation((text) => {
        return Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] });
    }),
    openMention: vi.fn(),
    getLatestTerminalOutput: vi.fn(),
}));
vi.mock("../../../integrations/misc/extract-text", () => ({
    extractTextFromFile: vi.fn().mockResolvedValue("Mock file content"),
}));
vi.mock("../../environment/getEnvironmentDetails", () => ({
    getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}));
vi.mock("../../ignore/RooIgnoreController");
vi.mock("../../condense", async (importOriginal) => {
    const actual = (await importOriginal());
    return {
        ...actual,
        summarizeConversation: vi.fn().mockResolvedValue({
            messages: [{ role: "user", content: [{ type: "text", text: "continued" }], ts: Date.now() }],
            summary: "summary",
            cost: 0,
            newContextTokens: 1,
        }),
    };
});
vi.mock("../../../services/code-index/code-index-manager-registry", () => ({
    CodeIndexManagerRegistry: { getOrCreate: vi.fn().mockReturnValue(undefined) },
}));
vi.mock("../../../utils/storage", () => ({
    getTaskDirectoryPath: vi
        .fn()
        .mockImplementation((globalStoragePath, taskId) => Promise.resolve(`${globalStoragePath}/tasks/${taskId}`)),
    getSettingsDirectoryPath: vi
        .fn()
        .mockImplementation((globalStoragePath) => Promise.resolve(`${globalStoragePath}/settings`)),
}));
vi.mock("../../../utils/fs", () => ({
    fileExistsAtPath: vi.fn().mockReturnValue(false),
}));
// ─── Test suite ──────────────────────────────────────────────────────────────
describe("Task persistence", () => {
    let mockProvider;
    let mockApiConfig;
    let mockOutputChannel;
    let mockExtensionContext;
    beforeEach(() => {
        vi.clearAllMocks();
        if (!TelemetryService.hasInstance()) {
            TelemetryService.createInstance([]);
        }
        const storageUri = { fsPath: path.join(os.tmpdir(), "test-storage") };
        mockExtensionContext = {
            globalState: {
                get: vi.fn().mockImplementation((_key) => undefined),
                update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
                keys: vi.fn().mockReturnValue([]),
            },
            globalStorageUri: storageUri,
            workspaceState: {
                get: vi.fn().mockImplementation((_key) => undefined),
                update: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
                keys: vi.fn().mockReturnValue([]),
            },
            secrets: {
                get: vi.fn().mockImplementation((_key) => Promise.resolve(undefined)),
                store: vi.fn().mockImplementation((_key, _value) => Promise.resolve()),
                delete: vi.fn().mockImplementation((_key) => Promise.resolve()),
            },
            extensionUri: { fsPath: "/mock/extension/path" },
            extension: { packageJSON: { version: "1.0.0" } },
        };
        mockOutputChannel = {
            appendLine: vi.fn(),
            append: vi.fn(),
            clear: vi.fn(),
            show: vi.fn(),
            hide: vi.fn(),
            dispose: vi.fn(),
        };
        mockProvider = new ClineProvider(mockExtensionContext, mockOutputChannel, "sidebar", new ContextProxy(mockExtensionContext), new WebviewFocusTracker());
        mockApiConfig = {
            apiProvider: providerIdentifiers.anthropic,
            apiModelId: "claude-3-5-sonnet-20241022",
            apiKey: "test-api-key",
        };
        mockProvider.postMessageToWebview = vi.fn().mockResolvedValue(undefined);
        mockProvider.postStateToWebview = vi.fn().mockResolvedValue(undefined);
        mockProvider.postStateToWebviewWithoutTaskHistory = vi.fn().mockResolvedValue(undefined);
        mockProvider.updateTaskHistory = vi.fn().mockResolvedValue(undefined);
        mockProvider.log = vi.fn();
    });
    describe("MCP tool attachments", () => {
        const scope = [{ serverName: "github", toolName: "issues", description: "" }];
        afterEach(() => vi.restoreAllMocks());
        it.each([{ names: [] }, { names: ["mcp--github--issues"] }])("persists a single initial selection: $names", async ({ names }) => {
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(names);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "find tickets",
                startTask: false,
            });
            await Promise.all([
                task.initializeAttachedMcpTools(scope, limits(30)),
                task.initializeAttachedMcpTools(scope, limits(30)),
            ]);
            expect(rank).toHaveBeenCalledExactlyOnceWith("find tickets", scope, 30);
            expect([...task.attachedMcpToolNames]).toEqual(names);
            expect(mockTaskMetadata).toHaveBeenCalledWith(expect.objectContaining({ attachedMcpToolNames: names }));
            await task.initializeAttachedMcpTools(scope, limits(10));
            expect(rank).toHaveBeenCalledTimes(1);
            rank.mockRestore();
        });
        const resumeAnswers = [
            { answer: "new text", reply: { response: "messageResponse", text: "new topic" }, ranked: ["search"] },
            { answer: "no text", reply: { response: "yesButtonClicked" }, ranked: [] },
            {
                answer: "images only",
                reply: { response: "messageResponse", text: "", images: ["data:image/png;base64,AA=="] },
                ranked: [],
            },
        ];
        it.each([0, 2].flatMap((messageIndex) => resumeAnswers.map((answer) => ({ messageIndex, ...answer }))))("ranks resume input at saved index $messageIndex only for new text ($answer)", async ({ messageIndex, reply, ranked }) => {
            const rank = vi
                .spyOn(ToolRouter.getInstance(), "attachInitial")
                .mockResolvedValue(["mcp--github--search"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    ...legacyHistory(),
                    attachedMcpToolNames: ["mcp--github--issues"],
                    mcpToolSelectionMessageIndex: messageIndex,
                },
                startTask: false,
            });
            const message = { role: "user", content: "<user_message>old topic</user_message>" };
            const history = messageIndex === 0 ? [message] : [message, { role: "assistant", content: "reply" }, message];
            mockReadApiMessages.mockResolvedValue(history);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({ id: task.taskId, status: "interrupted" });
            vi.spyOn(task, "ask").mockResolvedValue(reply);
            const initiate = vi
                .spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop")
                .mockResolvedValue(undefined);
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            const content = await initiate.mock.calls[0][0];
            task.apiConversationHistory.push({ role: "user", content });
            expect(task.apiConversationHistory).toHaveLength(messageIndex + 1);
            const catalog = [...scope, { ...scope[0], toolName: "search" }];
            await task.initializeAttachedMcpTools(catalog, limits(1));
            await task.initializeAttachedMcpTools(catalog, limits(1));
            expect(rank).toHaveBeenCalledTimes(ranked.length);
            if (ranked.length > 0)
                expect(rank.mock.calls[0][0]).toContain("new topic");
            expect(task["mcpToolSelection"].lastRankedMessage).toBe(messageIndex);
            expect([...task.attachedMcpToolNames]).toEqual([
                "mcp--github--issues",
                ...ranked.map((name) => `mcp--github--${name}`),
            ]);
        });
        // Review PR 2323 discussion_r4779685219: an edit or a rewind reuses the ranked index.
        it.each([0, 2])("ranks an edited message that reuses ranked index %s", async (messageIndex) => {
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(["mcp--github--search"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    ...legacyHistory(),
                    attachedMcpToolNames: ["mcp--github--issues"],
                    mcpToolSelectionMessageIndex: messageIndex,
                },
                startTask: false,
            });
            const message = (text) => ({
                role: "user",
                content: `<user_message>${text}</user_message>`,
            });
            const history = messageIndex === 0
                ? [message("old topic")]
                : [message("start"), { role: "assistant", content: "reply" }, message("old topic")];
            await task.overwriteApiConversationHistory(history, false);
            await task.overwriteApiConversationHistory(history.slice(0, messageIndex), false);
            task.apiConversationHistory.push(message("new topic"));
            const catalog = [...scope, { ...scope[0], toolName: "search" }];
            await task.initializeAttachedMcpTools(catalog, limits(1));
            await task.initializeAttachedMcpTools(catalog, limits(1));
            expect(rank).toHaveBeenCalledTimes(1);
            expect(rank.mock.calls[0][0]).toContain("new topic");
            expect(task["mcpToolSelection"].lastRankedMessage).toBe(messageIndex);
        });
        // McpRankCursor SavedCursor and PeerKept (PR 2323 discussion_r4835325634).
        it.each([false, true])("saves the earlier cursor after a rewind (peer name: %s)", async (peer) => {
            vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(["mcp--github--search"]);
            const disk = {
                ...legacyHistory(),
                attachedMcpToolNames: ["mcp--github--issues"],
                mcpToolSelectionEpoch: 0,
                mcpToolSelectionMessageIndex: 2,
            };
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: disk,
                startTask: false,
            });
            const message = (text) => ({
                role: "user",
                content: `<user_message>${text}</user_message>`,
            });
            await task.overwriteApiConversationHistory([message("start"), { role: "assistant", content: "reply" }, message("old topic")], false);
            await task.overwriteApiConversationHistory([], false);
            task.apiConversationHistory.push(message("new topic"));
            await task.initializeAttachedMcpTools([...scope, { ...scope[0], toolName: "search" }], limits(1));
            const peerNames = peer ? ["mcp--slack--send"] : [];
            const current = { ...disk, attachedMcpToolNames: ["mcp--github--issues", ...peerNames] };
            const incoming = { ...disk, ...requireLastMetadata() };
            const saved = mergeHistoryDelta(current, incoming, computeHistoryDelta(disk, incoming));
            expect(saved.mcpToolSelectionMessageIndex).toBe(0);
            expect(saved.attachedMcpToolNames).toEqual(["mcp--github--issues", ...peerNames, "mcp--github--search"]);
        });
        // McpRankCursor ShrinkOnly (PR 2323 discussion_r4836128877): a load clears a stale cursor.
        it("saves the ranked cursor after a load past the stored cursor", async () => {
            vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(["mcp--github--search"]);
            const disk = {
                ...legacyHistory(),
                attachedMcpToolNames: ["mcp--github--issues"],
                mcpToolSelectionEpoch: 0,
                mcpToolSelectionMessageIndex: 4,
            };
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: disk,
                startTask: false,
            });
            await task.overwriteApiConversationHistory([
                { role: "user", content: "<user_message>start</user_message>" },
                { role: "assistant", content: "reply" },
                { role: "user", content: "<user_message>old topic</user_message>" },
                { role: "assistant", content: "reply" },
            ], false);
            await task.initializeAttachedMcpTools([...scope, { ...scope[0], toolName: "search" }], limits(1));
            const incoming = { ...disk, ...requireLastMetadata() };
            const saved = mergeHistoryDelta(disk, incoming, computeHistoryDelta(disk, incoming));
            expect(saved.mcpToolSelectionMessageIndex).toBe(2);
        });
        it("restores and saves the ranked message cursor", async () => {
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    ...legacyHistory(),
                    attachedMcpToolNames: ["mcp--github--issues"],
                    mcpToolSelectionMessageIndex: 0,
                },
                startTask: false,
            });
            const message = { role: "user", content: "<user_message>find tickets</user_message>" };
            task.apiConversationHistory = [message];
            await task.initializeAttachedMcpTools([...scope, { ...scope[0], toolName: "search" }], limits(1));
            expect(rank).not.toHaveBeenCalled();
            task.apiConversationHistory.push({ ...message });
            await task.initializeAttachedMcpTools([...scope, { ...scope[0], toolName: "search" }], limits(1));
            expect(rank).toHaveBeenCalledTimes(1);
            expect(requireLastMetadata().mcpToolSelectionMessageIndex).toBe(1);
        });
        it("checks a waiting caller's scope after an earlier selection completes", async () => {
            const gate = createDeferred();
            const rank = vi
                .spyOn(ToolRouter.getInstance(), "attachInitial")
                .mockReturnValueOnce(gate.promise)
                .mockResolvedValueOnce(["mcp--other--search"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "find tickets",
                startTask: false,
            });
            const first = task.initializeAttachedMcpTools(scope, limits(1));
            const second = task.initializeAttachedMcpTools([{ serverName: "other", toolName: "search", description: "tickets" }], limits(1));
            await vi.waitFor(() => expect(rank).toHaveBeenCalledTimes(1));
            expect(task.attachedMcpToolNames.size).toBe(0);
            expect(mockTaskMetadata).not.toHaveBeenCalled();
            gate.resolve(["mcp--github--issues"]);
            await Promise.all([first, second]);
            expect(rank).toHaveBeenCalledTimes(2);
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--github--issues", "mcp--other--search"]);
        });
        it("revalidates an active task when its entire selection leaves the live scope", async () => {
            vi.spyOn(ToolRouter.getInstance(), "attachInitial")
                .mockResolvedValueOnce(["mcp--github--issues"])
                .mockResolvedValueOnce(["mcp--other--search"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "find tickets",
                startTask: false,
            });
            await task.initializeAttachedMcpTools(scope, limits(1));
            await task.initializeAttachedMcpTools([{ serverName: "other", toolName: "search", description: "tickets" }], limits(1));
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--github--issues", "mcp--other--search"]);
            expect(mockTaskMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
                attachedMcpToolNames: ["mcp--github--issues", "mcp--other--search"],
            }));
        });
        it.each([
            { names: [], savedNames: [] },
            { names: ["mcp--github--issues"], savedNames: ["mcp--github--issues"] },
            {
                names: ["mcp--github--issues", "mcp--missing--tool"],
                savedNames: ["mcp--github--issues", "mcp--missing--tool"],
            },
        ])("restores initialized selections without reranking: $names", async ({ names, savedNames }) => {
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial");
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                startTask: false,
                historyItem: {
                    id: "restored",
                    number: 1,
                    ts: 1,
                    task: "find tickets",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    attachedMcpToolNames: savedNames,
                },
            });
            await task.initializeAttachedMcpTools([{ serverName: "github", toolName: "issues", description: "" }], limits(30));
            expect([...task.attachedMcpToolNames]).toEqual(names);
            expect(rank).not.toHaveBeenCalled();
            rank.mockRestore();
        });
        it("retains unavailable restored names while reranking and when their scope returns", async () => {
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(["mcp--github--issues"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                startTask: false,
                historyItem: { ...legacyHistory(), attachedMcpToolNames: ["mcp--catalog--returning"] },
            });
            await task.initializeAttachedMcpTools([{ serverName: "github", toolName: "issues", description: "" }], limits(30));
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--catalog--returning", "mcp--github--issues"]);
            await task.initializeAttachedMcpTools([{ serverName: "catalog", toolName: "returning", description: "" }], limits(30));
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--catalog--returning", "mcp--github--issues"]);
            expect(rank).toHaveBeenCalledTimes(1);
        });
        it.each(["history", "messages", "provider"])("keeps selection without retrying on a %s save failure", async (stage) => {
            const rank = vi
                .spyOn(ToolRouter.getInstance(), "attachInitial")
                .mockResolvedValue(["mcp--github--issues"]);
            const log = vi.spyOn(console, "error").mockImplementation(() => { });
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "find tickets",
                startTask: false,
            });
            await task["taskApiConfigReady"];
            const metadataResult = await mockTaskMetadata();
            mockTaskMetadata.mockImplementation(async (options) => ({
                ...metadataResult,
                historyItem: { ...metadataResult.historyItem, attachedMcpToolNames: options.attachedMcpToolNames },
            }));
            const lostProvider = stage === "provider" ? vi.spyOn(task["providerRef"], "deref").mockReturnValue(undefined) : undefined;
            if (stage === "history")
                vi.mocked(mockProvider.updateTaskHistory).mockRejectedValueOnce(new Error("disk full"));
            if (stage === "messages")
                mockSaveTaskMessages.mockRejectedValueOnce(new Error("disk full"));
            await expect(task.initializeAttachedMcpTools(scope, limits(30))).resolves.toBeUndefined();
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--github--issues"]);
            expect(log).toHaveBeenCalledWith(expect.stringContaining("keeping in-memory selection"), expect.any(Error));
            const persistenceFailures = () => log.mock.calls.filter(([message]) => typeof message === "string" &&
                message.startsWith("[Task] Failed to persist MCP tool selection")).length;
            expect(persistenceFailures()).toBe(1);
            await task.initializeAttachedMcpTools(scope, limits(30));
            expect(rank).toHaveBeenCalledTimes(1);
            expect(persistenceFailures()).toBe(1);
            lostProvider?.mockRestore();
            await task["saveClineMessages"]();
            expect(mockTaskMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ attachedMcpToolNames: ["mcp--github--issues"] }));
            expect(mockProvider.updateTaskHistory).toHaveBeenLastCalledWith(expect.objectContaining({ attachedMcpToolNames: ["mcp--github--issues"] }));
            mockTaskMetadata.mockResolvedValue(metadataResult);
            log.mockRestore();
            rank.mockRestore();
        });
        function legacyHistory() {
            return {
                id: "legacy-task",
                number: 1,
                ts: 1,
                task: "find tickets",
                tokensIn: 0,
                tokensOut: 0,
                totalCost: 0,
            };
        }
        it.each([undefined, null, "abc", 12, {}, [12], ["invalid"], ["mcp__github__issues"]])("treats invalid or absent persisted selection %j as uninitialized", async (value) => {
            const historyItem = legacyHistory();
            // Model unvalidated external history without weakening the production types.
            Reflect.set(historyItem, "attachedMcpToolNames", value);
            const rank = vi
                .spyOn(ToolRouter.getInstance(), "attachInitial")
                .mockResolvedValue(["mcp--github--issues"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem,
                startTask: false,
            });
            await task.initializeAttachedMcpTools(scope, limits(30));
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--github--issues"]);
            expect(rank).toHaveBeenCalledExactlyOnceWith("find tickets", scope, 30);
            rank.mockRestore();
        });
        it("does not persist an empty selection before initialization", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: legacyHistory(),
                startTask: false,
            });
            await task["saveClineMessages"]();
            expect(mockTaskMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ attachedMcpToolNames: undefined }));
        });
        it.each([undefined, "", "   "])("attaches bounded tools for images-only or blank tasks (%j)", async (taskText) => {
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial");
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: taskText,
                images: ["image-data"],
                startTask: false,
            });
            await task.initializeAttachedMcpTools([], limits(2));
            expect(mockTaskMetadata).not.toHaveBeenCalled();
            await task.initializeAttachedMcpTools([
                { serverName: "a b", toolName: "t", description: "" },
                { serverName: "a_b", toolName: "t", description: "" },
                { serverName: "other", toolName: "u", description: "" },
                { serverName: "extra", toolName: "v", description: "" },
            ], limits(2));
            expect([...task.attachedMcpToolNames]).toEqual(["mcp--a_b--t", "mcp--other--u"]);
            expect(mockTaskMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ attachedMcpToolNames: ["mcp--a_b--t", "mcp--other--u"] }));
            expect(rank).not.toHaveBeenCalled();
            rank.mockRestore();
        });
        it.each([false, true])("preserves historical MCP names (previously initialized: %s)", async (initialized) => {
            const historyItem = {
                ...legacyHistory(),
                ...(initialized ? { attachedMcpToolNames: ["mcp--catalog--top"] } : {}),
            };
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(["mcp--catalog--top"]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem,
                startTask: false,
            });
            task.apiConversationHistory = [
                {
                    role: "assistant",
                    content: [
                        { type: "tool_use", id: "old", name: "mcp--catalog--previous", input: {} },
                        { type: "tool_use", id: "native", name: "read_file", input: {} },
                    ],
                },
            ];
            await task.initializeAttachedMcpTools([{ serverName: "catalog", toolName: "top", description: "" }], limits(1));
            expect(task.attachedMcpToolNames).toEqual(new Set(["mcp--catalog--previous", "mcp--catalog--top"]));
            expect(rank).toHaveBeenCalledTimes(initialized ? 0 : 1);
            expect(mockTaskMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
                attachedMcpToolNames: expect.arrayContaining(["mcp--catalog--previous", "mcp--catalog--top"]),
            }));
            rank.mockRestore();
        });
        it.each([
            { outcome: "summary", condensed: { summary: "summary" }, fullRank: true },
            { outcome: "error", condensed: { summary: "", error: "Condensing failed" }, fullRank: false },
        ])("rehydrates the selection saved by a manual condense ($outcome)", async ({ condensed, fullRank }) => {
            const scope = ["jira", "slack"].map((toolName) => ({ serverName: "catalog", toolName, description: "" }));
            const savedNames = ["mcp--catalog--jira"];
            const userTurn = {
                role: "user",
                content: [{ type: "text", text: "<user_message>\nsend a slack dm\n</user_message>" }],
            };
            const summary = { role: "user", content: [{ type: "text", text: "summary" }], isSummary: true };
            const condensing = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: { ...legacyHistory(), attachedMcpToolNames: savedNames },
                startTask: false,
            });
            condensing.apiConversationHistory = [
                userTurn,
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
            ];
            vi.spyOn(getTaskPersistenceAccess(condensing), "getSystemPrompt").mockResolvedValue("system prompt");
            vi.mocked(summarizeConversation).mockResolvedValueOnce({
                messages: [...condensing.apiConversationHistory, ...(fullRank ? [summary] : [])],
                cost: 0,
                ...condensed,
            });
            await condensing.condenseContext();
            const savedItem = requireLastMetadata();
            expect(savedItem.attachedMcpToolNames).toEqual(fullRank ? undefined : savedNames);
            expect(savedItem.mcpToolSelectionEpoch ?? 0).toBe(fullRank ? 1 : 0);
            const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockResolvedValue(["mcp--catalog--slack"]);
            const restarted = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    ...legacyHistory(),
                    attachedMcpToolNames: savedItem.attachedMcpToolNames,
                    mcpToolSelectionEpoch: savedItem.mcpToolSelectionEpoch,
                    mcpToolSelectionMessageIndex: savedItem.mcpToolSelectionMessageIndex,
                    mcpToolSelectionCursorEpoch: savedItem.mcpToolSelectionCursorEpoch,
                },
                startTask: false,
            });
            restarted.apiConversationHistory = condensing.apiConversationHistory;
            await restarted.initializeAttachedMcpTools(scope, limits(1));
            expect(rank).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("send a slack dm"), fullRank ? scope : [scope[1]], fullRank ? 1 : 7);
            expect([...restarted.attachedMcpToolNames]).toEqual(fullRank ? ["mcp--catalog--slack"] : [...savedNames, "mcp--catalog--slack"]);
            expect(requireLastMetadata().mcpToolSelectionEpoch ?? 0).toBe(fullRank ? 1 : 0);
            rank.mockRestore();
        });
    });
    // ── saveApiConversationHistory (via retrySaveApiConversationHistory) ──
    describe.each(["UI", "API"])("%s history snapshot isolation", (kind) => {
        function fixture() {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "snapshot isolation",
                startTask: false,
            });
            const legacy = { nested: { chunks: ["initial"] } };
            const message = kind === "UI"
                ? { type: "say", say: "reasoning", ts: 1, text: "thinking", legacy }
                : { role: "assistant", content: [{ type: "text", text: "response" }], legacy };
            if (message.role === "assistant")
                task.apiConversationHistory.push(message);
            else
                task.clineMessages.push(message);
            return {
                task,
                legacy,
                mock: kind === "UI" ? mockSaveTaskMessages : mockSaveApiMessages,
                save: () => (kind === "UI" ? task["saveClineMessages"]() : task["saveApiConversationHistory"]()),
            };
        }
        it("takes isolated, ordered nested snapshots even while another save is pending", async () => {
            const { legacy, mock, save } = fixture();
            const gate = createDeferred();
            const snapshots = [];
            mock.mockImplementation(async ({ messages }) => {
                snapshots.push(messages);
                await gate.promise;
                return messages;
            });
            try {
                const first = save();
                legacy.nested.chunks.push("second");
                const second = save();
                legacy.nested.chunks.push("after both calls");
                expect(snapshots).toHaveLength(2);
                expect(snapshots[0]).toEqual([expect.objectContaining({ legacy: { nested: { chunks: ["initial"] } } })]);
                expect(snapshots[1]).toEqual([
                    expect.objectContaining({ legacy: { nested: { chunks: ["initial", "second"] } } }),
                ]);
                expect(snapshots[0]).not.toBe(snapshots[1]);
                gate.resolve();
                expect(await Promise.all([first, second])).toEqual([true, true]);
                expect(mock).toHaveBeenNthCalledWith(1, expect.objectContaining({ merge: true }));
                expect(mock).toHaveBeenNthCalledWith(2, expect.objectContaining({ merge: true }));
            }
            finally {
                gate.resolve();
                mock.mockReset().mockResolvedValue([]);
            }
        });
        it("retries a failed save with a fresh snapshot without changing the failed snapshot", async () => {
            const { legacy, mock, save } = fixture();
            const snapshots = [];
            mock.mockImplementationOnce(async ({ messages }) => {
                snapshots.push(messages);
                throw new Error("disk unavailable");
            });
            mock.mockImplementationOnce(async ({ messages }) => {
                snapshots.push(messages);
                return messages;
            });
            expect(await save()).toBe(false);
            legacy.nested.chunks.push("retry");
            expect(await save()).toBe(true);
            expect(snapshots[0]).toEqual([expect.objectContaining({ legacy: { nested: { chunks: ["initial"] } } })]);
            expect(snapshots[1]).toEqual([
                expect.objectContaining({ legacy: { nested: { chunks: ["initial", "retry"] } } }),
            ]);
        });
        it("preserves references crossing special legacy objects through the actual save", async () => {
            const { legacy, mock, save } = fixture();
            const extended = Object.assign(legacy, { special: new Map() });
            extended.special.set("parent", extended);
            mock.mockImplementationOnce(async ({ messages }) => {
                const saved = messages[0].legacy;
                expect(saved).not.toBe(extended);
                expect(saved.special.get("parent")).toBe(saved);
                extended.nested.chunks.push("changed while saving");
                expect(saved.nested.chunks).toEqual(["initial"]);
                return messages;
            });
            expect(await save()).toBe(true);
        });
    });
    it("API backoff retries snapshot nested history again after a failed attempt", async () => {
        vi.useFakeTimers();
        try {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "retry",
                startTask: false,
            });
            const toolInput = { chunks: ["initial"] };
            task.apiConversationHistory.push({
                role: "assistant",
                content: [{ type: "tool_use", id: "call", name: "write_to_file", input: toolInput }],
            });
            const snapshots = [];
            mockSaveApiMessages.mockImplementationOnce(async ({ messages }) => {
                snapshots.push(messages);
                toolInput.chunks.push("retry");
                throw new Error("temporary write failure");
            });
            mockSaveApiMessages.mockImplementationOnce(async ({ messages }) => {
                snapshots.push(messages);
                return messages;
            });
            const saved = task.retrySaveApiConversationHistory();
            await vi.runAllTimersAsync();
            expect(await saved).toBe(true);
            expect(snapshots[0]).toEqual([
                expect.objectContaining({ content: [expect.objectContaining({ input: { chunks: ["initial"] } })] }),
            ]);
            expect(snapshots[1]).toEqual([
                expect.objectContaining({
                    content: [expect.objectContaining({ input: { chunks: ["initial", "retry"] } })],
                }),
            ]);
        }
        finally {
            vi.useRealTimers();
        }
    });
    describe("saveApiConversationHistory", () => {
        it("returns true on success", async () => {
            mockSaveApiMessages.mockResolvedValueOnce([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            task.apiConversationHistory.push({
                role: "user",
                content: [{ type: "text", text: "hello" }],
            });
            const result = await task.retrySaveApiConversationHistory();
            expect(result).toBe(true);
            expect(mockSaveApiMessages).toHaveBeenCalledWith(expect.objectContaining({ merge: true }));
        });
        it("uses authoritative replacement for explicit API history overwrites", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            await task.overwriteApiConversationHistory([{ role: "user", content: "replacement" }]);
            expect(mockSaveApiMessages).toHaveBeenCalledWith(expect.objectContaining({ merge: false }));
        });
        it("can hydrate API history without persisting it", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            await task.overwriteApiConversationHistory([{ role: "user", content: "merged" }], false);
            expect(task.apiConversationHistory).toEqual([
                expect.objectContaining({ role: "user", content: "merged", messageId: expect.any(String) }),
            ]);
            expect(mockSaveApiMessages).not.toHaveBeenCalled();
        });
        it("returns false on failure", async () => {
            vi.useFakeTimers();
            // All 3 retry attempts must fail for retrySaveApiConversationHistory to return false
            mockSaveApiMessages
                .mockRejectedValueOnce(new Error("fail 1"))
                .mockRejectedValueOnce(new Error("fail 2"))
                .mockRejectedValueOnce(new Error("fail 3"));
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const promise = task.retrySaveApiConversationHistory();
            await vi.runAllTimersAsync();
            const result = await promise;
            expect(result).toBe(false);
            expect(mockSaveApiMessages).toHaveBeenCalledTimes(3);
            vi.useRealTimers();
        });
        it("succeeds on 2nd retry attempt", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages.mockRejectedValueOnce(new Error("fail 1")).mockResolvedValueOnce(undefined); // succeeds on 2nd try
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const promise = task.retrySaveApiConversationHistory();
            await vi.runAllTimersAsync();
            const result = await promise;
            expect(result).toBe(true);
            expect(mockSaveApiMessages).toHaveBeenCalledTimes(2);
            vi.useRealTimers();
        });
        it("snapshots the array before passing to saveApiMessages", async () => {
            mockSaveApiMessages.mockResolvedValueOnce([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const originalMsg = {
                role: "user",
                content: [{ type: "text", text: "snapshot test" }],
            };
            task.apiConversationHistory.push(originalMsg);
            await task.retrySaveApiConversationHistory();
            expect(mockSaveApiMessages).toHaveBeenCalledTimes(1);
            const callArgs = mockSaveApiMessages.mock.calls[0][0];
            // The messages passed should be a COPY, not the live reference
            expect(callArgs.messages).not.toBe(task.apiConversationHistory);
            // But the content should be the same
            expect(callArgs.messages).toEqual(task.apiConversationHistory);
        });
        it("settles the current assistant persistence boundary only for assistant messages", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const privateTask = getTaskPersistenceAccess(task);
            const waiting = task.waitForCurrentAssistantMessagePersistence();
            let settled = false;
            void waiting.then(() => {
                settled = true;
            });
            await privateTask.addToApiConversationHistory({ role: "user", content: "hello" });
            await new Promise((resolve) => setImmediate(resolve));
            expect(settled).toBe(false);
            await privateTask.addToApiConversationHistory({ role: "assistant", content: "done" });
            await expect(waiting).resolves.toBe(true);
            expect(task.assistantMessageSavedToHistory).toBe(true);
            expect(mockSaveApiMessages).toHaveBeenCalledTimes(2);
        });
        it("invalidates a cached successful persistence result when the generation is disposed", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            await getTaskPersistenceAccess(task).addToApiConversationHistory({ role: "assistant", content: "done" });
            await expect(task.waitForCurrentAssistantMessagePersistence()).resolves.toBe(true);
            void task.dispose();
            await expect(task.waitForCurrentAssistantMessagePersistence()).resolves.toBe(false);
        });
        it("shares one retry operation across concurrent persistence waiters", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages
                .mockRejectedValueOnce(new Error("initial write failed"))
                .mockResolvedValueOnce(undefined);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({ role: "assistant", content: "done" });
                const first = task.waitForCurrentAssistantMessagePersistence();
                const second = task.waitForCurrentAssistantMessagePersistence();
                await vi.runAllTimersAsync();
                await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(2);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("lets same-turn cancellation win over a successful persistence result", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const privateTask = getTaskPersistenceAccess(task);
            const waiting = task.waitForCurrentAssistantMessagePersistence();
            privateTask.resolveAssistantMessagePersistence(true);
            privateTask.assistantMessagePersistenceCancellation?.resolve();
            await expect(waiting).resolves.toBe(false);
        });
        it("emits TaskCompleted only after API history persistence succeeds", async () => {
            const saveDeferred = createDeferred();
            mockSaveApiMessages.mockReturnValueOnce(saveDeferred.promise);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const privateTask = getTaskPersistenceAccess(task);
            const completionCallId = "completion-call";
            let saveSettled = false;
            let completionEmitted = false;
            let saving;
            try {
                vi.spyOn(task, "say").mockResolvedValue(undefined);
                vi.spyOn(task, "ask").mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
                vi.spyOn(task, "emitFinalTokenUsageUpdate").mockImplementation(() => undefined);
                vi.spyOn(task, "flushTelemetryInstallment").mockImplementation(() => undefined);
                task.on(RooCodeEventName.TaskCompleted, () => {
                    completionEmitted = true;
                });
                const block = {
                    type: "tool_use",
                    id: completionCallId,
                    name: "attempt_completion",
                    params: { result: "done" },
                    nativeArgs: { result: "done" },
                    partial: false,
                };
                const callbacks = {
                    askApproval: vi.fn(),
                    handleError: vi.fn(),
                    pushToolResult: vi.fn(),
                    askFinishSubTaskApproval: vi.fn(),
                    toolDescription: vi.fn(),
                    toolCallId: completionCallId,
                };
                const handlingCompletion = attemptCompletionTool.handle(task, block, callbacks);
                await vi.waitFor(() => expect(task.ask).toHaveBeenCalled());
                expect(callbacks.handleError).not.toHaveBeenCalled();
                expect(completionEmitted).toBe(false);
                expect(mockSaveApiMessages).not.toHaveBeenCalled();
                saving = privateTask.addToApiConversationHistory({
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: completionCallId,
                            name: "attempt_completion",
                            input: { result: "done" },
                        },
                    ],
                });
                void saving.finally(() => {
                    saveSettled = true;
                });
                await vi.waitFor(() => expect(mockSaveApiMessages).toHaveBeenCalledTimes(1));
                const saveRequest = mockSaveApiMessages.mock.calls[0][0];
                expect(saveRequest.taskId).toBe(task.taskId);
                expect(saveRequest.messages).toEqual([
                    expect.objectContaining({
                        role: "assistant",
                        content: expect.arrayContaining([
                            expect.objectContaining({
                                type: "tool_use",
                                id: completionCallId,
                                name: "attempt_completion",
                            }),
                        ]),
                    }),
                ]);
                expect(saveSettled).toBe(false);
                expect(completionEmitted).toBe(false);
                saveDeferred.resolve(undefined);
                await Promise.all([saving, handlingCompletion]);
                expect(callbacks.handleError).not.toHaveBeenCalled();
                expect(completionEmitted).toBe(true);
            }
            finally {
                saveDeferred.resolve(undefined);
                await saving;
            }
        });
        it("does not emit TaskCompleted when API history persistence exhausts its retries", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages.mockRejectedValue(new Error("write failed"));
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const completionCallId = "failed-completion-call";
            const privateTask = getTaskPersistenceAccess(task);
            const callbacks = {
                askApproval: vi.fn(),
                handleError: vi.fn(),
                pushToolResult: vi.fn(),
                askFinishSubTaskApproval: vi.fn(),
                toolDescription: vi.fn(),
                toolCallId: completionCallId,
            };
            vi.spyOn(task, "say").mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
            vi.spyOn(task, "emitFinalTokenUsageUpdate").mockImplementation(() => undefined);
            vi.spyOn(task, "flushTelemetryInstallment").mockImplementation(() => undefined);
            const completionListener = vi.fn();
            task.on(RooCodeEventName.TaskCompleted, completionListener);
            try {
                await privateTask.addToApiConversationHistory({
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: completionCallId,
                            name: "attempt_completion",
                            input: { result: "done" },
                        },
                    ],
                });
                const handlingCompletion = attemptCompletionTool.handle(task, {
                    type: "tool_use",
                    id: completionCallId,
                    name: "attempt_completion",
                    params: { result: "done" },
                    nativeArgs: { result: "done" },
                    partial: false,
                }, callbacks);
                await vi.runAllTimersAsync();
                await handlingCompletion;
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(4);
                expect(completionListener).not.toHaveBeenCalled();
                expect(callbacks.handleError).toHaveBeenCalledWith("persisting task completion", expect.objectContaining({
                    message: "Failed to persist API conversation history before task completion",
                }));
            }
            finally {
                mockSaveApiMessages.mockResolvedValue(undefined);
                vi.useRealTimers();
            }
        });
        it("emits TaskCompleted after a failed assistant save succeeds on retry", async () => {
            vi.useFakeTimers();
            const retryDeferred = createDeferred();
            mockSaveApiMessages
                .mockRejectedValueOnce(new Error("initial write failed"))
                .mockReturnValueOnce(retryDeferred.promise);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const completionCallId = "retried-completion-call";
            const callbacks = {
                askApproval: vi.fn(),
                handleError: vi.fn(),
                pushToolResult: vi.fn(),
                askFinishSubTaskApproval: vi.fn(),
                toolDescription: vi.fn(),
                toolCallId: completionCallId,
            };
            vi.spyOn(task, "say").mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({ response: "yesButtonClicked", text: "", images: [] });
            vi.spyOn(task, "emitFinalTokenUsageUpdate").mockImplementation(() => undefined);
            vi.spyOn(task, "flushTelemetryInstallment").mockImplementation(() => undefined);
            const completionListener = vi.fn();
            task.on(RooCodeEventName.TaskCompleted, completionListener);
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: completionCallId,
                            name: "attempt_completion",
                            input: { result: "done" },
                        },
                    ],
                });
                const handlingCompletion = attemptCompletionTool.handle(task, {
                    type: "tool_use",
                    id: completionCallId,
                    name: "attempt_completion",
                    params: { result: "done" },
                    nativeArgs: { result: "done" },
                    partial: false,
                }, callbacks);
                expect(completionListener).not.toHaveBeenCalled();
                // Advance past the 100 ms retry delay so the retry save starts.
                await vi.advanceTimersByTimeAsync(150);
                await vi.waitFor(() => expect(mockSaveApiMessages).toHaveBeenCalledTimes(2));
                // Completion must not fire while the retry save is still in-flight.
                expect(completionListener).not.toHaveBeenCalled();
                // Settle the retry save; completion should follow.
                retryDeferred.resolve(undefined);
                await handlingCompletion;
                expect(callbacks.handleError).not.toHaveBeenCalled();
                expect(completionListener).toHaveBeenCalledTimes(1);
                expect(task.assistantMessageSavedToHistory).toBe(true);
                expect(vi.mocked(mockSaveApiMessages).mock.invocationCallOrder[1]).toBeLessThan(vi.mocked(completionListener).mock.invocationCallOrder[0]);
            }
            finally {
                retryDeferred.resolve(undefined);
                vi.useRealTimers();
            }
        });
        it("settles a pending assistant persistence wait when the task is disposed", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const waiting = task.waitForCurrentAssistantMessagePersistence();
            void task.dispose();
            await expect(waiting).resolves.toBe(false);
        });
        it("cancels a persistence wait while failed history is awaiting retry", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages.mockRejectedValueOnce(new Error("write failed"));
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "assistant",
                    content: [{ type: "text", text: "completion" }],
                });
                const waiting = task.waitForCurrentAssistantMessagePersistence();
                await vi.advanceTimersByTimeAsync(50);
                void task.dispose();
                await expect(waiting).resolves.toBe(false);
                await Promise.resolve();
                expect(vi.getTimerCount()).toBe(0);
                await vi.runAllTimersAsync();
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(1);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("settles the previous persistence generation when a new request resets the barrier", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const waiting = task.waitForCurrentAssistantMessagePersistence();
            getTaskPersistenceAccess(task).resetAssistantMessagePersistence();
            await expect(waiting).resolves.toBe(false);
            void task.dispose();
        });
        it("does not retry when cancelled after the delay resolves but before persistence starts", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages.mockRejectedValueOnce(new Error("initial write failed")).mockResolvedValue(undefined);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "assistant",
                    content: [{ type: "text", text: "message" }],
                });
                const waiting = task.waitForCurrentAssistantMessagePersistence();
                // Resolve the delay without flushing its promise continuation, then cancel at the save boundary.
                await Promise.resolve();
                vi.advanceTimersByTime(100);
                void task.dispose();
                await expect(waiting).resolves.toBe(false);
                expect(task.assistantMessageSavedToHistory).toBe(false);
                await vi.runAllTimersAsync();
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(1);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("does not mark persistence ready when cancelled during a retry write", async () => {
            vi.useFakeTimers();
            const retrySave = createDeferred();
            mockSaveApiMessages
                .mockRejectedValueOnce(new Error("initial write failed"))
                .mockReturnValueOnce(retrySave.promise);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "assistant",
                    content: [{ type: "text", text: "message" }],
                });
                const waiting = task.waitForCurrentAssistantMessagePersistence();
                await vi.advanceTimersByTimeAsync(100);
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(2);
                void task.dispose();
                retrySave.resolve(undefined);
                await expect(waiting).resolves.toBe(false);
                expect(task.assistantMessageSavedToHistory).toBe(false);
            }
            finally {
                retrySave.resolve(undefined);
                vi.useRealTimers();
            }
        });
        it("retries failed assistant persistence before flushing dependent tool results", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages
                .mockRejectedValueOnce(new Error("initial assistant write failed"))
                .mockResolvedValue(undefined);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "assistant",
                    content: [{ type: "tool_use", id: "tool-1", name: "read_file", input: {} }],
                });
                task.userMessageContent = [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }];
                const flushing = task.flushPendingToolResultsToHistory();
                await vi.runAllTimersAsync();
                await expect(flushing).resolves.toBe(true);
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(3);
                expect(task.assistantMessageSavedToHistory).toBe(true);
                expect(task.userMessageContent).toEqual([]);
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("does not wait or flush dependent tool results after abort", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            setAbortLatch(task, true);
            task.userMessageContent = [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }];
            const waitForPersistence = vi.spyOn(task, "waitForCurrentAssistantMessagePersistence");
            await expect(task.flushPendingToolResultsToHistory()).resolves.toBe(false);
            expect(waitForPersistence).not.toHaveBeenCalled();
            expect(mockSaveApiMessages).not.toHaveBeenCalled();
        });
        it("does not flush dependent tool results when the persistence barrier is cancelled", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            task.userMessageContent = [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }];
            vi.spyOn(task, "waitForCurrentAssistantMessagePersistence").mockResolvedValue(false);
            await expect(task.flushPendingToolResultsToHistory()).resolves.toBe(false);
            expect(mockSaveApiMessages).not.toHaveBeenCalled();
        });
        it("does not flush dependent tool results when assistant persistence retries are exhausted", async () => {
            vi.useFakeTimers();
            mockSaveApiMessages.mockRejectedValue(new Error("assistant write failed"));
            const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            try {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "assistant",
                    content: [{ type: "tool_use", id: "tool-1", name: "read_file", input: {} }],
                });
                task.userMessageContent = [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }];
                const flushing = task.flushPendingToolResultsToHistory();
                await vi.runAllTimersAsync();
                await expect(flushing).resolves.toBe(false);
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(4);
                expect(task.assistantMessageSavedToHistory).toBe(false);
                expect(task.userMessageContent).toHaveLength(1);
                expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining("failed to persist assistant message"), expect.any(Error));
            }
            finally {
                consoleWarn.mockRestore();
                mockSaveApiMessages.mockResolvedValue(undefined);
                vi.useRealTimers();
            }
        });
    });
    // ── saveClineMessages ────────────────────────────────────────────────
    describe("saveClineMessages", () => {
        it("returns true on success", async () => {
            mockSaveTaskMessages.mockResolvedValueOnce([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const result = await task.saveClineMessages();
            expect(result).toBe(true);
            expect(mockSaveTaskMessages).toHaveBeenCalledWith(expect.objectContaining({ merge: true }));
        });
        it("uses authoritative replacement for explicit UI history overwrites", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            await task.overwriteClineMessages([{ ts: 1, type: "say", say: "text", text: "replacement" }]);
            expect(mockSaveTaskMessages).toHaveBeenCalledWith(expect.objectContaining({ merge: false }));
        });
        it("can hydrate UI history without persisting it", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            await task.overwriteClineMessages([{ ts: 1, type: "say", say: "text", text: "merged" }], false);
            expect(task.clineMessages).toEqual([
                expect.objectContaining({ ts: 1, text: "merged", messageId: expect.any(String) }),
            ]);
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
        });
        it("returns false on failure", async () => {
            mockSaveTaskMessages.mockRejectedValueOnce(new Error("write error"));
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            const result = await task.saveClineMessages();
            expect(result).toBe(false);
        });
        it("snapshots the array before passing to saveTaskMessages", async () => {
            mockSaveTaskMessages.mockResolvedValueOnce([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            task.clineMessages.push({
                type: "say",
                say: "text",
                text: "snapshot test",
                ts: Date.now(),
            });
            await task.saveClineMessages();
            expect(mockSaveTaskMessages).toHaveBeenCalledTimes(1);
            const callArgs = mockSaveTaskMessages.mock.calls[0][0];
            // The messages passed should be a COPY, not the live reference
            expect(callArgs.messages).not.toBe(task.clineMessages);
            // But the content should be the same
            expect(callArgs.messages).toEqual(task.clineMessages);
        });
        it("preserves an existing lifecycle status during metadata saves", async () => {
            mockSaveTaskMessages.mockResolvedValueOnce([]);
            mockTaskMetadata.mockResolvedValueOnce({
                historyItem: {
                    id: "task-with-advanced-status",
                    ts: Date.now(),
                    task: "test",
                    status: "interrupted",
                    tokensIn: 10,
                },
                tokenUsage: {
                    totalTokensIn: 10,
                    totalTokensOut: 0,
                    totalCacheWrites: 0,
                    totalCacheReads: 0,
                    totalCost: 0,
                    contextTokens: 0,
                },
            });
            const updateTaskHistory = vi.fn().mockResolvedValue([]);
            const taskHistoryStore = {
                get: vi.fn().mockReturnValue({ id: "task-with-advanced-status", status: "completed" }),
            };
            const provider = { ...mockProvider, updateTaskHistory, taskHistoryStore };
            const task = new Task({
                provider: provider,
                apiConfiguration: mockApiConfig,
                taskId: "task-with-advanced-status",
                task: "test task",
                startTask: false,
                initialStatus: "interrupted",
            });
            await task.saveClineMessages();
            expect(updateTaskHistory).toHaveBeenCalledWith(expect.objectContaining({
                id: "task-with-advanced-status",
                status: "completed",
                tokensIn: 10,
            }));
        });
    });
    // ── abortTask history hydration guard ─────────────────────────────────
    describe("abortTask", () => {
        it("skips persistence when a history task aborts before messages load", async () => {
            const messagesDeferred = createDeferred();
            mockReadTaskMessages.mockReturnValueOnce(messagesDeferred.promise);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "history-task",
                    number: 1,
                    ts: Date.now(),
                    task: "Original task title",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
            });
            const resumePromise = task.run().catch(() => { });
            await task.abortTask();
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
            expect(mockProvider.updateTaskHistory).not.toHaveBeenCalled();
            messagesDeferred.resolve([]);
            await resumePromise;
        });
        it("persists a history task when messages load before abort", async () => {
            const messages = [
                {
                    ts: Date.now(),
                    type: "say",
                    say: "text",
                    text: "Loaded task message",
                },
            ];
            const messagesDeferred = createDeferred();
            mockReadTaskMessages.mockReturnValueOnce(messagesDeferred.promise).mockResolvedValue(messages);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "history-task",
                    number: 1,
                    ts: Date.now(),
                    task: "Original task title",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
            });
            vi.spyOn(task, "ask").mockResolvedValue({ response: "noButtonClicked" });
            mockReadApiMessages.mockResolvedValue([
                {
                    role: "user",
                    content: [{ type: "text", text: "Original task" }],
                },
            ]);
            const resumePromise = getTaskPersistenceAccess(task).resumeTaskFromHistory();
            messagesDeferred.resolve(messages);
            await resumePromise;
            const saveCallsBeforeAbort = mockSaveTaskMessages.mock.calls.length;
            expect(saveCallsBeforeAbort).toBeGreaterThan(0);
            expect(mockProvider.updateTaskHistory).toHaveBeenCalled();
            await task.abortTask();
            expect(mockSaveTaskMessages.mock.calls.length).toBeGreaterThan(saveCallsBeforeAbort);
        });
        it("persists an empty non-history task when aborted", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "New task",
                startTask: false,
            });
            const saveClineMessagesSpy = vi.spyOn(getTaskPersistenceAccess(task), "saveClineMessages");
            await task.abortTask();
            expect(saveClineMessagesSpy).toHaveBeenCalledTimes(1);
            expect(mockSaveTaskMessages).toHaveBeenCalledTimes(1);
        });
    });
    // ── resumeTaskFromHistory — interrupted tool calls must be recorded as errors ──
    describe("resumeTaskFromHistory interrupted tool calls", () => {
        const interruptedToolResultContent = "Task was interrupted before this tool call could be completed.";
        it("marks synthetic tool_results from an interrupted assistant turn as errors", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "interrupted-subtask",
                    number: 1,
                    ts: Date.now(),
                    task: "Interrupted subtask",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
                initialStatus: "interrupted",
            });
            // Stop the resume flow right before the agentic loop so the test only
            // exercises history reconstruction; the loop would make a real API call.
            const initiateTaskLoopSpy = vi
                .spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop")
                .mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({ response: "noButtonClicked" });
            // The persisted history ends with an assistant turn whose tool calls
            // (attempt_completion) were never answered because the task was
            // interrupted. See: https://github.com/Zoo-Code-Org/Zoo-Code/issues/1283
            mockReadApiMessages.mockResolvedValue([
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "Wrapping up" },
                        {
                            type: "tool_use",
                            id: "toolu_interrupted_1",
                            name: "attempt_completion",
                            input: { result: "done" },
                        },
                    ],
                },
            ]);
            // Restart settlement needs the refreshed record to exist, and a
            // record without a pending action keeps the replay path unchanged.
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "interrupted-subtask",
                status: "interrupted",
            });
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(initiateTaskLoopSpy).toHaveBeenCalledTimes(1);
            const newUserContent = await initiateTaskLoopSpy.mock.calls[0][0];
            const toolResults = newUserContent.filter((block) => block.type === "tool_result");
            // The synthetic tool_result must be recorded as an error so the history
            // cannot be misread as a successful completion of the interrupted call.
            expect(toolResults).toEqual([
                {
                    type: "tool_result",
                    tool_use_id: "toolu_interrupted_1",
                    content: interruptedToolResultContent,
                    is_error: true,
                },
            ]);
        });
        it("marks missing tool_results for an interrupted trailing user turn as errors", async () => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "interrupted-subtask-2",
                    number: 2,
                    ts: Date.now(),
                    task: "Interrupted subtask 2",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
                initialStatus: "interrupted",
            });
            const initiateTaskLoopSpy = vi
                .spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop")
                .mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({ response: "noButtonClicked" });
            // The persisted history ends with a user turn that only answered the
            // first of two parallel tool calls.
            mockReadApiMessages.mockResolvedValue([
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            id: "toolu_int_a",
                            name: "execute_command",
                            input: { command: "ls" },
                        },
                        { type: "tool_use", id: "toolu_int_b", name: "read_file", input: { path: "a.txt" } },
                    ],
                },
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            tool_use_id: "toolu_int_a",
                            content: "partial result",
                        },
                    ],
                },
            ]);
            // Restart settlement needs the refreshed record to exist, and a
            // record without a pending action keeps the replay path unchanged.
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "interrupted-subtask-2",
                status: "interrupted",
            });
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(initiateTaskLoopSpy).toHaveBeenCalledTimes(1);
            const newUserContent = await initiateTaskLoopSpy.mock.calls[0][0];
            const toolResults = newUserContent.filter((block) => block.type === "tool_result");
            // The pre-existing result is preserved untouched; the synthesized one
            // for the unanswered tool call is marked as an error.
            expect(toolResults).toEqual([
                {
                    type: "tool_result",
                    tool_use_id: "toolu_int_a",
                    content: "partial result",
                },
                {
                    type: "tool_result",
                    tool_use_id: "toolu_int_b",
                    content: interruptedToolResultContent,
                    is_error: true,
                },
            ]);
        });
    });
    describe("pending action resume", () => {
        const pendingAction = {
            kind: "finish_subtask",
            actionId: "finish-action",
            approvalText: JSON.stringify({ tool: "finishTask" }),
            parentTaskId: "parent-1",
            result: "Done",
        };
        const createSubtaskAction = {
            kind: "create_subtask",
            actionId: "create-action",
            approvalText: JSON.stringify({ tool: "newTask" }),
            mode: "code",
            message: "Child task",
            todos: [],
        };
        it("replays an unresolved pending action instead of a generic resume ask", async () => {
            const messages = [
                { ts: 1, type: "say", say: "text", text: "Child" },
                { ts: 2, type: "ask", ask: "tool", text: pendingAction.approvalText },
            ];
            mockReadTaskMessages.mockResolvedValue(messages);
            mockReadApiMessages.mockResolvedValue([
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "finish-action", name: "attempt_completion", input: {} }],
                },
            ]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            const replay = vi
                .spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction")
                .mockResolvedValue(undefined);
            const ask = vi.spyOn(task, "ask");
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(replay).toHaveBeenCalledWith(pendingAction);
            expect(ask).not.toHaveBeenCalled();
            expect(task.clineMessages).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: pendingAction.approvalText })]));
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
        });
        it("replays a create-subtask action for an active historical task without restart settlement", async () => {
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: "Previous response" }]);
            const clearRejectedAction = vi.fn();
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "active",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const replay = vi
                .spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction")
                .mockResolvedValue(undefined);
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(clearRejectedAction).not.toHaveBeenCalled();
            expect(mockProvider.taskHistoryStore.reconcile).not.toHaveBeenCalled();
            expect(replay).toHaveBeenCalledWith(createSubtaskAction);
        });
        it("settles an interrupted create-subtask action before restart replay", async () => {
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: "Previous response" }]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: createSubtaskAction,
            });
            const clearRejectedAction = vi.fn().mockResolvedValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: undefined,
            });
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            vi.spyOn(task, "ask").mockResolvedValue({ response: "noButtonClicked" });
            vi.spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop").mockResolvedValue(undefined);
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(mockProvider.taskHistoryStore.reconcile).toHaveBeenCalledWith({ forceRefresh: true });
            expect(mockProvider.taskHistoryStore.get).toHaveBeenCalledWith("parent-1");
            expect(clearRejectedAction).toHaveBeenCalledWith("parent-1", "create-action");
            expect(replay).not.toHaveBeenCalled();
            expect(task.ask).toHaveBeenCalledWith("resume_task");
        });
        it("does not replay an interrupted create-subtask action when restart settlement fails", async () => {
            const settlementError = new Error("settlement unavailable");
            mockReadTaskMessages.mockResolvedValue([]);
            mockReadApiMessages.mockResolvedValue([]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: createSubtaskAction,
            });
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = vi.fn().mockRejectedValue(settlementError);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            const resumeError = await getTaskPersistenceAccess(task)
                .resumeTaskFromHistory()
                .catch((error) => error);
            expect(resumeError).toMatchObject({
                name: "PendingActionSettlementError",
                cause: settlementError,
            });
            expect(resumeError).toBeInstanceOf(PendingActionSettlementError);
            expect(replay).not.toHaveBeenCalled();
            expect(ask).not.toHaveBeenCalled();
        });
        it("adopts the authoritative replacement pending action returned by settlement", async () => {
            const replacementAction = {
                ...createSubtaskAction,
                actionId: "create-action-b",
                message: "Replacement child",
            };
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            // The replacement action must exist in the loaded conversation for replay.
            mockReadApiMessages.mockResolvedValue([
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "create-action-b", name: "new_task", input: {} }],
                },
            ]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: createSubtaskAction,
            });
            const clearRejectedAction = vi.fn().mockResolvedValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: replacementAction,
            });
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const taskState = task;
            const ask = vi.spyOn(task, "ask");
            const replay = vi
                .spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction")
                .mockResolvedValue(undefined);
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(clearRejectedAction).toHaveBeenCalledWith("parent-1", "create-action");
            expect(taskState.pendingAction).toEqual(replacementAction);
            expect(replay).toHaveBeenCalledWith(replacementAction);
            expect(ask).not.toHaveBeenCalled();
        });
        it("settles the refreshed action when the staged action was replaced before restart", async () => {
            const refreshedAction = {
                ...createSubtaskAction,
                actionId: "create-action-b",
                message: "Refreshed child",
            };
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: "Previous response" }]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: refreshedAction,
            });
            const clearRejectedAction = vi.fn().mockResolvedValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: undefined,
            });
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const taskState = task;
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            // The stale staged action never reaches settlement; the refreshed
            // one does, and the cleared authoritative result ends the replay.
            expect(clearRejectedAction).toHaveBeenCalledTimes(1);
            expect(clearRejectedAction).toHaveBeenCalledWith("parent-1", "create-action-b");
            expect(taskState.pendingAction).toBeUndefined();
            expect(replay).not.toHaveBeenCalled();
            expect(ask).toHaveBeenCalledWith("resume_task");
        });
        it("replays without settlement when the refreshed record has no pending action", async () => {
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: "Previous response" }]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: undefined,
            });
            const clearRejectedAction = vi.fn();
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const taskState = task;
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(mockProvider.taskHistoryStore.reconcile).toHaveBeenCalledWith({ forceRefresh: true });
            expect(clearRejectedAction).not.toHaveBeenCalled();
            expect(taskState.pendingAction).toBeUndefined();
            expect(replay).not.toHaveBeenCalled();
            expect(ask).toHaveBeenCalledWith("resume_task");
        });
        it("replays a refreshed non-create-subtask action without settlement", async () => {
            const refreshedFinishAction = {
                ...pendingAction,
                actionId: "finish-action-b",
            };
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            // The refreshed action must exist in the loaded conversation for replay.
            mockReadApiMessages.mockResolvedValue([
                {
                    role: "assistant",
                    content: [{ type: "tool_use", id: "finish-action-b", name: "finish_subtask", input: {} }],
                },
            ]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: refreshedFinishAction,
            });
            const clearRejectedAction = vi.fn();
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const taskState = task;
            const ask = vi.spyOn(task, "ask");
            const replay = vi
                .spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction")
                .mockResolvedValue(undefined);
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(clearRejectedAction).not.toHaveBeenCalled();
            expect(taskState.pendingAction).toEqual(refreshedFinishAction);
            expect(replay).toHaveBeenCalledWith(refreshedFinishAction);
            expect(ask).not.toHaveBeenCalled();
        });
        it("blocks replay when a refreshed action is missing from the loaded conversation", async () => {
            const refreshedFinishAction = {
                ...pendingAction,
                actionId: "finish-action-b",
            };
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            // No tool_use carries the refreshed action id, so replay must stop.
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: "Previous response" }]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: refreshedFinishAction,
            });
            const clearRejectedAction = vi.fn();
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const taskState = task;
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            const resumeError = await getTaskPersistenceAccess(task)
                .resumeTaskFromHistory()
                .catch((error) => error);
            expect(resumeError).toBeInstanceOf(PendingActionSettlementError);
            expect(resumeError).toMatchObject({
                name: "PendingActionSettlementError",
                message: expect.stringContaining("missing from the loaded conversation"),
            });
            expect(clearRejectedAction).not.toHaveBeenCalled();
            expect(taskState.pendingAction).toEqual(refreshedFinishAction);
            expect(replay).not.toHaveBeenCalled();
            expect(ask).not.toHaveBeenCalled();
        });
        it("blocks replay when a settlement replacement is missing from the loaded conversation", async () => {
            const replacementAction = {
                ...createSubtaskAction,
                actionId: "create-action-b",
                message: "Replacement child",
            };
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "ask", ask: "tool", text: createSubtaskAction.approvalText },
            ]);
            // The replacement id has no tool_use in the loaded conversation.
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: "Previous response" }]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: createSubtaskAction,
            });
            const clearRejectedAction = vi.fn().mockResolvedValue({
                id: "parent-1",
                status: "interrupted",
                pendingAction: replacementAction,
            });
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            const resumeError = await getTaskPersistenceAccess(task)
                .resumeTaskFromHistory()
                .catch((error) => error);
            expect(resumeError).toBeInstanceOf(PendingActionSettlementError);
            expect(resumeError).toMatchObject({
                name: "PendingActionSettlementError",
                message: expect.stringContaining("missing from the loaded conversation"),
            });
            expect(clearRejectedAction).toHaveBeenCalledWith("parent-1", "create-action");
            expect(replay).not.toHaveBeenCalled();
            expect(ask).not.toHaveBeenCalled();
        });
        it("stops replay when the refreshed task history cannot be read", async () => {
            const refreshError = new Error("reconcile unavailable");
            mockReadTaskMessages.mockResolvedValue([]);
            mockReadApiMessages.mockResolvedValue([]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockRejectedValue(refreshError);
            const clearRejectedAction = vi.fn();
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            const resumeError = await getTaskPersistenceAccess(task)
                .resumeTaskFromHistory()
                .catch((error) => error);
            expect(resumeError).toBeInstanceOf(PendingActionSettlementError);
            expect(resumeError).toMatchObject({
                name: "PendingActionSettlementError",
                cause: refreshError,
            });
            expect(clearRejectedAction).not.toHaveBeenCalled();
            expect(replay).not.toHaveBeenCalled();
            expect(ask).not.toHaveBeenCalled();
        });
        it("stops replay when the task is missing from the refreshed task history", async () => {
            mockReadTaskMessages.mockResolvedValue([]);
            mockReadApiMessages.mockResolvedValue([]);
            mockProvider.taskHistoryStore.reconcile = vi.fn().mockResolvedValue(undefined);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue(undefined);
            const clearRejectedAction = vi.fn();
            mockProvider.taskHistoryStore.clearPendingActionIfMatching = clearRejectedAction;
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "parent-1",
                    number: 1,
                    ts: 1,
                    task: "Parent",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    status: "interrupted",
                    pendingAction: createSubtaskAction,
                },
                startTask: false,
            });
            const ask = vi.spyOn(task, "ask");
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            const resumeError = await getTaskPersistenceAccess(task)
                .resumeTaskFromHistory()
                .catch((error) => error);
            expect(resumeError).toBeInstanceOf(PendingActionSettlementError);
            expect(resumeError).toMatchObject({
                name: "PendingActionSettlementError",
                message: expect.stringContaining("not found in refreshed task history"),
            });
            expect(clearRejectedAction).not.toHaveBeenCalled();
            expect(replay).not.toHaveBeenCalled();
            expect(ask).not.toHaveBeenCalled();
        });
        it("reconciles an already-persisted tool result before generic resume", async () => {
            mockReadTaskMessages.mockResolvedValue([{ ts: 1, type: "say", say: "text", text: "Child" }]);
            mockReadApiMessages.mockResolvedValue([
                { role: "user", content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied" }] },
            ]);
            mockProvider.clearPendingTaskAction = vi.fn().mockResolvedValue(true);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            vi.spyOn(task, "ask").mockResolvedValue({ response: "noButtonClicked" });
            vi.spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop").mockResolvedValue(undefined);
            const replay = vi.spyOn(getTaskPersistenceAccess(task), "resumePendingTaskAction");
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "finish-action");
            expect(replay).not.toHaveBeenCalled();
            expect(task.ask).toHaveBeenCalledWith("resume_task");
        });
        it("clears pending metadata after the matching tool result is saved", async () => {
            mockProvider.clearPendingTaskAction = vi.fn().mockResolvedValue(true);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            await getTaskPersistenceAccess(task).addToApiConversationHistory({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied" }],
            });
            expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "finish-action");
        });
        it("retries a rejected tool-result save before clearing pending metadata", async () => {
            vi.useFakeTimers();
            try {
                mockSaveApiMessages
                    .mockRejectedValueOnce(new Error("temporary failure"))
                    .mockResolvedValueOnce(undefined);
                mockProvider.clearPendingTaskAction = vi.fn().mockResolvedValue(true);
                const task = new Task({
                    provider: mockProvider,
                    apiConfiguration: mockApiConfig,
                    historyItem: {
                        id: "child-1",
                        number: 1,
                        ts: 1,
                        task: "Child",
                        tokensIn: 0,
                        tokensOut: 0,
                        totalCost: 0,
                        pendingAction,
                    },
                    startTask: false,
                });
                const saving = getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied" }],
                });
                await vi.advanceTimersByTimeAsync(0);
                expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(100);
                await saving;
                expect(mockSaveApiMessages).toHaveBeenCalledTimes(2);
                expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", "finish-action");
            }
            finally {
                vi.useRealTimers();
            }
        });
        it("reconciles stale in-memory metadata after an idempotent clear without clearing a newer action", async () => {
            mockProvider.clearPendingTaskAction = vi.fn().mockResolvedValue(false);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            const storeGet = vi.mocked(mockProvider.taskHistoryStore.get);
            storeGet.mockReturnValueOnce(undefined);
            await getTaskPersistenceAccess(task).addToApiConversationHistory({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied" }],
            });
            const taskState = task;
            expect(taskState.pendingAction).toBeUndefined();
            const newerAction = { ...pendingAction, actionId: "newer-action" };
            task.setPendingTaskAction(pendingAction);
            storeGet.mockReturnValueOnce({
                id: "child-1",
                number: 1,
                ts: 1,
                task: "Child",
                tokensIn: 0,
                tokensOut: 0,
                totalCost: 0,
                pendingAction: newerAction,
            });
            await getTaskPersistenceAccess(task).addToApiConversationHistory({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied again" }],
            });
            expect(taskState.pendingAction).toEqual(newerAction);
        });
        it("does not clear a newer in-memory action after the matching clear finishes", async () => {
            let finishClear;
            const clearing = new Promise((resolve) => {
                finishClear = resolve;
            });
            mockProvider.clearPendingTaskAction = vi.fn(() => clearing);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            const newerAction = { ...pendingAction, actionId: "newer-action" };
            const saving = getTaskPersistenceAccess(task).addToApiConversationHistory({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied" }],
            });
            await vi.waitFor(() => expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledTimes(1));
            task.setPendingTaskAction(newerAction);
            finishClear(true);
            await saving;
            expect(task.pendingAction).toEqual(newerAction);
        });
        it("leaves a newer action untouched when an obsolete durable result arrives", async () => {
            mockProvider.clearPendingTaskAction = vi.fn().mockResolvedValue(true);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            const newerAction = { ...pendingAction, actionId: "newer-action" };
            task.setPendingTaskAction(newerAction);
            await getTaskPersistenceAccess(task).addToApiConversationHistory({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Late denial" }],
            });
            expect(mockProvider.clearPendingTaskAction).not.toHaveBeenCalled();
            expect(task.pendingAction).toEqual(newerAction);
        });
        it("retains the pending action when clearing metadata throws after a durable save", async () => {
            const clearError = new Error("metadata store unavailable");
            mockProvider.clearPendingTaskAction = vi.fn().mockRejectedValue(clearError);
            const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction,
                },
                startTask: false,
            });
            await expect(getTaskPersistenceAccess(task).addToApiConversationHistory({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "finish-action", content: "Denied" }],
            })).resolves.toBeUndefined();
            expect(task.pendingAction).toEqual(pendingAction);
            expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("Failed to clear pending action for child-1"), clearError);
            consoleError.mockRestore();
        });
        it("completes the deny-with-feedback lifecycle using the sanitized action id", async () => {
            const rawToolUseId = "finish.action/with spaces";
            const sanitizedActionId = "finish_action_with_spaces";
            const lifecycleAction = {
                ...pendingAction,
                actionId: sanitizedActionId,
            };
            mockProvider.clearPendingTaskAction = vi.fn().mockResolvedValue(true);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "child-1",
                    number: 1,
                    ts: 1,
                    task: "Child",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                    pendingAction: lifecycleAction,
                },
                startTask: false,
            });
            vi.spyOn(task, "ask").mockResolvedValue({
                response: "messageResponse",
                text: "Please revise",
                queuedMessageId: "queued-lifecycle",
            });
            const persist = vi.spyOn(task, "persistQueuedFeedbackAndAcknowledge").mockResolvedValue(true);
            const initiate = vi
                .spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop")
                .mockImplementation(async (content) => {
                await getTaskPersistenceAccess(task).addToApiConversationHistory({
                    role: "user",
                    content: await content,
                });
            });
            await getTaskPersistenceAccess(task).resumePendingTaskAction(lifecycleAction);
            expect(rawToolUseId).not.toBe(sanitizedActionId);
            expect(persist).toHaveBeenCalledWith("queued-lifecycle", "Please revise", undefined);
            expect(initiate).toHaveBeenCalledWith([
                expect.objectContaining({ type: "tool_result", tool_use_id: sanitizedActionId }),
            ]);
            expect(mockSaveApiMessages).toHaveBeenCalled();
            expect(mockProvider.clearPendingTaskAction).toHaveBeenCalledWith("child-1", sanitizedActionId);
            expect(persist.mock.invocationCallOrder[0]).toBeLessThan(initiate.mock.invocationCallOrder[0]);
        });
    });
    describe("resumeTaskFromHistory response mentions", () => {
        const resumeWith = async (response) => {
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "resume-mentions",
                    number: 1,
                    ts: Date.now(),
                    task: "Resumed task",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
                initialStatus: "interrupted",
            });
            const initiate = vi.spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop").mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({ response: "messageResponse", ...response });
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: [{ type: "text", text: "Hi" }] }]);
            mockProvider.taskHistoryStore.get = vi
                .fn()
                .mockReturnValue({ id: "resume-mentions", status: "interrupted" });
            vi.mocked(parseMentions).mockClear();
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            return {
                processed: { content: await initiate.mock.calls[0][0] },
                parsed: vi.mocked(parseMentions).mock.calls.map((call) => call[0]),
            };
        };
        it("expands a user segment and keeps the wrapper", async () => {
            const text = "read @/allowed please";
            const { processed, parsed } = await resumeWith({ text, segments: [{ text, source: "user" }] });
            expect(parsed).toEqual([text]);
            expect(processed.content).toContainEqual({
                type: "text",
                text: `<user_message>\nprocessed: ${text}\n</user_message>`,
            });
        });
        it("expands only the user segments of an interleaved answer", async () => {
            const text = "@/a @/secret @/b";
            const { processed, parsed } = await resumeWith({
                text,
                segments: [
                    { text: "@/a ", source: "user" },
                    { text: "@/secret ", source: "generated" },
                    { text: "@/b", source: "user" },
                ],
            });
            expect(parsed).toEqual(["@/a ", "@/b"]);
            expect(processed.content).toContainEqual({
                type: "text",
                text: "<user_message>\nprocessed: @/a @/secret processed: @/b\n</user_message>",
            });
        });
        it.each([
            { label: "omitted", segments: undefined },
            { label: "not matching the text", segments: [{ text: "other", source: "user" }] },
            { label: "matching but generated only", segments: [{ text: "read @/secret", source: "generated" }] },
            { label: "matching but of an invalid source", segments: [{ text: "read @/secret", source: "system" }] },
        ])("expands nothing when the segments are $label", async ({ segments }) => {
            const { processed, parsed } = await resumeWith({ text: "read @/secret", segments });
            expect(parsed).toEqual([]);
            expect(processed.content).toContainEqual({
                type: "text",
                text: "<user_message>\nread @/secret\n</user_message>",
            });
        });
        it("keeps the images of an empty-text response and expands nothing", async () => {
            const { processed, parsed } = await resumeWith({ text: "", images: ["data:image/png;base64,AA"] });
            expect(parsed).toEqual([]);
            expect(processed.content).toContainEqual({
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "AA" },
            });
            expect(JSON.stringify(processed.content)).not.toContain("<user_message>");
        });
        it("writes the history only after the expansion ends, and not when it fails", async () => {
            const text = "read @/allowed please";
            const segments = [{ text, source: "user" }];
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "resume-order",
                    number: 1,
                    ts: Date.now(),
                    task: "t",
                    tokensIn: 1,
                    tokensOut: 1,
                    totalCost: 0,
                },
                startTask: false,
                initialStatus: "interrupted",
            });
            const initiate = vi.spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop").mockResolvedValue(undefined);
            const overwrite = vi.spyOn(task, "overwriteApiConversationHistory").mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({ response: "messageResponse", text, segments });
            mockReadApiMessages.mockResolvedValue([{ role: "assistant", content: [{ type: "text", text: "Hi" }] }]);
            mockProvider.taskHistoryStore.get = vi.fn().mockReturnValue({ id: "resume-order", status: "interrupted" });
            let finish = () => { };
            vi.spyOn(task, "userInputContent").mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(overwrite).not.toHaveBeenCalled();
            finish([]);
            await initiate.mock.calls[0][0];
            expect(overwrite).toHaveBeenCalledTimes(1);
            overwrite.mockClear();
            vi.spyOn(task, "userInputContent").mockRejectedValueOnce(new Error("state"));
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            await expect(initiate.mock.calls[1][0]).rejects.toThrow("state");
            expect(overwrite).not.toHaveBeenCalled();
        });
        it.each(["cancel", "dispose", "generation", "abandon"])("preserves newer history when pending preparation loses ownership through %s", async (change) => {
            const text = "read @/allowed please";
            const segments = [{ text, source: "user" }];
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "resume-order",
                    number: 1,
                    ts: Date.now(),
                    task: "t",
                    tokensIn: 1,
                    tokensOut: 1,
                    totalCost: 0,
                },
                startTask: false,
                initialStatus: "interrupted",
            });
            const initiate = vi
                .spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop")
                .mockResolvedValue(undefined);
            const overwrite = vi.spyOn(task, "overwriteApiConversationHistory");
            vi.spyOn(task, "ask").mockResolvedValue({ response: "messageResponse", text, segments });
            mockReadApiMessages.mockResolvedValue([{ role: "user", content: [{ type: "text", text: "old turn" }] }]);
            mockProvider.taskHistoryStore.get = vi
                .fn()
                .mockReturnValue({ id: "resume-order", status: "interrupted" });
            let finish = () => { };
            vi.spyOn(task, "userInputContent").mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            const pending = Promise.resolve(initiate.mock.calls[0][0]);
            const rejected = expect(pending).rejects.toThrow(`[Task#resumeTaskFromHistory] task ${task.taskId}.${task.instanceId} aborted`);
            if (change === "cancel")
                task.requestAbort(false);
            else if (change === "dispose")
                task.requestDispose();
            else if (change === "abandon")
                task.requestAbandon();
            else
                task.cancellationGeneration++;
            const newerHistory = [{ role: "user", content: "new continuation" }];
            await task.overwriteApiConversationHistory(newerHistory);
            overwrite.mockClear();
            mockSaveApiMessages.mockClear();
            finish([]);
            await rejected;
            expect(overwrite).not.toHaveBeenCalled();
            expect(mockSaveApiMessages).not.toHaveBeenCalled();
            expect(task.apiConversationHistory).toEqual(newerHistory);
        });
        it("pushes no response block for an empty response", async () => {
            const { processed, parsed } = await resumeWith({ text: "" });
            expect(parsed).toEqual([]);
            expect(JSON.stringify(processed.content)).not.toContain("<user_message>");
        });
    });
    describe("resumeTaskFromHistory", () => {
        it("rebuilds the initial user turn when a failed first request left API history empty", async () => {
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "say", say: "text", text: "Original task" },
                { ts: 2, type: "ask", ask: "resume_task" },
            ]);
            mockReadApiMessages.mockResolvedValue([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "empty-history-task",
                    number: 1,
                    ts: 1,
                    task: "Original task",
                    tokensIn: 0,
                    tokensOut: 0,
                    totalCost: 0,
                },
                startTask: false,
                initialStatus: "interrupted",
            });
            const initiate = vi.spyOn(getTaskPersistenceAccess(task), "initiateTaskLoop").mockResolvedValue(undefined);
            vi.spyOn(task, "ask").mockResolvedValue({
                response: "messageResponse",
                text: "продолжай",
                images: [],
            });
            mockProvider.taskHistoryStore.get = vi
                .fn()
                .mockReturnValue({ id: "empty-history-task", status: "interrupted" });
            await getTaskPersistenceAccess(task).resumeTaskFromHistory();
            expect(initiate).toHaveBeenCalledTimes(1);
            const content = await initiate.mock.calls[0][0];
            const text = content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n");
            expect(text).toContain("Original task");
            expect(text).toContain("продолжай");
        });
        it.each(["not_found", "invalid", "io_error"])("does not persist when hydration fails with %s", async (kind) => {
            mockReadTaskMessages.mockRejectedValue(Object.assign(new Error(`history ${kind}`), { kind }));
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: `issue-1279-${kind}`,
                    number: 1,
                    ts: 1,
                    task: "Original task",
                    status: "completed",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                initialStatus: "completed",
                startTask: false,
            });
            const askSpy = vi.spyOn(task, "ask");
            await expect(getTaskPersistenceAccess(task).resumeTaskFromHistory()).rejects.toThrow(`history ${kind}`);
            await task.abortTask(true);
            expect(askSpy).not.toHaveBeenCalled();
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
            expect(mockProvider.updateTaskHistory).not.toHaveBeenCalled();
        });
        it("preserves finalized trailing reasoning without rewriting history during hydration", async () => {
            const messages = [
                { ts: 1, type: "say", say: "text", text: "Original task" },
                { ts: 2, type: "say", say: "completion_result", text: "Initial result" },
                { ts: 3, type: "ask", ask: "resume_completed_task" },
                { ts: 4, type: "say", say: "user_feedback", text: "Continue investigating" },
                {
                    ts: 5,
                    type: "say",
                    say: "reasoning",
                    text: "Critical current conclusion",
                    partial: false,
                },
            ];
            mockReadTaskMessages.mockResolvedValue(messages);
            mockReadApiMessages.mockResolvedValue([
                { role: "user", content: [{ type: "text", text: "Continue investigating" }] },
            ]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "issue-1279-current",
                    number: 1,
                    ts: 5,
                    task: "Original task",
                    status: "completed",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                initialStatus: "completed",
                startTask: false,
            });
            vi.spyOn(task, "ask").mockImplementation(async (type) => {
                expect(type).toBe("resume_completed_task");
                expect(task.clineMessages).toContainEqual(expect.objectContaining({ text: "Critical current conclusion", partial: false }));
                throw new Error("stop after hydration");
            });
            await expect(getTaskPersistenceAccess(task).resumeTaskFromHistory()).rejects.toThrow("stop after hydration");
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
        });
        it("removes incomplete trailing reasoning before prompting to resume", async () => {
            mockReadTaskMessages.mockResolvedValue([
                { ts: 1, type: "say", say: "text", text: "Original task" },
                { ts: 2, type: "say", say: "reasoning", text: "Incomplete conclusion", partial: true },
            ]);
            mockReadApiMessages.mockResolvedValue([
                { role: "user", content: [{ type: "text", text: "Original task" }] },
            ]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "issue-1279-partial-reasoning",
                    number: 1,
                    ts: 2,
                    task: "Original task",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
            });
            vi.spyOn(task, "ask").mockImplementation(async () => {
                expect(task.clineMessages).not.toContainEqual(expect.objectContaining({ say: "reasoning", partial: true }));
                throw new Error("stop after hydration");
            });
            await expect(getTaskPersistenceAccess(task).resumeTaskFromHistory()).rejects.toThrow("stop after hydration");
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
        });
        it("stops before hydrating either history when the task is evicted during the API read", async () => {
            const apiMessagesDeferred = createDeferred();
            mockReadTaskMessages.mockResolvedValue([{ ts: 1, type: "say", say: "text", text: "UI message" }]);
            mockReadApiMessages.mockReturnValue(apiMessagesDeferred.promise);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "issue-1279-evict-during-api-read",
                    number: 1,
                    ts: 1,
                    task: "Original task",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
            });
            const resumePromise = getTaskPersistenceAccess(task).resumeTaskFromHistory();
            await vi.waitFor(() => expect(mockReadApiMessages).toHaveBeenCalled());
            await task.abortTask(true);
            mockSaveTaskMessages.mockClear();
            vi.mocked(mockProvider.updateTaskHistory).mockClear();
            apiMessagesDeferred.resolve([{ role: "user", content: [{ type: "text", text: "API message" }] }]);
            await resumePromise;
            // Neither UI nor API history should have been hydrated or persisted.
            expect(task.clineMessages).toHaveLength(0);
            expect(task.apiConversationHistory).toHaveLength(0);
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
        });
        it("stops after API history hydration when the task is aborted", async () => {
            const apiMessagesDeferred = createDeferred();
            mockReadTaskMessages.mockResolvedValue([{ ts: 1, type: "say", say: "text", text: "Original task" }]);
            mockReadApiMessages.mockReturnValue(apiMessagesDeferred.promise);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                historyItem: {
                    id: "issue-1279-api-abort",
                    number: 1,
                    ts: 1,
                    task: "Original task",
                    tokensIn: 10,
                    tokensOut: 5,
                    totalCost: 0.001,
                },
                startTask: false,
            });
            const askSpy = vi.spyOn(task, "ask");
            const resumePromise = getTaskPersistenceAccess(task).resumeTaskFromHistory();
            await vi.waitFor(() => expect(mockReadApiMessages).toHaveBeenCalled());
            await task.abortTask(true);
            // abortTask persists its own cancellation state. Reset those calls so the
            // assertions below isolate work performed by the resumed hydration path.
            mockSaveTaskMessages.mockClear();
            vi.mocked(mockProvider.updateTaskHistory).mockClear();
            apiMessagesDeferred.resolve([{ role: "user", content: [{ type: "text", text: "Original task" }] }]);
            await resumePromise;
            expect(askSpy).not.toHaveBeenCalled();
            expect(mockSaveTaskMessages).not.toHaveBeenCalled();
            expect(mockProvider.updateTaskHistory).not.toHaveBeenCalled();
        });
    });
    // ── flushPendingToolResultsToHistory — save failure/success ───────────
    describe("flushPendingToolResultsToHistory persistence", () => {
        it("retains userMessageContent on save failure", async () => {
            mockSaveApiMessages.mockRejectedValueOnce(new Error("disk full"));
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            // Skip waiting for assistant message
            task.assistantMessageSavedToHistory = true;
            task.userMessageContent = [
                {
                    type: "tool_result",
                    tool_use_id: "tool-fail",
                    content: "Result that should be retained",
                },
            ];
            const saved = await task.flushPendingToolResultsToHistory();
            expect(saved).toBe(false);
            // userMessageContent should NOT be cleared on failure
            expect(task.userMessageContent.length).toBeGreaterThan(0);
            expect(task.userMessageContent[0]).toMatchObject({
                type: "tool_result",
                tool_use_id: "tool-fail",
            });
        });
        it("clears userMessageContent on save success", async () => {
            mockSaveApiMessages.mockResolvedValueOnce([]);
            const task = new Task({
                provider: mockProvider,
                apiConfiguration: mockApiConfig,
                task: "test task",
                startTask: false,
            });
            // Skip waiting for assistant message
            task.assistantMessageSavedToHistory = true;
            task.userMessageContent = [
                {
                    type: "tool_result",
                    tool_use_id: "tool-ok",
                    content: "Result that should be cleared",
                },
            ];
            const saved = await task.flushPendingToolResultsToHistory();
            expect(saved).toBe(true);
            // userMessageContent should be cleared on success
            expect(task.userMessageContent).toEqual([]);
        });
    });
});
//# sourceMappingURL=Task.persistence.spec.js.map