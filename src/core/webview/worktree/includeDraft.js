import * as vscode from "vscode";
/** Open an unbound draft. Only the user can choose a destination through Save As. */
export async function openWorktreeIncludeDraft(content) {
    // This language has a file name and no extension, so Save As suggests .worktreeinclude.
    const document = await vscode.workspace.openTextDocument({ content, language: "worktreeinclude" });
    await vscode.window.showTextDocument(document, { preview: false });
}
//# sourceMappingURL=includeDraft.js.map