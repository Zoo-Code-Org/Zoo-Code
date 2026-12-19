import path from "path"
import { promises as fs } from "fs"
import * as vscode from "vscode"

import type { ApprovalFileTarget } from "../../../shared/tools"
import { realPathOfExistingAncestor } from "../../../utils/pathUtils"

/** Resolve the target once; approval and the operation must use the same path. */
export async function resolveApprovalFileTarget(cwd: string, relPath: string): Promise<ApprovalFileTarget> {
	const requestedPath = path.resolve(cwd, relPath)
	const absolutePath = await realPathOfExistingAncestor(requestedPath)
	if (!absolutePath) {
		throw new Error(`Cannot resolve file target: ${requestedPath}`)
	}

	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		// An unavailable workspace root does not grant access.
		const root = await fs.realpath(folder.uri.fsPath).catch(() => undefined)
		if (!root) continue
		const relative = path.relative(root, absolutePath)
		if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
			return { absolutePath, isOutsideWorkspace: false }
		}
	}
	return { absolutePath, isOutsideWorkspace: true }
}

/** Detect redirection of the canonical path while a tool waited for approval. */
export async function assertApprovalFileTargetUnchanged(absolutePath: string): Promise<void> {
	if ((await realPathOfExistingAncestor(absolutePath)) !== absolutePath) {
		throw new Error(`File target changed after approval: ${absolutePath}`)
	}
}
