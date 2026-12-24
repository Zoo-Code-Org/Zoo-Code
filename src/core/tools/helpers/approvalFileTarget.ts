import path from "path"
import { realpath } from "fs/promises"

import * as vscode from "vscode"

import type { ApprovalFileTarget } from "../../../shared/tools"
import { getReadablePath } from "../../../utils/path"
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

export function normalizeVolumePath(value: string, platform = process.platform): string {
	// A drive letter is case-insensitive even when a Windows directory is case-sensitive.
	return platform === "win32" ? value.replace(/^([a-z]):/i, (_, drive: string) => `${drive.toUpperCase()}:`) : value
}

export function readApprovalDisplayPaths(cwd: string, requestedPath: string, absolutePath: string) {
	const displayCwd = normalizeVolumePath(cwd)
	const requested = normalizeVolumePath(requestedPath)
	const resolved = normalizeVolumePath(absolutePath)
	return {
		path: getReadablePath(displayCwd, requested),
		resolvedPath: requested === resolved ? undefined : getReadablePath(displayCwd, resolved),
	}
}

/** Resolve an existing read target once. Approval and I/O must use this same path. */
export async function resolveReadApprovalTarget(cwd: string, relPath: string): Promise<ApprovalFileTarget> {
	const absolutePath = await realpath(path.resolve(cwd, relPath))
	const target = normalizeVolumePath(absolutePath)
	const roots = await Promise.all(
		(vscode.workspace.workspaceFolders ?? []).map((folder) =>
			folder.uri.scheme === "file" ? realpath(folder.uri.fsPath).catch(() => undefined) : undefined,
		),
	)
	const isOutsideWorkspace = !roots.some((root) => {
		if (!root) return false
		const workspaceRoot = normalizeVolumePath(root)
		return (
			target === workspaceRoot ||
			target.startsWith(workspaceRoot.endsWith(path.sep) ? workspaceRoot : workspaceRoot + path.sep)
		)
	})

	return { absolutePath, isOutsideWorkspace }
}

/** Reject a canonical path that started resolving elsewhere while approval was pending. */
export async function verifyReadApprovalTarget(absolutePath: string): Promise<void> {
	if (normalizeVolumePath(await realpath(absolutePath)) !== normalizeVolumePath(absolutePath)) {
		throw new Error(`The approved path changed: ${absolutePath}`)
	}
}
