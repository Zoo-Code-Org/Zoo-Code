import { constants } from "fs"
import { lstat, open, realpath } from "fs/promises"
import path from "path"
import { MAX_FILE_SIZE_BYTES } from "../constants"

const unsafePath = { reason: "File is not a regular file at its workspace path" } as const

/**
 * Read only regular files at their own workspace paths. Skipping aliases also
 * prevents a link from giving an excluded target a different name.
 */
export async function readIndexableFile(
	workspace: string,
	filePath: string,
): Promise<{ content: Uint8Array } | { reason: string }> {
	const relative = path.relative(workspace, filePath)
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		return unsafePath
	}

	try {
		// The workspace folder itself may have been opened through a symlink.
		const candidate = path.join(await realpath(workspace), relative)
		const expected = await lstat(candidate, { bigint: true })
		if (!expected.isFile() || (await realpath(candidate)) !== candidate) {
			return unsafePath
		}

		// O_NOFOLLOW protects the final component where supported. Check the
		// opened file's identity and recheck the path before reading from the handle.
		const file = await open(
			candidate,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		)
		try {
			const actual = await file.stat({ bigint: true })
			if (
				!actual.isFile() ||
				actual.ino !== expected.ino ||
				(process.platform !== "win32" && actual.dev !== expected.dev) ||
				(await realpath(candidate)) !== candidate
			) {
				return unsafePath
			}
			if (actual.size > MAX_FILE_SIZE_BYTES) {
				return { reason: "File is too large" }
			}
			return { content: await file.readFile() }
		} finally {
			await file.close()
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
			return unsafePath
		}
		throw error
	}
}
