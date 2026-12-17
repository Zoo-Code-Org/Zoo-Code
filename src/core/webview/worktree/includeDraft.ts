import * as vscode from "vscode"

/** Open an unbound draft. Only the user can choose a destination through Save As. */
export async function openWorktreeIncludeDraft(content: string): Promise<void> {
	const document = await vscode.workspace.openTextDocument({ content, language: "ignore" })
	await vscode.window.showTextDocument(document, { preview: false })
}
