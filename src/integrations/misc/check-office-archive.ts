import { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import JSZip from "jszip"

const MIB = 1024 * 1024
const MAX_ARCHIVE_BYTES = 32 * MIB
const MAX_ENTRIES = 2048
const MAX_EXPANDED_BYTES = 32 * MIB
const CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02])
const END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06])
const ZIP64_END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x06, 0x06])

function countOuterEntries(source: Buffer): number {
	// Use the same last end record as pinned JSZip. Its directory starts at
	// end minus size, including the adjustment for a prepended ZIP stub.
	const end = source.lastIndexOf(END_SIGNATURE)
	if (end < 0 || end + 22 > source.length) return 0 // JSZip reports an invalid archive.
	let directoryEnd = end
	let directorySize = source.readUInt32LE(end + 12)
	const zip64 =
		source.readUInt16LE(end + 4) === 0xffff ||
		source.readUInt16LE(end + 6) === 0xffff ||
		source.readUInt16LE(end + 8) === 0xffff ||
		source.readUInt16LE(end + 10) === 0xffff ||
		directorySize === 0xffffffff ||
		source.readUInt32LE(end + 16) === 0xffffffff
	if (zip64) {
		const zip64End = source.lastIndexOf(ZIP64_END_SIGNATURE, end - 1)
		if (zip64End < 0 || zip64End + 48 > end) {
			throw new Error("Office archive has an invalid ZIP64 directory.")
		}
		const size = source.readBigUInt64LE(zip64End + 40)
		if (size > BigInt(source.length)) throw new Error("Office archive has an invalid ZIP64 directory.")
		directorySize = Number(size)
		directoryEnd = zip64End
	}
	let offset = directoryEnd - directorySize
	if (offset < 0) throw new Error("Office archive has an invalid ZIP directory.")
	let entries = 0
	while (offset + 46 <= directoryEnd && source.subarray(offset, offset + 4).equals(CENTRAL_DIRECTORY_SIGNATURE)) {
		if (++entries > MAX_ENTRIES) throw new Error("Office archive has more than 2048 entries.")
		offset +=
			46 + source.readUInt16LE(offset + 28) + source.readUInt16LE(offset + 30) + source.readUInt16LE(offset + 32)
		if (offset > directoryEnd) throw new Error("Office archive has an invalid ZIP directory.")
	}
	return entries
}

export async function checkOfficeArchive(source: Buffer): Promise<void> {
	if (source.length > MAX_ARCHIVE_BYTES) {
		throw new Error("Office archive exceeds the 32 MiB input limit.")
	}

	// Count raw outer records before JSZip folds entries with duplicate names.
	const rawEntries = countOuterEntries(source)

	// The pinned parsers also use JSZip. Check the entries they will decompress.
	const archive = await JSZip.loadAsync(source)
	if (Object.keys(archive.files).length > rawEntries) {
		throw new Error("Office archive has an invalid ZIP directory.")
	}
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
