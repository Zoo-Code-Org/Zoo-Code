import * as fs from "fs/promises";
import { baseState, readFileAsk } from "./fixtures";
import { matcherForPlatform } from "./matcherForPlatform";
vi.mock("fs/promises", async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, realpath: vi.fn() };
});
const approvalRoutes = [
    { name: "read allowlist", tool: "readFile", setting: "allowedReadFiles" },
    { name: "write allowlist granting reads", tool: "readFile", setting: "allowedWriteFiles" },
    { name: "write allowlist", tool: "newFileCreated", setting: "allowedWriteFiles" },
];
const ROOTED_EXCLUSIONS = [
    "!/**/.env",
    "!///**/.env",
    "!////**/.env",
    "!\\**\\.env",
    "!\\\\\\**\\.env",
    "!\\\\\\\\**\\.env",
];
async function approval(tool, path, cwd, state, isProtected = false) {
    const { checkAutoApproval } = await import("../index");
    const { text, fileTargets } = readFileAsk({ tool, path, isOutsideWorkspace: true }, cwd);
    return checkAutoApproval({
        state: { ...baseState, ...state },
        cwd,
        ask: "tool",
        text,
        fileTargets: tool === "readFile" ? fileTargets : undefined,
        isProtected,
    });
}
describe("Windows rooted approval rules", () => {
    matcherForPlatform("win32");
    beforeEach(() => {
        // An unresolved root keeps these checks on the lexical Windows paths.
        vi.mocked(fs.realpath).mockReset().mockRejectedValue(new Error("workspace unavailable"));
        vi.spyOn(console, "error").mockImplementation(() => { });
    });
    afterEach(() => vi.restoreAllMocks());
    describe.each(approvalRoutes)("$name", ({ tool, setting }) => {
        it.each(["///server/share/docs/**", "\\\\\\server\\share\\docs\\**"])("keeps the rooted pattern %s separate from an explicit UNC grant", async (pattern) => {
            const cwd = "C:/repo";
            const uncFile = "//server/share/docs/private.md";
            expect(await approval(tool, uncFile, cwd, { [setting]: [pattern] })).toEqual({ decision: "ask" });
            expect(await approval(tool, "C:/server/share/docs/private.md", cwd, { [setting]: [pattern] })).toEqual({
                decision: "approve",
            });
            expect(await approval(tool, uncFile, cwd, { [setting]: ["//server/share/docs/**"] })).toEqual({
                decision: "approve",
            });
            expect(await approval(tool, uncFile, cwd, { [setting]: ["//server/share/docs/**", `!${pattern}`] })).toEqual({ decision: "approve" });
        });
        it.each([undefined, "/ws", "//server/share/ws"].flatMap((cwd) => ROOTED_EXCLUSIONS.map((exclusion) => ({ cwd, exclusion }))))("applies ordered exclusion $exclusion when cwd is $cwd", async ({ cwd, exclusion }) => {
            const patterns = ["C:/**", exclusion];
            expect(await approval(tool, "C:/x/notes.md", cwd, { [setting]: patterns })).toEqual({
                decision: "approve",
            });
            expect(await approval(tool, "C:/x/.env", cwd, { [setting]: patterns })).toEqual({ decision: "ask" });
            expect(await approval(tool, "C:/x/.env", cwd, { [setting]: [exclusion, "C:/**"] })).toEqual({
                decision: "approve",
            });
            expect(await approval(tool, "C:/x/.env", cwd, { [setting]: [...patterns, "C:/x/.env"] })).toEqual({
                decision: "approve",
            });
        });
        it.each(ROOTED_EXCLUSIONS)("keeps exclusion %s on a known workspace drive", async (exclusion) => {
            const state = { [setting]: ["C:/**", "D:/**", exclusion] };
            expect(await approval(tool, "C:/x/.env", "D:/ws", state)).toEqual({ decision: "approve" });
            expect(await approval(tool, "D:/x/.env", "D:/ws", state)).toEqual({ decision: "ask" });
            expect(await approval(tool, "D:/x/notes.md", "D:/ws", state)).toEqual({ decision: "approve" });
        });
        it.each(["!//C/x/.env", "!\\\\C\\x\\.env"])("keeps explicit UNC exclusion %s on its share", async (exclusion) => {
            const state = { [setting]: ["C:/**", "//C/x/**", "//other/x/**", exclusion] };
            expect(await approval(tool, "C:/x/.env", undefined, state)).toEqual({ decision: "approve" });
            expect(await approval(tool, "//C/x/.env", undefined, state)).toEqual({ decision: "ask" });
            expect(await approval(tool, "//other/x/.env", undefined, state)).toEqual({ decision: "approve" });
        });
        it.each(["//server/sh[a]re/project", "\\\\server\\sh[a]re\\project"])("keeps the inferred UNC share literal for cwd %s", async (cwd) => {
            const ownFile = "//server/sh[a]re/project/docs/notes.md";
            const neighborFile = "//server/share/project/docs/notes.md";
            const rootedGrant = { [setting]: ["/project/docs/**"] };
            expect(await approval(tool, ownFile, cwd, rootedGrant)).toEqual({ decision: "approve" });
            expect(await approval(tool, neighborFile, cwd, rootedGrant)).toEqual({ decision: "ask" });
            const patterns = ["//server/**", "!/project/docs/.env"];
            expect(await approval(tool, "//server/sh[a]re/project/docs/.env", cwd, { [setting]: patterns })).toEqual({ decision: "ask" });
            expect(await approval(tool, "//server/share/project/docs/.env", cwd, { [setting]: patterns })).toEqual({
                decision: "approve",
            });
            expect(await approval(tool, "//server/sh[a]re/project/docs/.env", cwd, {
                [setting]: [...patterns, "/project/docs/.env"],
            })).toEqual({ decision: "approve" });
        });
    });
    it.each(["allowedReadFiles", "allowedWriteFiles"])("keeps UNC parent traversal within the share when %s grants reads", async (setting) => {
        const cwd = "//server/share/../project";
        const file = "//server/share/project/docs/private.md";
        vi.mocked(fs.realpath).mockResolvedValue("//server/share/project");
        expect(await approval("readFile", file, cwd, { [setting]: ["//server/project/docs/**"] })).toEqual({
            decision: "ask",
        });
        expect(await approval("readFile", file, cwd, { [setting]: ["//server/share/project/docs/**"] })).toEqual({
            decision: "approve",
        });
        expect(await approval("readFile", file, cwd, {
            [setting]: ["//server/share/project/docs/**", "!//server/share/project/docs/private.md"],
        })).toEqual({ decision: "ask" });
    });
    it.each(ROOTED_EXCLUSIONS)("applies exclusion %s to reads through the verified drive alias", async (exclusion) => {
        const cwd = "//server/sh[a]re/project";
        vi.mocked(fs.realpath).mockResolvedValue("D:/storage/project");
        const patterns = ["/project/docs/**", exclusion.replace("**", "D/storage/**")];
        expect(await approval("readFile", "D:/storage/project/docs/notes.md", cwd, { allowedReadFiles: patterns })).toEqual({
            decision: "approve",
        });
        expect(await approval("readFile", "D:/storage/project/docs/.env", cwd, { allowedReadFiles: patterns })).toEqual({
            decision: "ask",
        });
        expect(await approval("readFile", "D:/storage/project/docs/.env", cwd, {
            allowedReadFiles: [...patterns, "/project/docs/.env"],
        })).toEqual({ decision: "approve" });
    });
    it.each(["allowedReadFiles", "allowedWriteFiles"])("does not let an exclusion in %s cancel the other list's read grant", async (excludedSetting) => {
        const state = { allowedReadFiles: ["C:/**"], allowedWriteFiles: ["C:/**"] };
        state[excludedSetting] = ["C:/**", "!/**/.env"];
        expect(await approval("readFile", "C:/x/.env", "//server/share/ws", state)).toEqual({
            decision: "approve",
        });
        expect(await approval("readFile", "C:/x/.env", "//server/share/ws", {
            allowedReadFiles: ["C:/**", "!/**/.env"],
            allowedWriteFiles: ["C:/**", "!/**/.env"],
        })).toEqual({ decision: "ask" });
    });
    it("requires protected-write permission even when a rooted UNC grant matches", async () => {
        const cwd = "//server/sh[a]re/project";
        const path = "//server/sh[a]re/project/AGENTS.md";
        const state = { allowedWriteFiles: ["/project/*.md"] };
        expect(await approval("newFileCreated", path, cwd, state, true)).toEqual({ decision: "ask" });
        expect(await approval("newFileCreated", path, cwd, { ...state, alwaysAllowWriteProtected: true }, true)).toEqual({ decision: "approve" });
    });
});
//# sourceMappingURL=windowsRootedApproval.spec.js.map