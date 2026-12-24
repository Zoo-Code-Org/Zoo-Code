import { constants, type BigIntStats } from "fs"
import * as fs from "fs/promises"
import path from "path"
import { isBinaryFile } from "isbinaryfile"

import type { ApprovalFileTarget } from "../../../shared/tools"
import { isCanonicalPathOutsideWorkspace } from "../../../utils/pathUtils"

interface ReadFileTarget {
	approval: ApprovalFileTarget
	stats: BigIntStats
}

export async function resolveReadFileTarget(cwd: string, requestedPath: string): Promise<ReadFileTarget> {
	const absolutePath = await fs.realpath(path.resolve(cwd, requestedPath))
	const stats = await fs.lstat(absolutePath, { bigint: true })
	if (stats.isSymbolicLink() || (await fs.realpath(absolutePath)) !== absolutePath) {
		throw new Error("File path changed. Request a new read.")
	}
	return {
		approval: { absolutePath, isOutsideWorkspace: await isCanonicalPathOutsideWorkspace(absolutePath) },
		stats,
	}
}

export async function openReadFileTarget(target: ReadFileTarget): Promise<fs.FileHandle> {
	if (!target.stats.isFile()) throw new Error("Only regular files can be read.")
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
	const file = await fs.open(target.approval.absolutePath, flags)
	try {
		const stats = await file.stat({ bigint: true })
		// O_NOFOLLOW only protects the final component. Check the opened file's
		// identity as well so changing a parent directory cannot redirect the read.
		if (
			!stats.isFile() ||
			(process.platform !== "win32" && stats.dev !== target.stats.dev) ||
			stats.ino !== target.stats.ino ||
			stats.ctimeNs !== target.stats.ctimeNs
		) {
			throw new Error("File changed after approval was requested. Request a new read.")
		}
		return file
	} catch (error) {
		await file.close()
		throw error
	}
}

export async function isBinaryReadTarget(file: fs.FileHandle): Promise<boolean> {
	// Match isbinaryfile's path sampling, including its UTF-8 boundary reserve.
	const sample = Buffer.alloc(515)
	const { bytesRead } = await file.read(sample, 0, sample.length, 0)
	return isBinaryFile(sample, bytesRead)
}
