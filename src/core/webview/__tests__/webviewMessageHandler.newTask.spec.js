import { describe, it, expect, beforeEach, vi } from "vitest";
import { webviewMessageHandler } from "../webviewMessageHandler";
vi.mock("../../../i18n", () => ({
    t: vi.fn((key) => key),
    changeLanguage: vi.fn(),
}));
vi.mock("vscode", () => ({
    window: {
        showErrorMessage: vi.fn(),
        showWarningMessage: vi.fn(),
        showInformationMessage: vi.fn(),
    },
    workspace: {
        workspaceFolders: undefined,
        getConfiguration: vi.fn(() => ({
            get: vi.fn(),
            update: vi.fn(),
        })),
    },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    Uri: {
        parse: vi.fn((str) => ({ toString: () => str })),
        file: vi.fn((path) => ({ fsPath: path })),
    },
    env: { openExternal: vi.fn() },
    commands: { executeCommand: vi.fn() },
}));
const { resolveImageMentions } = vi.hoisted(() => ({
    resolveImageMentions: vi.fn(async ({ images }) => ({ text: "", images: images ?? [] })),
}));
vi.mock("../../mentions/resolveImageMentions", () => ({ resolveImageMentions }));
vi.mock("../../task-persistence", async (importOriginal) => ({
    ...(await importOriginal()),
    saveTaskMessages: vi.fn(),
}));
const generated = (text) => ({ text, source: "generated" });
const user = (text) => ({ text, source: "user" });
describe("webviewMessageHandler mention segment forwarding", () => {
    // Narrow double: the handler under test only touches these members.
    // The single cast at construction keeps every use site type-checked.
    let provider;
    let providerAsClineProvider;
    let currentTask;
    beforeEach(() => {
        vi.clearAllMocks();
        currentTask = {
            handleWebviewAskResponse: vi.fn(),
            messageQueueService: {
                addMessage: vi.fn(),
                beginEdit: vi.fn(() => 7),
                commitEdit: vi.fn(() => true),
            },
        };
        provider = {
            createTask: vi.fn().mockResolvedValue({ taskId: "task-1" }),
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
            getCurrentTask: vi.fn(() => currentTask),
            getState: vi.fn().mockResolvedValue({ maxImageFileSize: 5, maxTotalImageSize: 20 }),
            postStateToWebview: vi.fn().mockResolvedValue(undefined),
            log: vi.fn(),
            contextProxy: { globalStorageUri: { fsPath: "/tmp/storage" } },
        };
        providerAsClineProvider = provider;
    });
    const text = "context @/secret\nuser line";
    const segments = [generated("context @/secret\n"), user("user line")];
    // Segments that the handler must replace with all generated text.
    const rejected = [
        { label: "omitted", segments: undefined },
        { label: "not matching the text", segments: [user("other")] },
        { label: "invalid", segments: [{ text, source: "system" }] },
    ];
    describe.each([
        {
            type: "newTask",
            read: () => provider.createTask.mock.calls[0],
            segmentsOf: (call) => call[3].segments,
        },
        {
            type: "askResponse",
            read: () => currentTask.handleWebviewAskResponse.mock.calls[0],
            segmentsOf: (call) => call[3],
        },
        {
            type: "queueMessage",
            read: () => currentTask.messageQueueService.addMessage.mock.calls[0],
            segmentsOf: (call) => call[2],
        },
    ])("$type", ({ type, read, segmentsOf }) => {
        const send = (extra) => webviewMessageHandler(providerAsClineProvider, {
            type,
            askResponse: "messageResponse",
            ...extra,
        });
        it("forwards matching segments", async () => {
            await send({ text, segments });
            expect(segmentsOf(read())).toEqual(segments);
        });
        it.each(rejected)("treats segments that are $label as all generated", async ({ segments: bad }) => {
            await send({ text, segments: bad });
            expect(segmentsOf(read())).toEqual([generated(text)]);
        });
        it.each([
            { label: "user segment", segments: [user("see @/a.png")], expected: "see @/a.png" },
            { label: "generated segment", segments: [generated("see @/a.png")], expected: "" },
        ])("scans only user text for images with a $label", async ({ segments: given, expected }) => {
            await send({ text: "see @/a.png", segments: given });
            expect(resolveImageMentions).toHaveBeenCalledWith(expect.objectContaining({ text: expected }));
        });
    });
    it("keeps the original text and images when it forwards", async () => {
        const message = { type: "newTask", text, segments };
        await webviewMessageHandler(providerAsClineProvider, message);
        expect(provider.createTask).toHaveBeenCalledWith(text, [], undefined, expect.anything(), undefined);
    });
    it("authorizes nothing in an edited message", async () => {
        const submitUserMessage = vi.fn();
        const editTask = {
            taskId: "task-1",
            clineMessages: [{ ts: 1, type: "say", say: "user_feedback", text: "old" }],
            apiConversationHistory: [],
            overwriteClineMessages: vi.fn(),
            overwriteApiConversationHistory: vi.fn(),
            submitUserMessage,
            messageManager: { rewindToTimestamp: vi.fn() },
        };
        provider.getCurrentTask.mockReturnValue(editTask);
        const message = { type: "editMessageConfirm", messageTs: 1, text: "see @/a.png" };
        await webviewMessageHandler(providerAsClineProvider, message);
        expect(resolveImageMentions).toHaveBeenCalledWith(expect.objectContaining({ text: "" }));
        expect(submitUserMessage).toHaveBeenCalledWith("see @/a.png", expect.anything(), undefined, undefined, [
            generated("see @/a.png"),
        ]);
    });
    describe("editQueuedMessage", () => {
        const edit = (payload) => webviewMessageHandler(providerAsClineProvider, { type: "editQueuedMessage", payload });
        it("commits a valid edit with its segments and the resolved images", async () => {
            resolveImageMentions.mockResolvedValueOnce({ text: "", images: ["data:resolved"] });
            await edit({ id: "q1", text, images: ["data:old"], segments });
            expect(currentTask.messageQueueService.beginEdit).toHaveBeenCalledWith("q1");
            expect(currentTask.messageQueueService.commitEdit).toHaveBeenCalledWith("q1", 7, text, ["data:resolved"], segments);
        });
        it.each([
            { label: "user segment", segs: [user("see @/a.png")], scanned: "see @/a.png" },
            { label: "generated segment", segs: [generated("see @/a.png")], scanned: "" },
        ])("scans only user text for images in an edit with a $label", async ({ segs, scanned }) => {
            await edit({ id: "q1", text: "see @/a.png", segments: segs });
            expect(resolveImageMentions).toHaveBeenCalledWith(expect.objectContaining({ text: scanned }));
        });
        // Mirrors docs/architecture/tla/QueueEditRace.tla, mode Claim.
        it("holds the message during the image scan and commits once, after the scan", async () => {
            let finish = () => { };
            resolveImageMentions.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
            const pending = edit({ id: "q1", text, segments });
            await vi.waitFor(() => expect(resolveImageMentions).toHaveBeenCalled());
            expect(currentTask.messageQueueService.beginEdit).toHaveBeenCalledTimes(1);
            expect(currentTask.messageQueueService.commitEdit).not.toHaveBeenCalled();
            finish({ text: "", images: ["data:b"] });
            await pending;
            expect(currentTask.messageQueueService.commitEdit).toHaveBeenCalledWith("q1", 7, text, ["data:b"], segments);
        });
        it("keeps the old images and still commits when the image scan fails", async () => {
            resolveImageMentions.mockRejectedValueOnce(new Error("disk"));
            await edit({ id: "q1", text, images: ["data:old"], segments });
            expect(currentTask.messageQueueService.commitEdit).toHaveBeenCalledWith("q1", 7, text, ["data:old"], segments);
        });
        it("scans nothing and logs when the message has left the queue", async () => {
            currentTask.messageQueueService.beginEdit.mockReturnValueOnce(undefined);
            resolveImageMentions.mockClear();
            await edit({ id: "q1", text, segments });
            expect(resolveImageMentions).not.toHaveBeenCalled();
            expect(currentTask.messageQueueService.commitEdit).not.toHaveBeenCalled();
            expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("Edit dropped"));
        });
        it.each([
            { label: "missing", payload: undefined },
            { label: "not an object", payload: "q1" },
            { label: "missing an id", payload: { text } },
            { label: "a non-string text", payload: { id: "q1", text: 1 } },
            { label: "a non-list images field", payload: { id: "q1", text, images: "x" } },
        ])("ignores a payload that is $label", async ({ payload }) => {
            await edit(payload);
            expect(currentTask.messageQueueService.beginEdit).not.toHaveBeenCalled();
        });
    });
});
//# sourceMappingURL=webviewMessageHandler.newTask.spec.js.map