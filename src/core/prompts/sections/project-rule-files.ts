import { constants, type BigIntStats } from "fs"
import fs from "fs/promises"
import path from "path"

export function isWithin(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

function denied(): NodeJS.ErrnoException {
	return Object.assign(new Error("Rule path is outside the workspace or changed during lookup"), {
		code: "ERR_RULE_PATH",
	})
}

function changed(): NodeJS.ErrnoException {
	return Object.assign(new Error("Rule path changed during lookup"), { code: "ERR_RULE_CHANGED" })
}

export async function resolveProjectRulePath(root: string, candidate: string): Promise<string> {
	const resolved = await fs.realpath(candidate)
	if (!isWithin(root, resolved)) throw denied()
	return resolved
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
	const sameDevice =
		process.platform === "win32" ? BigInt.asUintN(32, a.dev) === BigInt.asUintN(32, b.dev) : a.dev === b.dev
	return sameDevice && a.ino === b.ino && a.ctimeNs === b.ctimeNs
}

// Node does not expose descriptor-relative opens on all supported platforms. Check
// directory identities and change times from the workspace down to the file's parent.
async function snapshotParents(root: string, filename: string): Promise<Array<[string, BigIntStats]>> {
	const directories: Array<[string, BigIntStats]> = []
	let directory = root
	for (const part of ["", ...path.relative(root, path.dirname(filename)).split(path.sep).filter(Boolean)]) {
		directory = path.join(directory, part)
		const stats = await fs.lstat(directory, { bigint: true })
		if (!stats.isDirectory()) throw denied()
		directories.push([directory, stats])
	}
	return directories
}

async function readProjectRuleFileOnce(root: string, candidate: string): Promise<string> {
	const filename = await resolveProjectRulePath(root, candidate)
	if (filename === root) return ""
	const parents = process.platform === "linux" ? [] : await snapshotParents(root, filename)
	const expected = await fs.lstat(filename, { bigint: true })
	if (!expected.isFile()) return ""

	const handle = await fs.open(
		filename,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	)
	try {
		const opened = await handle.stat({ bigint: true })
		if (!opened.isFile() || !sameEntry(expected, opened)) throw changed()
		if (process.platform === "linux") {
			// Verify the opened object itself, including substitutions of parent directories.
			// readlink observes the descriptor target without resolving that pathname again.
			const openedPath = await fs.readlink(`/proc/self/fd/${handle.fd}`)
			if (!path.isAbsolute(openedPath) || !isWithin(root, openedPath)) throw denied()
		} else {
			const current = await resolveProjectRulePath(root, filename)
			if (current !== filename) throw changed()
			const entry = await fs.lstat(filename, { bigint: true })
			if (!entry.isFile() || !sameEntry(opened, entry)) throw changed()
			for (const [directory, before] of parents.reverse()) {
				const after = await fs.lstat(directory, { bigint: true })
				if (!after.isDirectory() || !sameEntry(before, after)) throw changed()
			}
		}
		return await handle.readFile("utf-8")
	} finally {
		await handle.close()
	}
}

export async function readProjectRuleFile(root: string, candidate: string): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await readProjectRuleFileOnce(root, candidate)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ERR_RULE_CHANGED") throw error
			if (process.platform === "linux" || attempt >= 2) throw denied()
			// Recheck the full path and a new handle after concurrent directory activity.
		}
	}
}
