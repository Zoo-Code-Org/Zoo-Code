import * as lockfile from "proper-lockfile";
import { acquireResolvedFileLock, LOCK_STALE_MS, withFileLock } from "../fileLock";
vi.mock("proper-lockfile", () => ({ lock: vi.fn() }));
describe("file lock protocol", () => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(() => vi.restoreAllMocks());
    it("allows recovery to outwait staleness with bounded constant retries", async () => {
        vi.mocked(lockfile.lock).mockResolvedValue(async () => { });
        await acquireResolvedFileLock("/tmp/history.json", { waitForStaleLock: true });
        expect(lockfile.lock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
            stale: LOCK_STALE_MS,
            update: 10000,
            realpath: false,
            retries: { retries: 35, factor: 1, minTimeout: 1000, maxTimeout: 1000 },
        }));
    });
    it("releases the lock when the operation fails", async () => {
        const release = vi.fn(async () => { });
        vi.mocked(lockfile.lock).mockResolvedValue(release);
        const error = new Error("operation failed");
        await expect(withFileLock("history.json", async () => {
            throw error;
        })).rejects.toBe(error);
        expect(release).toHaveBeenCalledOnce();
    });
    // Contract: the operation outcome survives cleanup, and one acquired lock is released once.
    it.each([false, true].flatMap((operationFails) => [false, true].map((releaseFails) => ({ operationFails, releaseFails }))))("preserves the outcome, operation fails $operationFails, release fails $releaseFails", async ({ operationFails, releaseFails }) => {
        const operationError = new Error("operation failed");
        const releaseError = new Error("release failed");
        const report = vi.spyOn(console, "error").mockImplementation(() => { });
        const release = vi.fn(async () => {
            if (releaseFails)
                throw releaseError;
        });
        vi.mocked(lockfile.lock).mockResolvedValue(release);
        const pending = withFileLock("history.json", async (lockedPath) => {
            expect(lockedPath).toBe(vi.mocked(lockfile.lock).mock.calls[0][0]);
            if (operationFails)
                throw operationError;
            return 42;
        });
        if (operationFails)
            await expect(pending).rejects.toBe(operationError);
        else
            await expect(pending).resolves.toBe(42);
        expect(release).toHaveBeenCalledOnce();
        expect(report).toHaveBeenCalledTimes(releaseFails ? 1 : 0);
        if (releaseFails)
            expect(report).toHaveBeenCalledWith(expect.stringContaining("Failed to release lock"), releaseError);
    });
    it("does not run an operation when lock acquisition fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => { });
        const error = new Error("lock failed");
        vi.mocked(lockfile.lock).mockRejectedValueOnce(error);
        const operation = vi.fn(async () => 42);
        await expect(withFileLock("history.json", operation)).rejects.toBe(error);
        expect(operation).not.toHaveBeenCalled();
    });
    it("holds the lock while the callback is pending", async () => {
        const release = vi.fn(async () => { });
        vi.mocked(lockfile.lock).mockResolvedValue(release);
        let resume;
        const held = new Promise((resolve) => {
            resume = resolve;
        });
        const operation = vi.fn(async () => {
            await held;
            return 42;
        });
        const pending = withFileLock("history.json", operation);
        try {
            await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
            expect(release).not.toHaveBeenCalled();
        }
        finally {
            resume();
            await pending;
        }
        expect(release).toHaveBeenCalledOnce();
        await expect(pending).resolves.toBe(42);
    });
});
//# sourceMappingURL=fileLock.test.js.map