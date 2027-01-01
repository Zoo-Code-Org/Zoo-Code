import { constants, type Stats, type BigIntStats } from "fs"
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

export function sameImageFileIdentity(
	expected: Pick<BigIntStats, "dev" | "ino">,
	opened: Pick<BigIntStats, "dev" | "ino">,
	platform = process.platform,
): boolean {
	return (
		(platform === "win32" && expected.dev === 0n ? true : opened.dev === expected.dev) &&
		expected.ino !== 0n &&
		opened.ino === expected.ino
	)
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
		if (!opened.isFile() || !sameImageFileIdentity(expected, opened) || (await fs.realpath(target)) !== target) {
			throw new Error("Image path changed while opening the file.")
		}
		return { path: target, handle, stats: await handle.stat() }
	} catch (error) {
		await handle.close()
		throw error
	}
}
