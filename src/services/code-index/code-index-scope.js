import { CodeIndexManagerRegistry } from "./code-index-manager-registry";
import { CodeIndexStatusManager } from "./code-index-status-manager";
export class CodeIndexScope {
    context;
    statusManager;
    _isInitialized = false;
    constructor(context) {
        this.context = context;
    }
    init() {
        if (this._isInitialized) {
            throw new Error("Code index scope is already initialized");
        }
        const manager = new CodeIndexStatusManager((workspacePath) => CodeIndexManagerRegistry.getOrCreate(this.context, workspacePath));
        manager.init();
        this.statusManager = manager;
        this._isInitialized = true;
    }
    dispose() {
        const manager = this.statusManager;
        this.statusManager = undefined;
        this._isInitialized = false;
        manager?.dispose();
    }
}
//# sourceMappingURL=code-index-scope.js.map