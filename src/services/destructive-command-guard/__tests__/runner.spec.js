import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { spawn } from "child_process";
import { DCG_MAX_OUTPUT_BYTES } from "../constants";
import { runDcg } from "../runner";
vi.mock("child_process", () => ({ spawn: vi.fn() }));
const mockSpawn = vi.mocked(spawn);
const useChild = (child) => {
    // runDcg uses only the event, stream, and kill subset supplied by this test double.
    mockSpawn.mockReturnValue(child);
};
function createChild() {
    return Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
    });
}
function emitResult(child, payload, code) {
    child.stdout.write(JSON.stringify(payload));
    child.emit("close", code, null);
}
describe("runDcg", () => {
    let warnSpy;
    beforeEach(() => {
        vi.useRealTimers();
        mockSpawn.mockReset();
        warnSpy = vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.useRealTimers();
        warnSpy.mockRestore();
    });
    it.each([
        [{ schema_version: 1, decision: "allow" }, 0, { decision: "allow" }],
        [
            { schema_version: 2, decision: "deny", reason: "unsafe", rule_id: "delete" },
            1,
            { decision: "deny", reason: "unsafe", ruleId: "delete" },
        ],
        [
            { schema_version: 2, decision: "deny", pack_id: "core", pattern_name: "delete" },
            1,
            { decision: "deny", ruleId: "core:delete" },
        ],
    ])("accepts valid DCG result %#", async (payload, code, expected) => {
        const child = createChild();
        useChild(child);
        const result = runDcg("/dcg", "echo test", "/workspace");
        emitResult(child, payload, code);
        await expect(result).resolves.toEqual(expected);
        expect(mockSpawn).toHaveBeenCalledWith("/dcg", expect.any(Array), expect.objectContaining({ cwd: "/workspace" }));
        if (expected.decision === "deny") {
            const reason = "reason" in expected ? expected.reason : undefined;
            expect(warnSpy).toHaveBeenCalledWith("[DCG] Command denied", reason ?? "No reason provided");
        }
    });
    it("passes only the environment variables DCG requires", async () => {
        const child = createChild();
        useChild(child);
        const originalToken = process.env.GITHUB_TOKEN;
        const originalTmpdir = process.env.TMPDIR;
        process.env.GITHUB_TOKEN = "secret";
        process.env.TMPDIR = "/sandbox/tmp";
        try {
            const result = runDcg("/dcg", "echo test", "/workspace");
            emitResult(child, { schema_version: 1, decision: "allow" }, 0);
            await result;
            const options = mockSpawn.mock.calls[0][2];
            expect(options?.env).toMatchObject({ NO_COLOR: "1", TMPDIR: "/sandbox/tmp" });
            expect(options?.env).not.toHaveProperty("GITHUB_TOKEN");
        }
        finally {
            if (originalToken === undefined)
                delete process.env.GITHUB_TOKEN;
            else
                process.env.GITHUB_TOKEN = originalToken;
            if (originalTmpdir === undefined)
                delete process.env.TMPDIR;
            else
                process.env.TMPDIR = originalTmpdir;
        }
    });
    it.each([
        ["not json", 0, "DCG returned invalid JSON"],
        [JSON.stringify({ schema_version: 3, decision: "allow" }), 0, "DCG returned an unsupported response schema"],
        [JSON.stringify({ schema_version: 1, decision: "deny" }), 0, "DCG decision did not match its exit status"],
    ])("rejects invalid output %#", async (output, code, message) => {
        const child = createChild();
        useChild(child);
        const result = runDcg("/dcg", "echo test", "/workspace");
        child.stdout.write(output);
        child.emit("close", code, null);
        await expect(result).rejects.toThrow(message);
        expect(warnSpy).toHaveBeenCalledWith("[DCG]", message);
    });
    it("rejects non-DCG exit statuses with stderr", async () => {
        const child = createChild();
        useChild(child);
        const result = runDcg("/dcg", "echo test", "/workspace");
        child.stderr.write("failure details");
        child.emit("close", 2, null);
        await expect(result).rejects.toThrow("DCG evaluation failed: failure details");
        expect(warnSpy).toHaveBeenCalledWith("[DCG]", "DCG evaluation failed: failure details");
    });
    it("rejects process startup errors", async () => {
        const child = createChild();
        useChild(child);
        const result = runDcg("/dcg", "echo test", "/workspace");
        child.emit("error", new Error("ENOENT"));
        const message = "Unable to start DCG executable '/dcg' in working directory '/workspace': ENOENT";
        await expect(result).rejects.toThrow(message);
        expect(warnSpy).toHaveBeenCalledWith("[DCG]", message);
    });
    it("rejects excessive output and kills the process", async () => {
        const child = createChild();
        useChild(child);
        const result = runDcg("/dcg", "echo test", "/workspace");
        child.stdout.write(Buffer.alloc(DCG_MAX_OUTPUT_BYTES + 1));
        await expect(result).rejects.toThrow("DCG produced too much output");
        expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    });
    it("times out and kills the process", async () => {
        vi.useFakeTimers();
        const child = createChild();
        useChild(child);
        const result = runDcg("/dcg", "echo test", "/workspace");
        const rejection = expect(result).rejects.toThrow("DCG evaluation timed out");
        await vi.runAllTimersAsync();
        await rejection;
        expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    });
});
//# sourceMappingURL=runner.spec.js.map