import { constants, type Stats } from "fs"
import * as fs from "fs/promises"
import path from "path"

export interface OpenImageFile {
	path: string
	handle: fs.FileHandle
	stats: Stats
}

export function isWithinImageRoot(root: string, target: string): boolean {
	const prefix = root.endsWith(path.sep) ? root : root + path.sep
	return target === root || target.startsWith(prefix)
}

/** Open without reading bytes. Callers must authorize the returned path and close the handle. */
export async function openImageFile(filePath: string): Promise<OpenImageFile> {
	const target = await fs.realpath(filePath)
	const expected = await fs.lstat(target, { bigint: true })
	if (!expected.isFile()) {
		throw new Error("Image path must point to a regular file.")
	}

	const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
	try {
		const opened = await handle.stat({ bigint: true })
		// On Linux, verify the path of the open descriptor, including its parent directories.
		// Elsewhere, recheck the canonical path as well as the identity of the opened file.
		const openedPath =
			process.platform === "linux" ? await fs.readlink(`/proc/self/fd/${handle.fd}`) : await fs.realpath(target)
		if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || openedPath !== target) {
			throw new Error("Image path changed while opening the file.")
		}
		return { path: target, handle, stats: await handle.stat() }
	} catch (error) {
		await handle.close()
		throw error
	}
}
