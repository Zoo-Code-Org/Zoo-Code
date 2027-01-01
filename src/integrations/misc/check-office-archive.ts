import { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import JSZip from "jszip"
import ZipEntries from "jszip/lib/zipEntries"

const MIB = 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * MIB
const MAX_ENTRIES = 2048
const MAX_EXPANDED_BYTES = 32 * MIB
function checkRawEntries(source: Buffer): void {
	// Use the pinned JSZip directory reader that loadAsync uses. The push
	// limit stops duplicate raw records before JSZip builds a name-keyed map.
	const directory = new ZipEntries({ decodeFileName: () => "" })
	directory.files.push = (...files) => {
		if (directory.files.length + files.length > MAX_ENTRIES) {
			throw new Error("Office archive has more than 2048 entries.")
		}
		return Array.prototype.push.apply(directory.files, files)
	}
	directory.prepareReader(source)
	// Pinned JSZip can loop forever when a ZIP64 extra field has a negative
	// length. Reject it before the reader can move backward.
	const readData = directory.reader.readData.bind(directory.reader)
	directory.reader.readData = (size) => {
		if (size < 0) throw new Error("Office archive has an invalid ZIP directory.")
		return readData(size)
	}
	directory.readEndOfCentral()
	directory.readCentralDir()
}

export async function checkOfficeArchive(source: Buffer): Promise<void> {
	if (source.length > MAX_ARCHIVE_BYTES) {
		throw new Error("Office archive exceeds the 32 MiB input limit.")
	}

	// Count raw outer records before JSZip folds entries with duplicate names.
	checkRawEntries(source)

	// The pinned parsers also use JSZip. Check the entries they will decompress.
	const archive = await JSZip.loadAsync(source)
	let expandedBytes = 0
	let compressedWork = 0
	for (const entry of Object.values(archive.files)) {
		if (entry.dir) continue
		// JSZip stores the byte span it will inflate on each nodeStream call.
		// Reused local offsets can otherwise multiply work beyond the input size.
		const data = (entry as typeof entry & { _data?: unknown })._data
		// JSZip turns a loaded zero-byte entry into a Promise for empty data.
		const compressedSize =
			data instanceof Promise ? 0 : (data as { compressedSize?: unknown } | undefined)?.compressedSize
		if (typeof compressedSize !== "number" || !Number.isSafeInteger(compressedSize) || compressedSize < 0) {
			throw new Error("Office archive has no valid compressed size.")
		}
		compressedWork += compressedSize
		if (compressedWork > source.length) {
			throw new Error("Office archive exceeds the compressed work limit.")
		}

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
