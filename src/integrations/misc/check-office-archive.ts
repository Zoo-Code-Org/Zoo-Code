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
const ZIP64_LOCATOR_SIGNATURE = Buffer.from([0x50, 0x4b, 0x06, 0x07])

function countOuterEntries(source: Buffer): number {
	// Match the pinned JSZip reader's end record and central-directory start.
	const end = source.lastIndexOf(END_SIGNATURE)
	if (end < 0 || end + 22 > source.length) return 0 // JSZip reports an invalid archive.
	let directorySize = source.readUInt32LE(end + 12)
	let directoryOffset = source.readUInt32LE(end + 16)
	let trailerSize = 0
	const zip64 =
		source.readUInt16LE(end + 4) === 0xffff ||
		source.readUInt16LE(end + 6) === 0xffff ||
		source.readUInt16LE(end + 8) === 0xffff ||
		source.readUInt16LE(end + 10) === 0xffff ||
		directorySize === 0xffffffff ||
		directoryOffset === 0xffffffff
	if (zip64) {
		// JSZip uses the locator first, then searches for the last ZIP64 record.
		const locator = source.lastIndexOf(ZIP64_LOCATOR_SIGNATURE)
		if (locator < 0 || locator + 20 > source.length) {
			throw new Error("Office archive has an invalid ZIP64 directory.")
		}
		const selectedOffset = source.readBigUInt64LE(locator + 8)
		const selected = selectedOffset <= BigInt(source.length - 4) ? Number(selectedOffset) : -1
		const zip64End =
			selected >= 0 && source.subarray(selected, selected + 4).equals(ZIP64_END_SIGNATURE)
				? selected
				: source.lastIndexOf(ZIP64_END_SIGNATURE)
		if (zip64End < 0 || zip64End + 56 > source.length) {
			throw new Error("Office archive has an invalid ZIP64 directory.")
		}
		const recordSize = source.readBigUInt64LE(zip64End + 4)
		const size = source.readBigUInt64LE(zip64End + 40)
		const offset = source.readBigUInt64LE(zip64End + 48)
		if (recordSize > BigInt(source.length) || size > BigInt(source.length) || offset > BigInt(source.length)) {
			throw new Error("Office archive has an invalid ZIP64 directory.")
		}
		directorySize = Number(size)
		directoryOffset = Number(offset)
		trailerSize = 20 + 12 + Number(recordSize)
	}
	const extraBytes = end - directoryOffset - directorySize - trailerSize
	if (extraBytes < 0) throw new Error("Office archive has an invalid ZIP directory.")
	let offset = directoryOffset + extraBytes
	let entries = 0
	// JSZip walks until the signature changes, even past the declared size.
	while (offset + 4 <= source.length && source.subarray(offset, offset + 4).equals(CENTRAL_DIRECTORY_SIGNATURE)) {
		if (++entries > MAX_ENTRIES) throw new Error("Office archive has more than 2048 entries.")
		if (offset + 46 > source.length) throw new Error("Office archive has an invalid ZIP directory.")
		offset +=
			46 + source.readUInt16LE(offset + 28) + source.readUInt16LE(offset + 30) + source.readUInt16LE(offset + 32)
		if (offset > source.length) throw new Error("Office archive has an invalid ZIP directory.")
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
