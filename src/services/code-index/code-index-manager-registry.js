import * as vscode from "vscode";
import { CodeIndexWorkspaceScope } from "./code-index-workspace-scope";
/** Owns workspace scopes while preserving the manager-facing API. */
export class CodeIndexManagerRegistry {
    static codeIndexWorkspaceScopes = new Map();
    static getOrCreate(context, workspacePath) {
        return this.getOrCreateScope(context, workspacePath)?.codeIndexManager;
    }
    /** Returns the complete, initialized service scope for the resolved workspace. */
    static getOrCreateScope(context, workspacePath) {
        const folder = this.resolveWorkspaceFolder(workspacePath);
        const resolvedPath = workspacePath || folder?.uri.fsPath;
        if (!resolvedPath) {
            return undefined;
        }
        const existing = this.codeIndexWorkspaceScopes.get(resolvedPath);
        if (existing) {
            return existing;
        }
        // Preserve real workspace URIs, including remote schemes and authorities.
        const folderUri = folder?.uri ?? vscode.Uri.file(resolvedPath);
        const codeIndexWorkspaceScope = new CodeIndexWorkspaceScope(resolvedPath, folderUri, context);
        codeIndexWorkspaceScope.init();
        this.codeIndexWorkspaceScopes.set(resolvedPath, codeIndexWorkspaceScope);
        return codeIndexWorkspaceScope;
    }
    static getAllInstances() {
        return Array.from(this.codeIndexWorkspaceScopes.values(), (scope) => scope.codeIndexManager);
    }
    static disposeAll() {
        for (const [workspacePath, codeIndexWorkspaceScope] of this.codeIndexWorkspaceScopes) {
            try {
                codeIndexWorkspaceScope.dispose();
            }
            catch (error) {
                console.error(`[CodeIndexManagerRegistry] Failed to dispose workspace scope for ${workspacePath}:`, error);
            }
        }
        this.codeIndexWorkspaceScopes.clear();
    }
    static resolveWorkspaceFolder(workspacePath) {
        if (workspacePath) {
            return vscode.workspace.workspaceFolders?.find((folder) => folder.uri.fsPath === workspacePath);
        }
        const activeEditor = vscode.window.activeTextEditor;
        if (activeEditor) {
            const folder = vscode.workspace.getWorkspaceFolder(activeEditor.document.uri);
            if (folder) {
                return folder;
            }
        }
        return vscode.workspace.workspaceFolders?.[0];
    }
}
//# sourceMappingURL=code-index-manager-registry.js.map