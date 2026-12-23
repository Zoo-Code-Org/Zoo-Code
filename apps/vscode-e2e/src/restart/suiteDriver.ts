import * as vscode from "vscode"
import { run } from "../suite"
import { PHASE_RESULT_VERSION, serializePhaseError, writePhaseResult } from "./phaseProtocol"

/** Run restart tests as an installed extension so application secrets persist across hosts. */
export async function activate() {
	const phase = process.env.E2E_PHASE
	const results = process.env.E2E_RESULTS_DIR
	if ((phase !== "create" && phase !== "verify") || !results) return
	try {
		await run()
	} catch (error) {
		console.error(`[restart:${phase}] suite failed`, error)
		await writePhaseResult(results, {
			version: PHASE_RESULT_VERSION,
			phase,
			status: "failed",
			error: serializePhaseError(error),
		})
	} finally {
		await vscode.commands.executeCommand("workbench.action.quit")
	}
}
