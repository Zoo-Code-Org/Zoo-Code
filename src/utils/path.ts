import * as path from "path"
import os from "os"
import * as vscode from "vscode"

import { Package } from "../shared/package"

/*
The Node.js 'path' module resolves and normalizes paths differently depending on the platform:
- On Windows, it uses backslashes (\) as the default path separator.
- On POSIX-compliant systems (Linux, macOS), it uses forward slashes (/) as the default path separator.

While modules like 'upath' can be used to normalize paths to use forward slashes consistently,
this can create inconsistencies when interfacing with other modules (like vscode.fs) that use
backslashes on Windows.

Our approach:
1. We present paths with forward slashes to the AI and user for consistency.
2. We use the 'arePathsEqual' function for safe path comparisons.
3. Internally, Node.js gracefully handles both backslashes and forward slashes.

This strategy ensures consistent path presentation while leveraging Node.js's built-in
path handling capabilities across different platforms.

Note: When interacting with the file system or VS Code APIs, we still use the native path module
to ensure correct behavior on all platforms. The toPosixPath and arePathsEqual functions are
primarily used for presentation and comparison purposes, not for actual file system operations.

Observations:
- macOS isn't so flexible with mixed separators, whereas Windows can handle both. ("Node.js does automatically handle path separators on Windows, converting forward slashes to backslashes as needed. However, on macOS and other Unix-like systems, the path separator is always a forward slash (/), and backslashes are treated as regular characters.")
*/

function toPosixPath(p: string) {
	// Extended-Length Paths in Windows start with "\\?\" to allow longer paths and bypass usual parsing. If detected, we return the path unmodified to maintain functionality, as altering these paths could break their special syntax.
	const isExtendedLengthPath = p.startsWith("\\\\?\\")

	if (isExtendedLengthPath) {
		return p
	}

	return p.replace(/\\/g, "/")
}

// Declaration merging allows us to add a new method to the String type
// You must import this file in your entry point (extension.ts) to have access at runtime
declare global {
	interface String {
		toPosix(): string
	}
}

String.prototype.toPosix = function (this: string): string {
	return toPosixPath(this)
}

// Safe path comparison that works across different platforms
export function arePathsEqual(path1?: string, path2?: string): boolean {
	if (!path1 && !path2) {
		return true
	}
	if (!path1 || !path2) {
		return false
	}

	path1 = normalizePath(path1)
	path2 = normalizePath(path2)

	if (process.platform === "win32") {
		return path1.toLowerCase() === path2.toLowerCase()
	}
	return path1 === path2
}

function normalizePath(p: string): string {
	// normalize resolve ./.. segments, removes duplicate slashes, and standardizes path separators
	let normalized = path.normalize(p)
	// however it doesn't remove trailing slashes
	// remove trailing slash, except for root paths
	if (normalized.length > 1 && (normalized.endsWith("/") || normalized.endsWith("\\"))) {
		normalized = normalized.slice(0, -1)
	}
	return normalized
}

export function getReadablePath(cwd: string, relPath?: string): string {
	// If relPath is undefined, return empty string instead of allowing path.resolve
	// to return cwd (which would then show misleading cwd basename in UI)
	if (relPath === undefined) {
		return ""
	}

	// path.resolve is flexible in that it will resolve relative paths like '../../' to the cwd and even ignore the cwd if the relPath is actually an absolute path
	const absolutePath = path.resolve(cwd, relPath)
	if (
		!hasWorkspaceFolder() ||
		arePathsEqual(cwd, path.join(os.homedir(), "Desktop")) ||
		arePathsEqual(cwd, os.homedir())
	) {
		// No workspace is open, or an opened home/Desktop folder is the cwd:
		// show the full path so a bare filename never hides the location.
		return absolutePath.toPosix()
	}
	if (arePathsEqual(path.normalize(absolutePath), path.normalize(cwd))) {
		return path.basename(absolutePath).toPosix()
	} else {
		// show the relative path to the cwd
		const normalizedRelPath = path.relative(cwd, absolutePath)
		if (absolutePath.includes(cwd)) {
			return normalizedRelPath.toPosix()
		} else {
			// we are outside the cwd, so show the absolute path (useful for when cline passes in '../../' for example)
			return absolutePath.toPosix()
		}
	}
}

