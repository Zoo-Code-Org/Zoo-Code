import path from "path"
import { lstat, realpath } from "fs/promises"
import { workspace } from "vscode"

interface LocalRoot {
	requested: string
	physical: string
}

const taskRoots = new WeakMap<object, LocalRoot[]>()

function relativeWithin(root: string, target: string): string | undefined {
	if (target === root) return ""
	const prefix = root.endsWith(path.sep) ? root : root + path.sep
	return target.startsWith(prefix) ? target.slice(prefix.length) : undefined
}

/** Detect static links in the requested spelling after approval. */
export async function hasLinkedComponent(root: string, relative: string): Promise<boolean> {
	let current = root
	for (const part of relative.split(path.sep).filter(Boolean)) {
		current = path.join(current, part)
		if ((await lstat(current)).isSymbolicLink()) return true
	}
	return false
}

/** Classify the name only. Do not inspect the target before approval. */
export function isOutsideLocalWorkspace(requestedPath: string): boolean {
	return !(workspace.workspaceFolders ?? []).some(
		(folder) =>
			folder.uri.scheme === "file" &&
			relativeWithin(path.resolve(folder.uri.fsPath), requestedPath) !== undefined,
	)
}

/** Check a task's pinned physical root after approval. */
export async function approvedReadRoot(
	task: object,
	requestedPath: string,
	requiresWorkspaceRoot: boolean,
	allowLinkedDescendants = false,
): Promise<string | undefined> {
	let roots = taskRoots.get(task)
	if (!roots) {
		const settled = await Promise.allSettled(
			(workspace.workspaceFolders ?? [])
				.filter((folder) => folder.uri.scheme === "file")
				.map(async (folder) => ({
					requested: path.resolve(folder.uri.fsPath),
					physical: await realpath(path.resolve(folder.uri.fsPath)),
				})),
		)
		roots = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
		taskRoots.set(task, roots)
	}

	const root = roots
		.map((candidate) => ({
			...candidate,
			relative:
				relativeWithin(candidate.requested, requestedPath) ?? relativeWithin(candidate.physical, requestedPath),
		}))
		.filter((candidate) => candidate.relative !== undefined)
		.sort((left, right) => right.requested.length - left.requested.length)[0]
	if (!root) {
		if (requiresWorkspaceRoot) {
			throw new Error("The workspace root changed. Start a new task before searching.")
		}
		// A direct outside path requires the separate outside-workspace approval.
		await realpath(requestedPath)
		return undefined
	}
	if ((await realpath(root.requested)) !== root.physical) {
		throw new Error("The workspace root changed. Start a new task before searching.")
	}

	if (!allowLinkedDescendants) {
		if (await hasLinkedComponent(root.physical, root.relative!)) {
			throw new Error("Search cannot use a linked path below the workspace root.")
		}
	}
	return root.physical
}
