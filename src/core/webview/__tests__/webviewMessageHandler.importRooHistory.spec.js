import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../../i18n", () => ({
    t: vi.fn((key) => key),
    changeLanguage: vi.fn(),
}));
import { webviewMessageHandler } from "../webviewMessageHandler";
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
    env: {
        clipboard: { writeText: vi.fn() },
        openExternal: vi.fn(),
    },
    commands: {
        executeCommand: vi.fn(),
    },
    Uri: {
        parse: vi.fn((s) => ({ toString: () => s })),
        file: vi.fn((p) => ({ fsPath: p })),
    },
    ConfigurationTarget: {
        Global: 1,
        Workspace: 2,
        WorkspaceFolder: 3,
    },
}));
const importRooTaskHistoryMock = vi.fn();
vi.mock("../../task-persistence/importRooTaskHistory", () => ({
    importRooTaskHistory: (...args) => importRooTaskHistoryMock(...args),
}));
import * as vscode from "vscode";
describe("webviewMessageHandler - importRooHistory", () => {
    let mockProvider;
    beforeEach(() => {
        vi.clearAllMocks();
        mockProvider = {
            contextProxy: {
                getValue: vi.fn(),
                setValue: vi.fn(),
                globalStorageUri: { fsPath: "/mock/storage" },
            },
            taskHistoryStore: {
                invalidateAll: vi.fn(),
                reconcile: vi.fn().mockResolvedValue(undefined),
            },
            postMessageToWebview: vi.fn().mockResolvedValue(undefined),
            postStateToWebview: vi.fn().mockResolvedValue(undefined),
            log: vi.fn(),
        };
    });
    it("refreshes task history, streams progress, and shows a success message after importing Roo history", async () => {
        importRooTaskHistoryMock.mockImplementation(async (_globalStoragePath, onProgress) => {
            await onProgress?.({
                copiedFileCount: 2,
                totalFileCount: 4,
                importedTaskCount: 1,
                totalTaskCount: 2,
                currentTaskId: "task-1",
                currentFileName: "ui_messages.json",
            });
            return {
                rooExtensionDomain: "RooVeterinaryInc.roo-cline",
                zooExtensionDomain: "ZooCodeOrganization.zoo-code",
                rooStorageRoots: ["/mock/roo-storage"],
                zooStorageRoot: "/mock/storage",
                foundTaskCount: 2,
                importedTaskCount: 2,
                importedFileCount: 4,
            };
        });
        await webviewMessageHandler(mockProvider, { type: "importRooHistory" });
        expect(importRooTaskHistoryMock).toHaveBeenCalledWith("/mock/storage", expect.any(Function));
        expect(mockProvider.taskHistoryStore.invalidateAll).toHaveBeenCalledTimes(1);
        expect(mockProvider.taskHistoryStore.reconcile).toHaveBeenCalledTimes(1);
        expect(mockProvider.postStateToWebview).toHaveBeenCalledTimes(1);
        expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(1, {
            type: "rooHistoryImportProgress",
            rooHistoryImportProgress: {
                status: "starting",
                copiedFileCount: 0,
                totalFileCount: 0,
                importedTaskCount: 0,
                totalTaskCount: 0,
            },
        });
        expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
            type: "rooHistoryImportProgress",
            rooHistoryImportProgress: {
                status: "copying",
                copiedFileCount: 2,
                totalFileCount: 4,
                importedTaskCount: 1,
                totalTaskCount: 2,
                currentTaskId: "task-1",
                currentFileName: "ui_messages.json",
            },
        });
        expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(3, {
            type: "rooHistoryImportProgress",
            rooHistoryImportProgress: {
                status: "finished",
                copiedFileCount: 4,
                totalFileCount: 4,
                importedTaskCount: 2,
                totalTaskCount: 2,
                currentTaskId: "task-1",
                currentFileName: "ui_messages.json",
            },
        });
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("common:info.rooHistoryImport.success");
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
    it("uses the singular success message when one Roo task history is imported", async () => {
        importRooTaskHistoryMock.mockResolvedValue({
            rooExtensionDomain: "RooVeterinaryInc.roo-cline",
            zooExtensionDomain: "ZooCodeOrganization.zoo-code",
            rooStorageRoots: ["/mock/roo-storage"],
            zooStorageRoot: "/mock/storage",
            foundTaskCount: 1,
            importedTaskCount: 1,
            importedFileCount: 2,
        });
        await webviewMessageHandler(mockProvider, { type: "importRooHistory" });
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("common:info.rooHistoryImport.success");
        expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
            type: "rooHistoryImportProgress",
            rooHistoryImportProgress: {
                status: "finished",
                copiedFileCount: 2,
                totalFileCount: 2,
                importedTaskCount: 1,
                totalTaskCount: 1,
            },
        });
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
    it("shows a 'not found' warning when no Roo history exists at all", async () => {
        importRooTaskHistoryMock.mockResolvedValue({
            rooExtensionDomain: "RooVeterinaryInc.roo-cline",
            zooExtensionDomain: "ZooCodeOrganization.zoo-code",
            rooStorageRoots: ["/mock/roo-storage"],
            zooStorageRoot: "/mock/storage",
            foundTaskCount: 0,
            importedTaskCount: 0,
            importedFileCount: 0,
        });
        await webviewMessageHandler(mockProvider, { type: "importRooHistory" });
        expect(importRooTaskHistoryMock).toHaveBeenCalledWith("/mock/storage", expect.any(Function));
        expect(mockProvider.taskHistoryStore.invalidateAll).not.toHaveBeenCalled();
        expect(mockProvider.taskHistoryStore.reconcile).not.toHaveBeenCalled();
        expect(mockProvider.postStateToWebview).not.toHaveBeenCalled();
        expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
            type: "rooHistoryImportProgress",
            rooHistoryImportProgress: {
                status: "finished",
                copiedFileCount: 0,
                totalFileCount: 0,
                importedTaskCount: 0,
                totalTaskCount: 0,
            },
        });
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith("common:warnings.rooHistoryImport.nothingFound");
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });
    it("shows an 'already imported' warning when all Roo tasks are already in Zoo", async () => {
        importRooTaskHistoryMock.mockResolvedValue({
            rooExtensionDomain: "RooVeterinaryInc.roo-cline",
            zooExtensionDomain: "ZooCodeOrganization.zoo-code",
            rooStorageRoots: ["/mock/roo-storage"],
            zooStorageRoot: "/mock/storage",
            foundTaskCount: 3,
            importedTaskCount: 0,
            importedFileCount: 0,
        });
        await webviewMessageHandler(mockProvider, { type: "importRooHistory" });
        // History is refreshed even when nothing new was imported, so a retry
        // after a partial-copy failure still reconciles the store.
        expect(mockProvider.taskHistoryStore.invalidateAll).toHaveBeenCalledTimes(1);
        expect(mockProvider.taskHistoryStore.reconcile).toHaveBeenCalledTimes(1);
        expect(mockProvider.postStateToWebview).toHaveBeenCalledTimes(1);
        expect(vscode.window.showWarningMessage).toHaveBeenCalledWith("common:warnings.rooHistoryImport.alreadyImported");
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
    });
    it("shows an error without refreshing task history when the import throws", async () => {
        importRooTaskHistoryMock.mockRejectedValue(new Error("permission denied"));
        await webviewMessageHandler(mockProvider, { type: "importRooHistory" });
        expect(mockProvider.taskHistoryStore.invalidateAll).not.toHaveBeenCalled();
        expect(mockProvider.taskHistoryStore.reconcile).not.toHaveBeenCalled();
        expect(mockProvider.postStateToWebview).not.toHaveBeenCalled();
        expect(mockProvider.log).toHaveBeenCalledWith("[importRooHistory] failed: permission denied");
        expect(mockProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
            type: "rooHistoryImportProgress",
            rooHistoryImportProgress: {
                status: "failed",
                copiedFileCount: 0,
                totalFileCount: 0,
                importedTaskCount: 0,
                totalTaskCount: 0,
            },
        });
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("common:errors.rooHistoryImport");
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });
});
//# sourceMappingURL=webviewMessageHandler.importRooHistory.spec.js.map