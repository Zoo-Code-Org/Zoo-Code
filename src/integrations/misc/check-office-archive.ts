import { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import JSZip from "jszip"

const MIB = 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * MIB
const MAX_ENTRIES = 2048
const MAX_ENTRY_BYTES = 8 * MIB
const MAX_EXPANDED_BYTES = 32 * MIB

export async function checkOfficeArchive(source: Buffer): Promise<void> {
	if (source.length > MAX_ARCHIVE_BYTES) {
		throw new Error("Office archive exceeds the 32 MiB input limit.")
	}

	// Use the same locked JSZip version and defaults as ExcelJS and Mammoth so
	// the check sees the same entries as the parsers, including name resolution.
	const archive = await JSZip.loadAsync(source)
	const entries = Object.values(archive.files)
	if (entries.length > MAX_ENTRIES) {
		throw new Error("Office archive has more than 2048 entries.")
	}

	let expandedBytes = 0
	for (const entry of entries) {
		if (entry.dir) continue

		let entryBytes = 0
		// Count actual output without retaining it or trusting ZIP size fields.
		await pipeline(
			entry.nodeStream("nodebuffer"),
			new Writable({
				write(chunk: Buffer, _encoding, done) {
					entryBytes += chunk.length
					expandedBytes += chunk.length
					if (entryBytes > MAX_ENTRY_BYTES) {
						done(new Error("An Office archive entry exceeds the 8 MiB expanded size limit."))
					} else if (expandedBytes > MAX_EXPANDED_BYTES) {
						done(new Error("Office archive exceeds the 32 MiB total expanded size limit."))
					} else {
						done()
					}
				},
			}),
		)
	}
}
