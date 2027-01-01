import * as vscode from "vscode"

export function getResultsDir(): string {
	const resultsDir = process.env.E2E_RESULTS_DIR
	if (!resultsDir) throw new Error("E2E_RESULTS_DIR is required")
	return resultsDir
}

export async function quitGracefully(): Promise<void> {
	await vscode.commands.executeCommand("workbench.action.quit")
}
