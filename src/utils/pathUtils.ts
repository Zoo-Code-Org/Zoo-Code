import * as vscode from "vscode"
import * as path from "path"
import fs from "fs"
import { getErrorCode } from "./errorCode"

/**
 * Checks if a file path is outside all workspace folders
 * @param filePath The file path to check
 * @param operation For removal, also check the directory containing the named entry.
 * @returns true if the path is outside all workspace folders, false otherwise
 */
export function isPathOutsideWorkspace(filePath: string, operation?: "remove-entry"): boolean {
	const absolutePath = resolveForContainment(filePath)
	const roots = workspaceRootsForContainment().filter(isProjectRoot)
	// Tools reopen the supplied path. A directory spelling that differs in case
	// from every configured root must still go through outside approval.
	if (!roots.some((root) => isPathInRoot(root, absolutePath))) return true

	// A workspace link can point outside every open folder.
	const target = tryResolveWorkspaceTarget(absolutePath)
	if (target === undefined) return true
	// The final target and the directory containing an entry can belong to
	// different roots. Unlink acts on the directory entry.
	const inside = (candidate: string) =>
		roots.some((root) => {
			const resolved = tryResolveWorkspaceTarget(root)
			return resolved !== undefined && isProjectRoot(resolved) && isResolvedPathInRoot(resolved, candidate)
		})
	if (!inside(target)) return true
	if (operation !== "remove-entry") return false
	const parent = tryResolveWorkspaceTarget(path.dirname(absolutePath))
	return parent === undefined || !inside(parent)
}

/** Check the original workspace name boundary for ApplyPatch moves. */
export function isPathInsideExactWorkspace(filePath: string): boolean {
	const absolutePath = path.resolve(filePath)
	return (vscode.workspace.workspaceFolders ?? []).some(
		({ uri }) => absolutePath === uri.fsPath || absolutePath.startsWith(uri.fsPath + path.sep),
	)
}

/** Match the supplied root prefix before following any links below it. */
export function containsNamedPath(root: string, lexical: string, directory: string | undefined): boolean {
	if (isResolvedPathInRoot(root, lexical)) return true
	if (process.platform !== "win32" || !isResolvedPathInRoot(root.toLowerCase(), lexical.toLowerCase())) {
		return false
	}

	// Casing selects a candidate only. Resolve the spelling of the root prefix, not
	// the full path: a link below it still needs the named root's access rules.
	const prefix = lexical.slice(0, path.resolve(root).length)
	const resolvedPrefix = tryResolveWorkspaceTarget(prefix)
	return (
		directory === undefined ||
		resolvedPrefix === undefined ||
		(isResolvedPathInRoot(directory, resolvedPrefix) && isResolvedPathInRoot(resolvedPrefix, directory))
	)
}

/** Determine whether an outside path can use a file grant. */
export function canUseExternalFileGrant(filePath: string): boolean {
	const absolutePath = resolveForContainment(filePath)
	const namedRoots = workspaceRootsForContainment().filter((root) => isNamedPathInRoot(root, absolutePath))
	for (const root of namedRoots) {
		if (isProjectRoot(root) && containsNamedPath(root, absolutePath, tryResolveWorkspaceTarget(root))) return false
	}
	if (namedRoots.length === 0) return true

	// Case-only candidates and whole-volume folders still need a direct path.
	const target = tryResolveWorkspaceTarget(absolutePath)
	if (target === undefined) return false

	const resolved = resolveForContainment(target)
	return (
		resolved === absolutePath ||
		(process.platform === "win32" &&
			resolved.toLowerCase() === absolutePath.toLowerCase() &&
			isLinkFreePath(absolutePath))
	)
}

function isLinkFreePath(filePath: string): boolean {
	// A junction can redirect to a case-sensitive sibling. Check the named
	// components without following links before accepting a case-only match.
	try {
		for (let current = filePath; current !== path.dirname(current); current = path.dirname(current)) {
			if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false
		}
		return true
	} catch {
		return false
	}
}

