import { describe, it, expect, afterEach } from "vitest";
import { BackgroundCommandManager } from "../BackgroundCommandManager";
import { parseLifecycleHooksConfig, runLifecycleHooks } from "../../hooks/HooksManager";
describe("BackgroundCommandManager & HooksManager", () => {
    const testTaskId = "bg-test-task";
    afterEach(() => {
        BackgroundCommandManager.getInstance().stopAllForTask(testTaskId);
    });
    it("starts, reads incremental output, and stops a background process cleanly", async () => {
        const mgr = BackgroundCommandManager.getInstance();
        const started = mgr.start({
            taskId: testTaskId,
            command: `node -e "console.log('hello-bg'); setInterval(() => {}, 1000)"`,
            cwd: process.cwd(),
        });
        expect(started.id).toMatch(/^bg-/);
        let output = "";
        for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 40));
            const snap = mgr.readOutput(testTaskId, started.id);
            output = snap.output;
            if (output.includes("hello-bg"))
                break;
        }
        expect(output).toContain("hello-bg");
        const stopped = mgr.stop(testTaskId, started.id);
        expect(stopped.status).toBe("stopped");
    });
    it("validates hook commands via allowlist and skips unapproved hooks", async () => {
        const cfg = parseLifecycleHooksConfig(JSON.stringify({
            afterFileEdit: ["echo formatted", "rm -rf /"],
        }));
        expect(cfg.afterFileEdit).toEqual(["echo formatted", "rm -rf /"]);
        const results = await runLifecycleHooks({
            event: "afterFileEdit",
            cwd: process.cwd(),
            state: {
                autoApprovalEnabled: true,
                alwaysAllowExecute: true,
                allowedCommands: ["echo"],
                deniedCommands: ["rm"],
                lifecycleHooksJson: JSON.stringify({
                    afterFileEdit: ["echo hook-ran", "rm -rf /"],
                }),
            },
        });
        expect(results).toHaveLength(2);
        expect(results[0]).toMatchObject({ ran: true, ok: true, output: "hook-ran" });
        expect(results[1].ran).toBe(false);
        expect(results[1].output).toMatch(/Skipped/i);
    });
});
//# sourceMappingURL=BackgroundAndHooks.spec.js.map