import { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import JSZip from "jszip"

const MIB = 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * MIB
const MAX_ENTRIES = 2048
const MAX_EXPANDED_BYTES = 32 * MIB
const CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02])

export async function checkOfficeArchive(source: Buffer): Promise<void> {
	if (source.length > MAX_ARCHIVE_BYTES) {
		throw new Error("Office archive exceeds the 32 MiB input limit.")
	}

	// Count possible raw records before JSZip folds entries with the same name
	// into one object. A signature outside the directory can only reject early.
	let rawEntries = 0
	let offset = 0
	for (;;) {
		offset = source.indexOf(CENTRAL_DIRECTORY_SIGNATURE, offset)
		if (offset === -1) break
		if (++rawEntries > MAX_ENTRIES) {
			throw new Error("Office archive has more than 2048 entries.")
		}
		offset += CENTRAL_DIRECTORY_SIGNATURE.length
	}

	// The pinned parsers also use JSZip. Check the entries they will decompress.
	const archive = await JSZip.loadAsync(source)
	let expandedBytes = 0
	for (const entry of Object.values(archive.files)) {
		if (entry.dir) continue

		await pipeline(
			entry.nodeStream("nodebuffer"),
			new Writable({
				write(chunk: Buffer, _encoding, done) {
					expandedBytes += chunk.length
					done(
						expandedBytes > MAX_EXPANDED_BYTES
							? new Error("Office archive exceeds the 32 MiB total expanded size limit.")
							: undefined,
					)
				},
			}),
		)
	}
}
