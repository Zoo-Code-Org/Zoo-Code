import * as os from "os";
import * as path from "path";
import * as fs from "fs/promises";
import * as vscode from "vscode";
import { PendingChangesManager, acceptHunkInContent, computePendingPatch, getMinimalEditSpan, rejectHunkInContent, } from "../PendingChangesManager";
describe("PendingChangesManager", () => {
    let tempDir;
    beforeEach(async () => {
        PendingChangesManager.resetInstance();
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pending-changes-test-"));
    });
    afterEach(async () => {
        PendingChangesManager.resetInstance();
        await fs.rm(tempDir, { recursive: true, force: true });
    });
    describe("pure hunk helpers", () => {
        it("accepts and rejects individual hunks independently", () => {
            const base = "line1\nline2\nline3\nline4\nline5\n";
            const curr = "line1\nline2_ai\nextra\nline3\nline4\nline5_ai\n";
            const initial = computePendingPatch(base, curr);
            expect(initial.hunks).toHaveLength(2);
            expect(initial.added).toBe(3);
            expect(initial.removed).toBe(2);
            const nextBase = acceptHunkInContent(base, curr, 0);
            expect(nextBase).toBe("line1\nline2_ai\nextra\nline3\nline4\nline5\n");
            const afterAccept = computePendingPatch(nextBase, curr);
            expect(afterAccept.hunks).toHaveLength(1);
            expect(afterAccept.added).toBe(1);
            expect(afterAccept.removed).toBe(1);
            const nextCurr = rejectHunkInContent(nextBase, curr, 0);
            expect(nextCurr).toBe(nextBase);
        });
        it("computes minimal edit span", () => {
            expect(getMinimalEditSpan("abc", "abc")).toBeNull();
            expect(getMinimalEditSpan("hello world!", "hello brave world!")).toEqual({
                start: 6,
                end: 6,
                replacement: "brave ",
            });
        });
    });
    describe("manager lifecycle and file operations", () => {
        it("preserves original baseline across consecutive AI edits", async () => {
            const filePath = path.join(tempDir, "sample.ts");
            const baseline = "const a = 1\nconst b = 2\n";
            const firstEdit = "const a = 10\nconst b = 2\n";
            const secondEdit = "const a = 10\nconst b = 20\n";
            await fs.writeFile(filePath, secondEdit, "utf8");
            const manager = PendingChangesManager.getInstance();
            manager.recordChange({
                absolutePath: filePath,
                relPath: "sample.ts",
                baselineContent: baseline,
                currentContent: firstEdit,
                isNewFile: false,
            });
            manager.recordChange({
                absolutePath: filePath,
                relPath: "sample.ts",
                baselineContent: firstEdit,
                currentContent: secondEdit,
                isNewFile: false,
            });
            const summaries = manager.getSummaries();
            expect(summaries).toHaveLength(1);
            expect(summaries[0]).toMatchObject({
                path: "sample.ts",
                added: 2,
                removed: 2,
                hunkCount: 1,
                isNewFile: false,
            });
        });
        it("provides Accept and Reject CodeLens commands for each hunk", () => {
            const filePath = path.join(tempDir, "lens.ts");
            const manager = PendingChangesManager.getInstance();
            const base = "top\nkeep1\nkeep2\nbottom\n";
            const curr = "top_ai\nkeep1\nkeep2\nbottom_ai\n";
            manager.recordChange({
                absolutePath: filePath,
                relPath: "lens.ts",
                baselineContent: base,
                currentContent: curr,
                isNewFile: false,
            });
            const lines = curr.split("\n");
            const mockDoc = {
                uri: vscode.Uri.file(filePath),
                lineCount: lines.length,
                getText: () => curr,
            };
            const lenses = manager.provideCodeLenses(mockDoc);
            expect(lenses).toHaveLength(4);
            expect(lenses[0].command?.command).toBe("zoo-code.acceptPendingHunk");
            expect(lenses[1].command?.command).toBe("zoo-code.rejectPendingHunk");
        });
        it("accepts and rejects hunks and files on disk", async () => {
            const modifiedPath = path.join(tempDir, "mod.ts");
            const createdPath = path.join(tempDir, "created.ts");
            const modBase = "a\nb\nc\nd\ne\n";
            const modCurr = "a_ai\nb\nc\nd\ne_ai\n";
            await fs.writeFile(modifiedPath, modCurr, "utf8");
            await fs.writeFile(createdPath, "export const x = 1\n", "utf8");
            const manager = PendingChangesManager.getInstance();
            manager.recordChange({
                absolutePath: modifiedPath,
                relPath: "mod.ts",
                baselineContent: modBase,
                currentContent: modCurr,
                isNewFile: false,
            });
            manager.recordChange({
                absolutePath: createdPath,
                relPath: "created.ts",
                baselineContent: "",
                currentContent: "export const x = 1\n",
                isNewFile: true,
            });
            expect(await manager.acceptHunk(modifiedPath, 0)).toBe(true);
            expect(manager.getSummaries().find((s) => s.path === "mod.ts")?.hunkCount).toBe(1);
            expect(await manager.rejectHunk(modifiedPath, 0)).toBe(true);
            expect(manager.getSummaries().find((s) => s.path === "mod.ts")).toBeUndefined();
            expect(await fs.readFile(modifiedPath, "utf8")).toBe("a_ai\nb\nc\nd\ne\n");
            expect(await manager.rejectFile(createdPath)).toBe(true);
            await expect(fs.access(createdPath)).rejects.toThrow();
            expect(manager.getSummaries()).toHaveLength(0);
        });
    });
    describe("task scoping", () => {
        const track = (manager, filePath, taskId, current) => {
            manager.recordChange({
                absolutePath: filePath,
                relPath: path.basename(filePath),
                baselineContent: "base\n",
                currentContent: current,
                isNewFile: false,
                taskId,
            });
        };
        it("returns only the requested task's files and everything when no task is given", () => {
            const manager = PendingChangesManager.getInstance();
            const a = path.join(tempDir, "a.ts");
            const b = path.join(tempDir, "b.ts");
            track(manager, a, "task-a", "base\na\n");
            track(manager, b, "task-b", "base\nb\n");
            expect(manager.getSummaries("task-a").map((s) => s.path)).toEqual(["a.ts"]);
            expect(manager.getSummaries("task-b").map((s) => s.path)).toEqual(["b.ts"]);
            expect(manager
                .getSummaries()
                .map((s) => s.path)
                .sort()).toEqual(["a.ts", "b.ts"]);
            expect(manager.getSummaries("task-a")[0].taskId).toBe("task-a");
        });
        it("acceptAll and rejectAll only touch the given task", async () => {
            const manager = PendingChangesManager.getInstance();
            const a = path.join(tempDir, "a.ts");
            const b = path.join(tempDir, "b.ts");
            await fs.writeFile(a, "base\na\n", "utf8");
            await fs.writeFile(b, "base\nb\n", "utf8");
            track(manager, a, "task-a", "base\na\n");
            track(manager, b, "task-b", "base\nb\n");
            manager.acceptAll("task-a");
            expect(manager.getSummaries("task-a")).toHaveLength(0);
            expect(manager.getSummaries("task-b")).toHaveLength(1);
            await manager.rejectAll("task-b");
            expect(manager.getSummaries()).toHaveLength(0);
            // Revert restored the baseline of b, which acceptAll never touched.
            expect(await fs.readFile(b, "utf8")).toBe("base\n");
        });
        it("deleteFile removes the file from disk and stops tracking it", async () => {
            const manager = PendingChangesManager.getInstance();
            const created = path.join(tempDir, "created.ts");
            await fs.writeFile(created, "new\n", "utf8");
            manager.recordChange({
                absolutePath: created,
                relPath: "created.ts",
                baselineContent: "",
                currentContent: "new\n",
                isNewFile: true,
                taskId: "task-a",
            });
            expect(manager.getSummaries("task-a")).toHaveLength(1);
            expect(await manager.deleteFile(created)).toBe(true);
            await expect(fs.access(created)).rejects.toThrow();
            expect(manager.getSummaries()).toHaveLength(0);
        });
        it("does not keep an auto-approved edit pending and clears a prior pending entry for the file", () => {
            const filePath = path.join(tempDir, "auto.ts");
            const manager = PendingChangesManager.getInstance();
            manager.recordChange({
                absolutePath: filePath,
                relPath: "auto.ts",
                baselineContent: "const a = 1\\n",
                currentContent: "const a = 2\\n",
                isNewFile: false,
                taskId: "task-a",
            });
            expect(manager.getSummaries("task-a")).toHaveLength(1);
            manager.recordChange({
                absolutePath: filePath,
                relPath: "auto.ts",
                baselineContent: "const a = 2\\n",
                currentContent: "const a = 3\\n",
                isNewFile: false,
                taskId: "task-a",
                autoApproved: true,
            });
            expect(manager.getSummaries("task-a")).toHaveLength(0);
        });
        it("rejectAll with a timestamp reverts only edits recorded after it", async () => {
            const earlyPath = path.join(tempDir, "early.ts");
            const latePath = path.join(tempDir, "late.ts");
            await fs.writeFile(earlyPath, "const early = 2\\n", "utf8");
            await fs.writeFile(latePath, "const late = 2\\n", "utf8");
            const manager = PendingChangesManager.getInstance();
            manager.recordChange({
                absolutePath: earlyPath,
                relPath: "early.ts",
                baselineContent: "const early = 1\\n",
                currentContent: "const early = 2\\n",
                isNewFile: false,
                taskId: "task-a",
                recordedAt: 1000,
            });
            manager.recordChange({
                absolutePath: latePath,
                relPath: "late.ts",
                baselineContent: "const late = 1\\n",
                currentContent: "const late = 2\\n",
                isNewFile: false,
                taskId: "task-a",
                recordedAt: 2000,
            });
            await manager.rejectAll("task-a", 1500);
            expect(await fs.readFile(earlyPath, "utf8")).toBe("const early = 2\\n");
            expect(await fs.readFile(latePath, "utf8")).toBe("const late = 1\\n");
            expect(manager.getSummaries("task-a").map((item) => item.path)).toEqual(["early.ts"]);
        });
        it("reassigns ownership to the task that writes last", () => {
            const manager = PendingChangesManager.getInstance();
            const shared = path.join(tempDir, "shared.ts");
            track(manager, shared, "task-a", "base\nfirst\n");
            track(manager, shared, "task-b", "base\nsecond\n");
            expect(manager.getSummaries("task-a")).toHaveLength(0);
            expect(manager.getSummaries("task-b")).toHaveLength(1);
        });
    });
});
//# sourceMappingURL=PendingChangesManager.spec.js.map