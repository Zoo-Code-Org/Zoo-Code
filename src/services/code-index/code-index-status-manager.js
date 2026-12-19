import * as vscode from "vscode";
import { ClineProvider } from "../../core/webview/ClineProvider";
import { getWorkspacePath } from "../../utils/path";
/** Tracks the active workspace; owns subscriptions, never workspace managers. */
export class CodeIndexStatusManager {
    getManagerForWorkspace;
    currentManager;
    progressSubscription;
    editorSubscription;
    workspaceFoldersSubscription;
    constructor(getManagerForWorkspace) {
        this.getManagerForWorkspace = getManagerForWorkspace;
    }
    init() {
        this.editorSubscription = vscode.window.onDidChangeActiveTextEditor(() => this.updateSubscription());
        this.workspaceFoldersSubscription = vscode.workspace.onDidChangeWorkspaceFolders(() => this.updateSubscription());
        this.updateSubscription();
    }
    getCurrentManager() {
        const workspacePath = getWorkspacePath();
        return workspacePath ? this.getManagerForWorkspace(workspacePath) : undefined;
    }
    updateSubscription() {
        const manager = this.getCurrentManager();
        if (manager === this.currentManager)
            return;
        this.disposeSubscription(this.progressSubscription, "progress");
        this.progressSubscription = undefined;
        this.currentManager = manager;
        if (!manager)
            return;
        this.progressSubscription = manager.onProgressUpdate(() => {
            if (manager === this.currentManager && manager === this.getCurrentManager()) {
                this.publishStatus(manager.getCurrentStatus());
            }
        });
        this.publishStatus(manager.getCurrentStatus());
    }
    publishStatus(status) {
        for (const provider of ClineProvider.getAllInstances()) {
            void this.publishStatusToProvider(provider, status);
        }
    }
    async publishStatusToProvider(provider, status) {
        try {
            const workspacePath = provider.workspacePath;
            if (workspacePath && workspacePath !== status.workspacePath)
                return;
            await provider.postMessageToWebview({ type: "indexingStatusUpdate", values: status });
        }
        catch (error) {
            console.error("[CodeIndexStatusManager] Failed to publish indexing status:", error);
        }
    }
    disposeSubscription(subscription, name) {
        try {
            subscription?.dispose();
        }
        catch (error) {
            console.error(`[CodeIndexStatusManager] Failed to dispose ${name} subscription:`, error);
        }
    }
    dispose() {
        const editorSubscription = this.editorSubscription;
        const workspaceFoldersSubscription = this.workspaceFoldersSubscription;
        const progressSubscription = this.progressSubscription;
        this.currentManager = undefined;
        this.editorSubscription = undefined;
        this.workspaceFoldersSubscription = undefined;
        this.progressSubscription = undefined;
        this.disposeSubscription(editorSubscription, "active editor");
        this.disposeSubscription(workspaceFoldersSubscription, "workspace folders");
        this.disposeSubscription(progressSubscription, "progress");
    }
}
//# sourceMappingURL=code-index-status-manager.js.map