function workspaceRootsForContainment(): string[] {
	return (vscode.workspace.workspaceFolders ?? []).map((folder) => resolveForContainment(folder.uri.fsPath))
}

// Opening a whole volume does not grant blanket read or write approval.
function isProjectRoot(root: string): boolean {
	return root !== path.parse(root).root
}

function isNamedPathInRoot(root: string, target: string): boolean {
	// On Windows case only selects candidates. The native filesystem resolves their actual spelling.
	return process.platform === "win32"
		? isPathInRoot(root.toLowerCase(), target.toLowerCase())
		: isPathInRoot(root, target)
}

function resolveForContainment(filePath: string): string {
	const resolved = path.resolve(filePath)
	// VS Code file URIs can lowercase a drive letter. Directory case can still be significant.
	return process.platform === "win32" ? resolved.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()) : resolved
}

function isPathInRoot(root: string, target: string): boolean {
	return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

/** Test containment after native resolution, preserving directory case. */
export function isResolvedPathInRoot(root: string, target: string): boolean {
	return isPathInRoot(resolveForContainment(root), resolveForContainment(target))
}

/** Resolve existing symlinks, including the ancestors of a file that has not been created yet. */
export function resolveWorkspaceTarget(filePath: string): string {
	let ancestor = filePath
	for (;;) {
		try {
			// Use the same filesystem spelling as fs.promises.realpath, including Windows junctions.
			return path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, filePath))
		} catch (error) {
			if (getErrorCode(error) !== "ENOENT") throw error
			try {
				if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error("Workspace path has a dangling link")
			} catch (statError) {
				if (getErrorCode(statError) !== "ENOENT") throw statError
			}
			const parent = path.dirname(ancestor)
			if (parent === ancestor) throw error
			ancestor = parent
		}
	}
}

/** Return undefined when this path cannot be resolved safely. */
export function tryResolveWorkspaceTarget(filePath: string): string | undefined {
	try {
		return resolveWorkspaceTarget(filePath)
	} catch {
		return undefined
	}
}

/** Checks an already resolved directory against the existing workspace roots. */
export function isResolvedDirectoryOutsideWorkspace(directory: string): boolean {
	return !vscode.workspace.workspaceFolders?.some(({ uri }) => {
		try {
			const root = fs.realpathSync.native(uri.fsPath)
			const prefix = root.endsWith(path.sep) ? root : root + path.sep
			return directory === root || directory.startsWith(prefix)
		} catch {
			// An unresolved workspace root cannot grant access.
			return false
		}
	})
}

/**
 * Percent-decode an untrusted path to a fixed point.
 *
 * Markdown link targets are URL syntax and may be percent-encoded, while the
 * downstream openFile helper (src/integrations/misc/open-file.ts) decodes the
 * path AFTER workspace validation. Decoding here, at the containment
 * boundary, closes the hole where a request like `%2e%2e/%2e%2e/.env` passes
 * containment as a literal and escapes only after the later decode. Decoding
 * repeats until the value is stable so double-encoded payloads
 * (`%252e%252e`) are caught as well.
 *
 * Values containing a bare `%` that is not a valid escape (e.g.
 * `report 50%.md`) are returned unchanged — the same lenient semantics
 * openFile already applies. A value that does not stabilize within
 * `maxIterations` is a hostile encoding and rejected with `null`.
 */
export function decodeUntrustedPathToStable(filePath: string, maxIterations = 8): string | null {
	let current = filePath
	// Stryker disable next-line EqualityOperator,UpdateOperator,ConditionalExpression: defensive iteration bound; valid percent-encoding strictly reduces escape depth per decode, so the bound is never hit for production input (pinned by the direct bound test)
	for (let i = 0; i < maxIterations; i++) {
		let decoded: string
		try {
			decoded = decodeURIComponent(current)
		} catch {
			// Not a valid escape sequence: the value is stable as-is.
			return current
		}
		if (decoded === current) {
			return current
		}
		current = decoded
	}
	// Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: defensive bound; valid percent-encoding strictly reduces escape depth per iteration, so non-stabilization is unreachable for real input
	return null
}

