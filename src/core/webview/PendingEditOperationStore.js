export class PendingEditOperationStore {
    timeoutMs;
    log;
    operations = new Map();
    constructor(timeoutMs, log) {
        this.timeoutMs = timeoutMs;
        this.log = log;
    }
    /** Returns an opaque owner token; pass it to `clear` to remove only this entry. */
    set(operationId, editData) {
        this.clear(operationId);
        const timeoutId = setTimeout(() => {
            this.clear(operationId);
            this.log(`[PendingEditOperationStore.set] Automatically cleared stale pending operation: ${operationId}`);
        }, this.timeoutMs);
        const operation = {
            ...editData,
            images: editData.images ? [...editData.images] : undefined,
            timeoutId,
            createdAt: Date.now(),
        };
        this.operations.set(operationId, operation);
        this.log(`[PendingEditOperationStore.set] Set pending operation: ${operationId}`);
        return operation;
    }
    get(operationId) {
        const operation = this.operations.get(operationId);
        if (!operation) {
            return undefined;
        }
        return {
            messageTs: operation.messageTs,
            editedContent: operation.editedContent,
            images: operation.images ? [...operation.images] : undefined,
            messageIndex: operation.messageIndex,
            apiConversationHistoryIndex: operation.apiConversationHistoryIndex,
        };
    }
    clear(operationId, owner) {
        const operation = this.operations.get(operationId);
        if (!operation || (owner !== undefined && operation !== owner)) {
            return false;
        }
        clearTimeout(operation.timeoutId);
        this.operations.delete(operationId);
        this.log(`[PendingEditOperationStore.clear] Cleared pending operation: ${operationId}`);
        return true;
    }
    clearAll() {
        for (const operation of this.operations.values()) {
            clearTimeout(operation.timeoutId);
        }
        this.operations.clear();
        this.log("[PendingEditOperationStore.clearAll] Cleared all pending operations");
    }
}
//# sourceMappingURL=PendingEditOperationStore.js.map