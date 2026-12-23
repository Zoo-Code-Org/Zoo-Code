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
