import { constants, type BigIntStats } from "fs"
import * as fs from "fs/promises"
import * as path from "path"

import { getErrorCode } from "./errorCode"

/**
 * The file tools authorize the requested path. Reject links in any component
 * so that approval cannot be transferred to a different destination.
 */
export async function inspectWriteTarget(absolutePath: string): Promise<BigIntStats | undefined> {
	const parts: string[] = []
	for (let current = absolutePath; ; current = path.dirname(current)) {
		parts.push(current)
		if (path.dirname(current) === current) break
	}

	let stats: BigIntStats | undefined
	for (const component of parts.reverse()) {
		try {
			stats = await fs.lstat(component, { bigint: true })
		} catch (error) {
			if (getErrorCode(error) === "ENOENT") return undefined
			throw error
		}
		if (stats.isSymbolicLink()) {
			throw new Error(`Cannot write through a symbolic link: ${component}. Use the destination path directly.`)
		}
	}
	return stats
}

function sameFile(first: BigIntStats, second: BigIntStats): boolean {
	return first.dev === second.dev && first.ino === second.ino
}

/** Open without truncation. Verify the open handle before writing to it. */
export async function writeUnredirectedFile(absolutePath: string, content: string, createOnly = false): Promise<void> {
	const before = await inspectWriteTarget(absolutePath)
	if (before && (!before.isFile() || createOnly)) {
		throw new Error(
			`Cannot write file at ${absolutePath}: expected ${createOnly ? "a new file" : "a regular file"}.`,
		)
	}

	const flags =
		constants.O_WRONLY |
		(constants.O_NOFOLLOW ?? 0) |
		(constants.O_NONBLOCK ?? 0) |
		(before ? 0 : constants.O_CREAT | constants.O_EXCL)
	const handle = await fs.open(absolutePath, flags)
	try {
		const opened = await handle.stat({ bigint: true })
		const current = await inspectWriteTarget(absolutePath)
		if (!opened.isFile() || !current || !sameFile(opened, current) || (before && !sameFile(opened, before))) {
			throw new Error(`Write destination changed: ${absolutePath}. Try the write again.`)
		}

		await handle.truncate(0)
		await handle.writeFile(content, "utf-8")
	} finally {
		await handle.close()
	}
}
