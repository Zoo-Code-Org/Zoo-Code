import { open } from "fs/promises"
import type { BigIntStats } from "fs"

/**
 * Read a file through ONE open handle, and report the identity of the file object that
 * answered - PR #1918 thread 4558320078.
 *
 * A version token is only worth recording if it describes the bytes the caller got. Taking
 * the identity from a `stat` of the path does not say that: a symbolic link is followed by
 * both `stat` and `open`, so a link that points at A when the path is stat'd and at B when
 * the file is opened yields A's token and B's content, and the token then authorizes a write
 * built from bytes no reading of A ever named. Here the identity comes from the same handle
 * that supplied the bytes (`filehandle.stat`), so it names the file object the read landed on
 * whatever the path spelled at any other moment.
 *
 * The caller keeps its own `stat` of the path after the read. That second look answers a
 * different question - does the path still name the file this handle read from - and
 * comparing the two tokens is what withholds authority when the link moved in between. The
 * token formula itself is unchanged (see utils/versionToken.ts), so nothing about the
 * compare-and-swap guard's format moves with this.
 *
 * Failure semantics mirror the calls they replace: an `open` that cannot open the file
 * rejects the way `readFile` would have, so the read still fails for the reader, while a
 * `stat` that cannot answer leaves `identity` undefined and the bytes still delivered - a
 * missing identity withholds the observation, never the read.
 */

export interface HandleRead<T> {
	/** The bytes this handle delivered, decoded as asked. */
	bytes: T
	/** The file object this handle opened, or undefined when its identity could not be taken. */
	identity: BigIntStats | undefined
}

export async function readThroughHandle(filePath: string): Promise<HandleRead<Buffer>>
export async function readThroughHandle(filePath: string, encoding: "utf-8"): Promise<HandleRead<string>>
export async function readThroughHandle(filePath: string, encoding?: "utf-8"): Promise<HandleRead<Buffer | string>> {
	const handle = await open(filePath, "r")
	try {
		const identity = await handle.stat({ bigint: true }).catch(() => undefined)
		const bytes = encoding === undefined ? await handle.readFile() : await handle.readFile({ encoding })
		return { bytes, identity }
	} finally {
		// Released whatever the read did, including a rejection: a descriptor left open across
		// the await that follows would hold the file object alive for no reader.
		await handle.close().catch(() => undefined)
	}
}
