import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, afterEach } from "vitest";
import { ProjectMemoryService, redactSensitiveMemoryText } from "../ProjectMemoryService";
describe("ProjectMemoryService", () => {
    const tempDirs = [];
    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => { });
        }
    });
    it("redacts API tokens, GitHub PATs, and key=value secrets", () => {
        const input = "Use key sk-1234567890abcdefghij and token=mySuperSecret123 or ghp_abcdefghijklmnopqrstuvwxyz1234";
        const redacted = redactSensitiveMemoryText(input);
        expect(redacted).not.toContain("sk-1234567890abcdefghij");
        expect(redacted).not.toContain("mySuperSecret123");
        expect(redacted).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234");
        expect(redacted).toContain("[REDACTED");
    });
    it("persists, deduplicates, formats, and deletes workspace memories inside globalStoragePath", async () => {
        const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-mem-test-"));
        tempDirs.push(storageDir);
        const workspace = "/tmp/fake-workspace";
        const saved = await ProjectMemoryService.saveEntry({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            category: "command",
            content: "Run vitest via cd src && npx vitest run",
        });
        expect(saved.redacted).toBe(false);
        expect(saved.total).toBe(1);
        // Deduplicate identical normalized content
        const savedDup = await ProjectMemoryService.saveEntry({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            category: "command",
            content: "Run   vitest via cd src && npx vitest run",
        });
        expect(savedDup.total).toBe(1);
        const section = await ProjectMemoryService.formatPromptSection(storageDir, workspace);
        expect(section).toContain("PROJECT AUTO-MEMORY");
        expect(section).toContain(saved.entry.id);
        expect(section).toContain("(command)");
        const removed = await ProjectMemoryService.deleteEntry({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            idOrContent: saved.entry.id,
        });
        expect(removed).toEqual({ removed: true, total: 0 });
        expect(await ProjectMemoryService.formatPromptSection(storageDir, workspace)).toBeUndefined();
    });
    it("captures verified test commands and explicit remember cues passively without storing secrets", async () => {
        const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-mem-passive-"));
        tempDirs.push(storageDir);
        const workspace = "/tmp/fake-workspace-2";
        await ProjectMemoryService.maybeCaptureCommandMemory({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            command: "pnpm test",
        });
        await ProjectMemoryService.maybeCaptureCommandMemory({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            command: "ls -la",
        });
        await ProjectMemoryService.maybeCaptureUserCue({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            text: "Запомни: всегда используй strict mode и sk-abcdefghijklmnop12345",
        });
        const entries = await ProjectMemoryService.readEntries(storageDir, workspace);
        expect(entries).toHaveLength(2);
        expect(entries.some((e) => e.category === "command" && e.content.includes("pnpm test"))).toBe(true);
        const cue = entries.find((e) => e.category === "user_preference");
        expect(cue?.content).toContain("strict mode");
        expect(cue?.content).not.toContain("sk-abcdefghijklmnop12345");
    });
    it("serializes concurrent saveEntry calls without losing updates", async () => {
        const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-mem-lock-"));
        tempDirs.push(storageDir);
        const workspace = "/tmp/fake-workspace-lock";
        await Promise.all(Array.from({ length: 6 }, (_, i) => ProjectMemoryService.saveEntry({
            globalStoragePath: storageDir,
            workspaceCwd: workspace,
            category: "architecture",
            content: `Concurrent invariant #${i + 1}`,
        })));
        const entries = await ProjectMemoryService.readEntries(storageDir, workspace);
        expect(entries).toHaveLength(6);
    });
});
//# sourceMappingURL=ProjectMemoryService.spec.js.map