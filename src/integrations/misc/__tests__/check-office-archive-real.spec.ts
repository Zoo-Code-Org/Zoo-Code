import JSZip from "jszip"
import ExcelJS from "exceljs"
import mammoth from "mammoth"

import { checkOfficeArchive } from "../check-office-archive"
import { extractTextFromBuffer } from "../extract-text"

const MIB = 1024 * 1024

async function zipWithEntry(size: number): Promise<Buffer> {
	const zip = new JSZip()
	zip.file("document.xml", Buffer.alloc(size))
	return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
}

it("accepts one real ZIP entry larger than 8 MiB within the total budget", async () => {
	await expect(checkOfficeArchive(await zipWithEntry(9 * MIB))).resolves.toBeUndefined()
})

it.each([
	{ size: 32 * MIB, accepted: true },
	{ size: 32 * MIB + 1, accepted: false },
])("checks the real expanded ZIP stream at $size bytes", async ({ size, accepted }) => {
	const archive = await zipWithEntry(size)
	if (accepted) {
		await expect(checkOfficeArchive(archive)).resolves.toBeUndefined()
	} else {
		await expect(checkOfficeArchive(archive)).rejects.toThrow("32 MiB total expanded size limit")
	}
})

it("counts expanded bytes across real ZIP entries", async () => {
	const zip = new JSZip()
	zip.file("first.xml", Buffer.alloc(16 * MIB))
	zip.file("second.xml", Buffer.alloc(16 * MIB))
	zip.file("third.xml", Buffer.from("extra byte"))
	const archive = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" })
	await expect(checkOfficeArchive(archive)).rejects.toThrow("32 MiB total expanded size limit")
})

it("counts duplicate raw ZIP entries before document parsing", async () => {
	const zip = new JSZip()
	for (let index = 0; index < 2049; index++) zip.file(`entry-${index.toString().padStart(4, "0")}`, "")
	const archive = await zip.generateAsync({ type: "nodebuffer" })
	const duplicate = Buffer.from("entry-2048")
	const first = Buffer.from("entry-0000")
	let replacements = 0
	for (let offset = archive.indexOf(duplicate); offset !== -1; offset = archive.indexOf(duplicate, offset + 1)) {
		first.copy(archive, offset)
		replacements++
	}
	expect(replacements).toBe(2) // Local header and central directory.
	await expect(checkOfficeArchive(archive)).rejects.toThrow("more than 2048 entries")
})

it("rejects repeated compressed data before inflating it twice", async () => {
	const body = Buffer.alloc(5 * 20000, Buffer.from([0, 0, 0, 0xff, 0xff]))
	const lastBlock = Buffer.from([1, 1, 0, 0xfe, 0xff, 0x41])
	const local = Buffer.alloc(34)
	local.writeUInt32LE(0x04034b50, 0)
	local.writeUInt16LE(20, 4)
	local.writeUInt16LE(8, 8)
	local.writeUInt32LE(0xd3d99e8b, 14) // CRC32 of "A".
	local.writeUInt32LE(body.length + lastBlock.length, 18)
	local.writeUInt32LE(1, 22)
	local.writeUInt16LE(4, 26)
	Buffer.from("base").copy(local, 30)

	const records = ["one1", "two2"].map((name) => {
		const extra = Buffer.alloc(13)
		extra.writeUInt16LE(0x7075, 0) // ZIP Unicode Path field.
		extra.writeUInt16LE(9, 2)
		extra.writeUInt8(1, 4)
		extra.writeUInt32LE(0xc0b4fe61, 5) // CRC32 of local name "base".
		Buffer.from(name).copy(extra, 9)
		const record = Buffer.alloc(46)
		record.writeUInt32LE(0x02014b50, 0)
		record.writeUInt16LE(20, 4)
		record.writeUInt16LE(20, 6)
		record.writeUInt16LE(8, 10)
		record.writeUInt32LE(0xd3d99e8b, 16)
		record.writeUInt32LE(body.length + lastBlock.length, 20)
		record.writeUInt32LE(1, 24)
		record.writeUInt16LE(name.length, 28)
		record.writeUInt16LE(extra.length, 30)
		return Buffer.concat([record, Buffer.from(name), extra])
	})
	const directory = Buffer.concat(records)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(2, 8)
	end.writeUInt16LE(2, 10)
	end.writeUInt32LE(directory.length, 12)
	end.writeUInt32LE(local.length + body.length + lastBlock.length, 16)
	const archive = Buffer.concat([local, body, lastBlock, directory, end])
	expect(Object.keys((await JSZip.loadAsync(archive)).files)).toHaveLength(2)
	await expect(checkOfficeArchive(archive)).rejects.toThrow("compressed work limit")
})

it("accepts a real ZIP with an empty entry", async () => {
	const zip = new JSZip()
	zip.file("empty.xml", "")
	await expect(checkOfficeArchive(await zip.generateAsync({ type: "nodebuffer" }))).resolves.toBeUndefined()
})

it.each([".docx", ".xlsx"])("rejects a real oversized %s archive before its document parser", async (extension) => {
	const archive = await zipWithEntry(32 * MIB + 1)
	const wordParser = vi.spyOn(mammoth, "extractRawText")
	const workbookParser = vi.spyOn(ExcelJS.Workbook.prototype, "xlsx", "get")

	await expect(extractTextFromBuffer(archive, `document${extension}`)).rejects.toThrow(
		"32 MiB total expanded size limit",
	)
	expect(wordParser).not.toHaveBeenCalled()
	expect(workbookParser).not.toHaveBeenCalled()
	vi.restoreAllMocks()
})
