import { spawnSync } from "node:child_process"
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

it("accepts exactly 2048 outer ZIP entries", async () => {
	const zip = new JSZip()
	for (let index = 0; index < 2048; index++) zip.file(`entry-${index}`, "")
	await expect(checkOfficeArchive(await zip.generateAsync({ type: "nodebuffer" }))).resolves.toBeUndefined()
})

it("does not count a stored attachment's ZIP directory as outer entries", async () => {
	const nested = new JSZip()
	for (let index = 0; index < 2048; index++) nested.file(`nested-${index}`, "")
	const outer = new JSZip()
	outer.file("word/document.xml", "<document/>")
	outer.file("word/media/attachment.zip", await nested.generateAsync({ type: "nodebuffer" }))
	const archive = await outer.generateAsync({ type: "nodebuffer", compression: "STORE" })
	expect(Object.keys((await JSZip.loadAsync(archive)).files)).toHaveLength(4)
	await expect(checkOfficeArchive(archive)).resolves.toBeUndefined()
})

it("accepts outer entries in a ZIP64 central directory", async () => {
	const zip = new JSZip()
	zip.file("document.xml", "<document/>")
	const standard = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
	const endOffset = standard.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
	const end = standard.subarray(endOffset)
	const zip64End = Buffer.alloc(56)
	zip64End.writeUInt32LE(0x06064b50, 0)
	zip64End.writeBigUInt64LE(44n, 4)
	zip64End.writeUInt16LE(45, 12)
	zip64End.writeUInt16LE(45, 14)
	zip64End.writeBigUInt64LE(BigInt(end.readUInt16LE(10)), 32)
	zip64End.writeBigUInt64LE(BigInt(end.readUInt32LE(12)), 40)
	zip64End.writeBigUInt64LE(BigInt(end.readUInt32LE(16)), 48)
	const locator = Buffer.alloc(20)
	locator.writeUInt32LE(0x07064b50, 0)
	locator.writeBigUInt64LE(BigInt(endOffset), 8)
	locator.writeUInt32LE(1, 16)
	const sentinel = Buffer.from(end)
	sentinel.writeUInt16LE(0xffff, 8)
	sentinel.writeUInt16LE(0xffff, 10)
	sentinel.writeUInt32LE(0xffffffff, 12)
	sentinel.writeUInt32LE(0xffffffff, 16)
	const archive = Buffer.concat([standard.subarray(0, endOffset), zip64End, locator, sentinel])
	expect(Object.keys((await JSZip.loadAsync(archive)).files)).toHaveLength(1)
	await expect(checkOfficeArchive(archive)).resolves.toBeUndefined()
})

it("accepts an outer archive with a prepended ZIP stub", async () => {
	const zip = new JSZip()
	zip.file("document.xml", "<document/>")
	const archive = Buffer.concat([Buffer.from("ZIP-STUB"), await zip.generateAsync({ type: "nodebuffer" })])
	await expect(checkOfficeArchive(archive)).resolves.toBeUndefined()
})

it("counts central records that JSZip reads past a declared directory end", async () => {
	const zip = new JSZip()
	zip.file("payload", "A")
	const standard = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
	const centralStart = standard.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
	const endStart = standard.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
	const record = standard.subarray(centralStart, endStart)
	const crossingRecord = Buffer.alloc(47)
	record.copy(crossingRecord, 0, 0, 12)
	const embeddedEnd = Buffer.alloc(22)
	embeddedEnd.writeUInt32LE(0x06054b50, 0)
	embeddedEnd.writeUInt16LE(1, 8)
	embeddedEnd.writeUInt16LE(1, 10)
	embeddedEnd.writeUInt32LE(record.length + 12, 12)
	embeddedEnd.writeUInt32LE(65536, 16)
	embeddedEnd.copy(crossingRecord, 12)
	const archive = Buffer.concat([
		standard.subarray(0, centralStart),
		Buffer.alloc(65536 - centralStart),
		record,
		crossingRecord,
		...Array.from({ length: 2047 }, () => record),
		Buffer.alloc(4),
	])
	expect(Object.keys((await JSZip.loadAsync(archive)).files)).toHaveLength(1)
	await expect(checkOfficeArchive(archive)).rejects.toThrow("more than 2048 entries")
})

