import nock from "nock";
import { vi } from "vitest";
export function clearAllMocks() {
    vi.clearAllMocks();
}
export function restoreGlobals() {
    vi.restoreAllMocks();
}
export function deleteGlobalFetch() {
    Reflect.deleteProperty(globalThis, "fetch");
}
export function resetNock() {
    nock.cleanAll();
    nock.abortPendingRequests();
}
//# sourceMappingURL=reset.js.map