import { CodeIndexManager } from "./manager";
import { CodeIndexStateManager } from "./state-manager";
import { WorkspaceIndexingEnablementManager } from "./workspace-indexing-enablement-manager";
/** Owns code-index services for one workspace; initialization remains with existing callers. */
export class CodeIndexWorkspaceScope {
    workspacePath;
    folderUri;
    context;
    _codeIndexManager;
    _stateManager;
    _workspaceIndexingEnablementManager;
    _isInitialized = false;
    constructor(workspacePath, folderUri, context) {
        this.workspacePath = workspacePath;
        this.folderUri = folderUri;
        this.context = context;
    }
    get codeIndexManager() {
        return this.ensureInitialized(this._codeIndexManager);
    }
    get workspaceIndexingEnablementManager() {
        return this.ensureInitialized(this._workspaceIndexingEnablementManager);
    }
    ensureInitialized(value) {
        if (!this._isInitialized || value === undefined) {
            throw new Error("Code index workspace scope is not initialized");
        }
        return value;
    }
    /** Creates the manager without loading configuration or starting indexing. */
    init() {
        if (this._isInitialized) {
            throw new Error("Code index workspace scope is already initialized");
        }
        this._stateManager = new CodeIndexStateManager();
        this._codeIndexManager = new CodeIndexManager(this.workspacePath, this.folderUri, this.context, this._stateManager);
        this._workspaceIndexingEnablementManager = new WorkspaceIndexingEnablementManager(this._codeIndexManager);
        this._isInitialized = true;
    }
    dispose() {
        const manager = this._codeIndexManager;
        this._codeIndexManager = undefined;
        this._workspaceIndexingEnablementManager = undefined;
        this._stateManager = undefined;
        this._isInitialized = false;
        manager?.dispose();
    }
}
//# sourceMappingURL=code-index-workspace-scope.js.map