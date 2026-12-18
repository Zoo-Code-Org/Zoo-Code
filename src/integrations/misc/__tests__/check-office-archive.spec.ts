import { Readable } from "node:stream"
import ExcelJS from "exceljs"
import JSZip from "jszip"
import mammoth from "mammoth"
import { checkOfficeArchive } from "../check-office-archive"
import { extractTextFromBuffer } from "../extract-text"

describe("Office archive budgets", () => {
	afterEach(() => vi.restoreAllMocks())

	function mockEntries(count: number, mebibytesPerEntry: number) {
		const archive = new JSZip()
		const chunk = Buffer.alloc(1024 * 1024)
		const emitChunk = vi.fn()
		const openEntry = vi.fn(() =>
			Readable.from(
				(function* () {
					for (let i = 0; i < mebibytesPerEntry; i++) {
						emitChunk()
						yield chunk
					}
				})(),
				{ objectMode: false },
			),
		)
		for (let i = 0; i < count; i++) {
			const name = `entry-${i}`
			archive.file(name, "")
			vi.spyOn(archive.files[name], "nodeStream").mockImplementation(openEntry)
		}
		vi.spyOn(JSZip, "loadAsync").mockResolvedValue(archive)
		return { openEntry, emitChunk }
	}

	it.each([".docx", ".xlsx"])("stops reading an oversized %s entry before document parsing", async (extension) => {
		const source = Buffer.from("source")
		const { openEntry, emitChunk } = mockEntries(2, 16)
		const wordParser = vi.spyOn(mammoth, "extractRawText")
		const workbookParser = vi.spyOn(ExcelJS.Workbook.prototype, "xlsx", "get")

		await expect(extractTextFromBuffer(source, `document${extension}`)).rejects.toThrow("8 MiB expanded size limit")
		expect(wordParser).not.toHaveBeenCalled()
		expect(workbookParser).not.toHaveBeenCalled()
		expect(openEntry).toHaveBeenCalledTimes(1)
		expect(emitChunk.mock.calls.length).toBeLessThan(16)
	})

	it("counts output across entries that individually fit", async () => {
		const { openEntry } = mockEntries(6, 8)

		await expect(checkOfficeArchive(Buffer.from("source"))).rejects.toThrow("32 MiB total expanded size limit")
		expect(openEntry).toHaveBeenCalledTimes(5)
	})

	it("checks the entry count before starting decompression", async () => {
		const { openEntry } = mockEntries(2049, 0)

		await expect(checkOfficeArchive(Buffer.from("source"))).rejects.toThrow("more than 2048 entries")
		expect(openEntry).not.toHaveBeenCalled()
	})
})
