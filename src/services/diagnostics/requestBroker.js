import { randomUUID } from "crypto";
export class DiagnosticsRequestBroker {
    pending = new Map();
    request(send, timeoutMs) {
        const requestId = randomUUID();
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                this.pending.delete(requestId);
                resolve(undefined);
            }, timeoutMs);
            this.pending.set(requestId, { resolve, timeout });
            void send(requestId).catch(() => {
                clearTimeout(timeout);
                this.pending.delete(requestId);
                resolve(undefined);
            });
        });
    }
    resolve(requestId, snapshot) {
        const pending = this.pending.get(requestId);
        if (!pending)
            return false;
        clearTimeout(pending.timeout);
        this.pending.delete(requestId);
        pending.resolve(snapshot);
        return true;
    }
    dispose() {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timeout);
            pending.resolve(undefined);
        }
        this.pending.clear();
    }
}
//# sourceMappingURL=requestBroker.js.map