it("uses JSZip's ZIP64 locator interpretation before counting raw entries", async () => {
	const zip = new JSZip()
	zip.file("payload", "A")
	const standard = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
	const centralStart = standard.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
	const endStart = standard.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
	const record = standard.subarray(centralStart, endStart)
	const rawCount = 2049
	const realEndOffset = centralStart + rawCount * record.length
	const decoyOffset = realEndOffset + 56
	const zip64End = (size: number, offset: number) => {
		const result = Buffer.alloc(56)
		result.writeUInt32LE(0x06064b50, 0)
		result.writeBigUInt64LE(44n, 4)
		result.writeUInt16LE(45, 12)
		result.writeUInt16LE(45, 14)
		result.writeBigUInt64LE(BigInt(rawCount), 32)
		result.writeBigUInt64LE(BigInt(size), 40)
		result.writeBigUInt64LE(BigInt(offset), 48)
		return result
	}
	const locator = Buffer.alloc(20)
	locator.writeUInt32LE(0x07064b50, 0)
	locator.writeBigUInt64LE(BigInt(realEndOffset) + (1n << 32n), 8)
	locator.writeUInt32LE(1, 16)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(0xffff, 8)
	end.writeUInt16LE(0xffff, 10)
	end.writeUInt32LE(0xffffffff, 12)
	end.writeUInt32LE(0xffffffff, 16)
	const archive = Buffer.concat([
		standard.subarray(0, centralStart),
		...Array.from({ length: rawCount }, () => record),
		zip64End(rawCount * record.length + 56 + record.length, centralStart),
		record,
		zip64End(record.length, decoyOffset),
		locator,
		end,
	])
	expect(Object.keys((await JSZip.loadAsync(archive)).files)).toHaveLength(1)
	await expect(checkOfficeArchive(archive)).rejects.toThrow("more than 2048 entries")
})

it("rejects a ZIP64 extra field with a negative length without hanging", () => {
	const zip64End = Buffer.alloc(62)
	zip64End.writeUInt32LE(0x06064b50, 0)
	zip64End.writeBigUInt64LE(50n, 4)
	zip64End.writeUInt16LE(45, 12)
	zip64End.writeUInt16LE(45, 14)
	zip64End.writeUInt32LE(0xfffffffa, 58)
	const locator = Buffer.alloc(20)
	locator.writeUInt32LE(0x07064b50, 0)
	locator.writeUInt32LE(1, 16)
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(0xffff, 8)
	end.writeUInt16LE(0xffff, 10)
	end.writeUInt32LE(0xffffffff, 12)
	end.writeUInt32LE(0xffffffff, 16)
	const archive = Buffer.concat([zip64End, locator, end])
	const code = `import { checkOfficeArchive } from "./integrations/misc/check-office-archive.ts";
		try { await checkOfficeArchive(Buffer.from("${archive.toString("base64")}", "base64")); process.exitCode = 1; }
		catch (error) { if (error.message === "Office archive has an invalid ZIP directory.") console.log("rejected"); else throw error; }`
	const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
		cwd: process.cwd(),
		encoding: "utf8",
		timeout: 4000,
	})
	expect(result.error).toBeUndefined()
	expect(result.status).toBe(0)
	expect(result.stdout).toContain("rejected")
})

it("accepts a 32 MiB ZIP input and rejects one byte more", async () => {
	const zip = new JSZip()
	zip.file("payload", Buffer.alloc(1))
	const sample = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
	zip.file("payload", Buffer.alloc(32 * MIB - (sample.length - 1)))
	const archive = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" })
	expect(archive.length).toBe(32 * MIB)
	await expect(checkOfficeArchive(archive)).resolves.toBeUndefined()
	await expect(checkOfficeArchive(Buffer.concat([archive, Buffer.from([0])]))).rejects.toThrow("32 MiB input limit")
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