// Realpath of the deepest existing ancestor of `filePath` (the path itself
// when it exists). A dangling symlink — an entry that exists but whose target
// cannot be resolved — fails realpath with ENOENT without being a
// nonexistent path: creation flows (mkdir -p) would follow it and could
// escape the workspace, so such entries fail closed. Returns null on
// unexpected errors: containment for untrusted paths fails closed.
async function realPathOfExistingAncestor(filePath: string): Promise<string | null> {
	let current = filePath
	for (;;) {
		try {
			return await fs.promises.realpath(current)
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code
			// Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: ENOENT is the only expected code on a walk toward an existing ancestor; anything else (EACCES, EIO, ...) must fail closed
			if (code !== "ENOENT") {
				return null
			}
			// ENOENT from realpath is ambiguous: the entry may simply not exist
			// yet, or it may be a dangling symlink whose target is missing.
			// lstat does not follow the final entry, so it distinguishes the two.
			// A dangling symlink must fail closed (a creation flow would follow
			// it and could escape the workspace); a genuinely absent entry keeps
			// walking to its deepest existing ancestor.
			try {
				const stat = await fs.promises.lstat(current)
				if (stat.isSymbolicLink()) {
					return null
				}
			} catch (lstatError) {
				const lstatCode = (lstatError as NodeJS.ErrnoException).code
				// Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: only ENOENT means the entry is genuinely absent and the walk may continue; any other lstat error (EACCES, EIO, ...) must fail closed
				if (lstatCode !== "ENOENT") {
					return null
				}
			}
			const parent = path.dirname(current)
			// Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: root guard against a non-terminating walk (path.dirname stabilizes at the filesystem root)
			if (parent === current) {
				return null
			}
			current = parent
		}
	}
}

/**
 * Realpath-based containment for untrusted paths: resolves the filesystem's
 * real targets before checking containment, so a symlink inside a workspace
 * folder cannot point at a file outside it. Paths that do not exist yet (the
 * openFile creation flow) are checked via their deepest existing ancestor.
 * Workspace folders are realized the same way, since a workspace root may
 * itself be a symlink. Fails closed: no workspace folders, or an unexpected
 * fs error, counts as outside.
 */
export async function isRealPathOutsideWorkspace(filePath: string): Promise<boolean> {
	const folders = vscode.workspace.workspaceFolders
	// Stryker disable next-line ConditionalExpression,LogicalOperator: equivalent - with no folders the realFolders set stays empty and the empty-set fail-closed below returns the same result
	if (!folders || folders.length === 0) {
		// Stryker disable next-line BlockStatement: no workspace means no allowed root; everything is outside (mirrors isPathOutsideWorkspace)
		return true
	}
	const target = await realPathOfExistingAncestor(filePath)
	// Stryker disable next-line ConditionalExpression,BlockStatement: unresolvable target (unexpected fs error) fails closed
	if (!target) {
		return true
	}
	// Stryker disable next-line ArrayDeclaration: equivalent - the array is always populated (or fails closed at the empty check) before the containment test, so the initial literal is unobservable
	const realFolders: string[] = []
	for (const folder of folders) {
		const real = await realPathOfExistingAncestor(folder.uri.fsPath)
		// Stryker disable next-line ConditionalExpression: equivalent - a null real can never match a resolved target, and the empty-set fail-closed is unaffected by an extra null entry
		if (real) {
			realFolders.push(real)
		}
	}
	// Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: if no folder could be realized the containment set is empty, so fail closed
	if (realFolders.length === 0) {
		return true
	}
	return !realFolders.some((folderPath) => target === folderPath || target.startsWith(folderPath + path.sep))
}
