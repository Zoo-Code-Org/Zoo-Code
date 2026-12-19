import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { makeTextDocument, makeTextEditor } from "../../../../test-utils/vscode";
import i18next from "../../../../i18n/setup";
import translations from "../../../../i18n/locales/en/worktrees.json";
import { handleCreateWorktreeInclude, handleGetWorktreeIncludeStatus } from "../handlers";
import { worktreeIncludeService } from "@roo-code/core";
vi.mock("@roo-code/core", () => ({ worktreeService: {}, worktreeIncludeService: { getStatus: vi.fn() } }));
vi.mock("vscode", () => ({
    workspace: { openTextDocument: vi.fn() },
    window: { showTextDocument: vi.fn(), showInformationMessage: vi.fn(), showErrorMessage: vi.fn() },
}));
describe("handleCreateWorktreeInclude", () => {
    let cwd;
    const log = vi.fn();
    beforeEach(async () => {
        vi.resetAllMocks();
        i18next.addResourceBundle("en", "worktrees", translations);
        cwd = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-draft-handler-"));
        await fs.writeFile(path.join(cwd, ".gitignore"), "node_modules\n.env");
    });
    afterEach(async () => {
        await fs.rm(cwd, { recursive: true, force: true });
    });
    it("keeps the source directory when it changes while the editor opens", async () => {
        const document = makeTextDocument({ isUntitled: true, getText: () => "node_modules\n.env" });
        const editor = makeTextEditor({ document });
        vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document);
        let displayed;
        vi.mocked(vscode.window.showTextDocument).mockReturnValue(new Promise((resolve) => {
            displayed = resolve;
        }));
        const provider = { cwd, log };
        const pending = handleCreateWorktreeInclude(provider);
        await vi.waitFor(() => expect(vscode.window.showTextDocument).toHaveBeenCalled());
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        expect(vscode.workspace.openTextDocument).toHaveBeenCalledExactlyOnceWith({
            content: "node_modules\n.env",
            language: "worktreeinclude",
        });
        provider.cwd = path.join(cwd, "other-repository");
        displayed(editor);
        const result = await pending;
        expect(result.success).toBe(true);
        expect(result.message).toContain(path.join(cwd, ".worktreeinclude"));
        expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(result.message);
        expect(await fs.readFile(path.join(cwd, ".gitignore"), "utf8")).toBe("node_modules\n.env");
        await expect(fs.lstat(path.join(cwd, ".worktreeinclude"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(document.save).not.toHaveBeenCalled();
    });
    it.each(["read", "open", "display"])("reports %s failures and never writes a file", async (step) => {
        const document = makeTextDocument({ isUntitled: true });
        vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document);
        if (step === "read")
            await fs.rm(path.join(cwd, ".gitignore"));
        else if (step === "open")
            vi.mocked(vscode.workspace.openTextDocument).mockRejectedValue(new Error("cannot open"));
        else
            vi.mocked(vscode.window.showTextDocument).mockRejectedValue(new Error("cannot display"));
        const result = await handleCreateWorktreeInclude({ cwd, log });
        expect(result.success).toBe(false);
        expect(result.message).toContain(step === "read" ? "ENOENT" : `cannot ${step}`);
        expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(result.message);
        expect(log).toHaveBeenCalledWith(result.message);
        expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
        if (step !== "read")
            expect(await fs.readFile(path.join(cwd, ".gitignore"), "utf8")).toBe("node_modules\n.env");
        await expect(fs.lstat(path.join(cwd, ".worktreeinclude"))).rejects.toMatchObject({ code: "ENOENT" });
    });
    it("returns metadata-only status to the webview", async () => {
        const status = { exists: false, hasGitignore: true };
        vi.mocked(worktreeIncludeService.getStatus).mockResolvedValue(status);
        expect(await handleGetWorktreeIncludeStatus({ cwd })).toEqual(status);
        expect(worktreeIncludeService.getStatus).toHaveBeenCalledExactlyOnceWith(cwd, {
            includeGitignoreContent: false,
        });
    });
    it("opens an empty gitignore as an empty draft", async () => {
        await fs.writeFile(path.join(cwd, ".gitignore"), "");
        const document = makeTextDocument({ isUntitled: true });
        vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document);
        vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor({ document }));
        expect((await handleCreateWorktreeInclude({ cwd, log })).success).toBe(true);
        expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith({ content: "", language: "worktreeinclude" });
    });
});
//# sourceMappingURL=handlers.spec.js.map