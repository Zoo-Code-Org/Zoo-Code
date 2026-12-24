import path from "path"
import { realpath } from "fs/promises"

import * as vscode from "vscode"

import type { ApprovalFileTarget } from "../../../shared/tools"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"

/**
 * Resolve the file a tool will access into the target auto-approval checks.
 *
 * Tools must access the returned `absolutePath`, so that the permission check
 * and the filesystem operation agree on the file.
 */
export function resolveApprovalFileTarget(cwd: string, relPath: string): ApprovalFileTarget {
	const absolutePath = path.resolve(cwd, relPath)

	return { absolutePath, isOutsideWorkspace: isPathOutsideWorkspace(absolutePath) }
}

/** Resolve an existing read target once. Approval and I/O must use this same path. */
export async function resolveReadApprovalTarget(cwd: string, relPath: string): Promise<ApprovalFileTarget> {
	const absolutePath = await realpath(path.resolve(cwd, relPath))
	const roots = await Promise.all(
		(vscode.workspace.workspaceFolders ?? []).map((folder) =>
			folder.uri.scheme === "file" ? realpath(folder.uri.fsPath).catch(() => undefined) : undefined,
		),
	)
	const isOutsideWorkspace = !roots.some(
		(root) =>
			root &&
			(absolutePath === root || absolutePath.startsWith(root.endsWith(path.sep) ? root : root + path.sep)),
	)

	return { absolutePath, isOutsideWorkspace }
}

/** Reject a canonical path that started resolving elsewhere while approval was pending. */
export async function verifyReadApprovalTarget(absolutePath: string): Promise<void> {
	if ((await realpath(absolutePath)) !== absolutePath) {
		throw new Error(`The approved path changed: ${absolutePath}`)
	}
}
