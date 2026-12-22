import { lstatSync } from "node:fs"
import path from "node:path"

/**
 * A file grant names the path itself, not a link to another location. The
 * workspace root selected by the host may itself be an alias; links below it
 * (or anywhere in a path outside it) are not part of that trust.
 */
export function assertDirectFilePath(absolutePath: string, cwd?: string): void {
	const root = path.parse(absolutePath).root
	const workspace = cwd ? path.resolve(cwd) : undefined
	// Compare the native spelling exactly. On Windows a directory may be
	// case-sensitive even though path.relative() compares names without case.
	if (absolutePath === workspace) return
	const prefix = workspace === undefined || workspace.endsWith(path.sep) ? workspace : workspace + path.sep
	const base = prefix !== undefined && absolutePath.startsWith(prefix) ? prefix : root

	let current = base
	for (const component of absolutePath.slice(base.length).split(path.sep)) {
		if (!component) continue
		current = path.join(current, component)
		// lstat checks the entry itself, including dangling links. Stop at the
		// first missing component so new files and directories can still be created.
		const entry = lstatSync(current, { throwIfNoEntry: false })
		if (!entry) return
		if (entry.isSymbolicLink()) {
			throw new Error("Cannot access a file through a symbolic link. Use the target path directly.")
		}
	}
}
