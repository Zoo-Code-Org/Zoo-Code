import * as vscode from "vscode";
import { makeTextDocument, makeTextEditor } from "../../../../test-utils/vscode";
import { openWorktreeIncludeDraft } from "../includeDraft";
vi.mock("vscode", () => ({ workspace: { openTextDocument: vi.fn() }, window: { showTextDocument: vi.fn() } }));
describe("openWorktreeIncludeDraft", () => {
    beforeEach(() => vi.resetAllMocks());
    it.each(["", "node_modules\n.env\ndist", "# patterns\n!keep\r\n"])("opens the exact patterns as an unbound draft: %j", async (content) => {
        const document = makeTextDocument({ getText: () => content, isUntitled: true });
        vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document);
        vi.mocked(vscode.window.showTextDocument).mockResolvedValue(makeTextEditor({ document }));
        await openWorktreeIncludeDraft(content);
        expect(vscode.workspace.openTextDocument).toHaveBeenCalledExactlyOnceWith({
            content,
            language: "worktreeinclude",
        });
        expect(vscode.window.showTextDocument).toHaveBeenCalledExactlyOnceWith(document, { preview: false });
        expect(document.save).not.toHaveBeenCalled();
    });
    it("reports document preparation errors without showing or saving a file", async () => {
        vi.mocked(vscode.workspace.openTextDocument).mockRejectedValue(new Error("open failed"));
        await expect(openWorktreeIncludeDraft("patterns")).rejects.toThrow("open failed");
        expect(vscode.window.showTextDocument).not.toHaveBeenCalled();
    });
    it("reports display errors instead of claiming the draft opened", async () => {
        const document = makeTextDocument({ isUntitled: true });
        vi.mocked(vscode.workspace.openTextDocument).mockResolvedValue(document);
        vi.mocked(vscode.window.showTextDocument).mockRejectedValue(new Error("display failed"));
        await expect(openWorktreeIncludeDraft("patterns")).rejects.toThrow("display failed");
        expect(document.save).not.toHaveBeenCalled();
    });
});
//# sourceMappingURL=includeDraft.spec.js.map