export const toRelativePath = (filePath: string, cwd: string) => {
	const relativePath = path.relative(cwd, filePath).toPosix()
	return filePath.endsWith("/") ? relativePath + "/" : relativePath
}

/**
 * Strategy used to resolve the workspace root in a multi-root workspace.
 *
 * - `activeEditor` (default, legacy): Prefer the workspace folder containing
 *   the active editor; fall back to the first workspace folder when no editor
 *   is open or the active file lives outside any workspace folder.
 * - `firstFolder`: Always use the first workspace folder
 *   (`vscode.workspace.workspaceFolders[0]`). Deterministic — independent of
 *   which file is currently focused.
 *
 * Surfaced to users via the `zoo-code.workspace.rootResolution` setting.
 */
export type WorkspaceRootResolution = "activeEditor" | "firstFolder"

const DEFAULT_ROOT_RESOLUTION: WorkspaceRootResolution = "activeEditor"

/**
 * Read the `zoo-code.workspace.rootResolution` setting safely.
 *
 * Wrapped in try/catch because:
 *   1. `vscode.workspace.getConfiguration` is unavailable in some test/CLI
 *      execution contexts.
 *   2. The path utilities are imported very early during extension activation,
 *      so we must never throw from a config read.
 */
function getRootResolutionStrategy(): WorkspaceRootResolution {
	try {
		const value = vscode.workspace
			.getConfiguration(Package.name)
			.get<string>("workspace.rootResolution", DEFAULT_ROOT_RESOLUTION)
		return value === "firstFolder" ? "firstFolder" : DEFAULT_ROOT_RESOLUTION
	} catch {
		return DEFAULT_ROOT_RESOLUTION
	}
}

export const getWorkspacePath = () => {
	const firstFolderPath = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath).at(0) || ""

	// Deterministic mode: always use the first workspace folder.
	if (getRootResolutionStrategy() === "firstFolder") {
		return firstFolderPath
	}

	// Default behavior: prefer the workspace folder containing the active editor.
	const currentFileUri = vscode.window.activeTextEditor?.document.uri
	if (currentFileUri) {
		const workspaceFolder = vscode.workspace.getWorkspaceFolder(currentFileUri)
		return workspaceFolder?.uri.fsPath || firstFolderPath
	}
	return firstFolderPath
}

/** True when VS Code has a workspace folder open (issue #1271). */
export const hasWorkspaceFolder = (): boolean => (vscode.workspace.workspaceFolders?.length ?? 0) > 0

/**
 * Working directory a task runs from (issue #1271).
 *
 * With a workspace open this is the resolved workspace path, exactly as
 * before. Without one there is no root, so the task anchors to the
 * directory of the file in the active editor — the user's actual working
 * context — and to the home directory when no editor is open. The anchor is
 * never a constructed `<home>/Desktop` path: on systems whose home folder is
 * named "desktop" (lowercase) that directory does not exist.
 */
export const getTaskCwdPath = (): string => {
	const workspacePath = getWorkspacePath()
	if (workspacePath) {
		return workspacePath
	}
	const activeFileUri = vscode.window.activeTextEditor?.document.uri
	if (activeFileUri && activeFileUri.scheme === "file") {
		return path.dirname(activeFileUri.fsPath)
	}
	// Chat/non-text tabs can hold focus with no active text editor: fall
	// back to a visible file editor before the home directory.
	const visibleFileUri = vscode.window.visibleTextEditors
		?.map((editor) => editor.document.uri)
		.find((uri) => uri?.scheme === "file")
	if (visibleFileUri) {
		return path.dirname(visibleFileUri.fsPath)
	}
	return os.homedir()
}

export const getWorkspacePathForContext = (contextPath?: string): string => {
	// In `firstFolder` mode the root is pinned to workspaceFolders[0],
	// regardless of whichever file the caller is reasoning about.
	if (getRootResolutionStrategy() === "firstFolder") {
		return getWorkspacePath()
	}

	// If context path provided, find its workspace
	if (contextPath) {
		const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(contextPath))
		if (workspaceFolder) {
			return workspaceFolder.uri.fsPath
		}
		// Debug logging when falling back
		console.debug(`[CodeIndex] No workspace found for context path: ${contextPath}, falling back to default`)
	}

	// Fall back to current behavior
	return getWorkspacePath()
}
