import ExcelJS from "exceljs"
import { extractTextFromXLSX, formatWorkbook } from "../extract-text-from-xlsx"
import { extractTextFromFileWithMetadata } from "../extract-text"

describe("XLSX buffer decoding", () => {
	it("preserves empty columns in a populated row from real XLSX bytes", async () => {
		const workbook = new ExcelJS.Workbook()
		const worksheet = workbook.addWorksheet("Sparse")
		worksheet.getCell("A1").value = null
		worksheet.getCell("B1").value = "middle"
		worksheet.getCell("D1").value = "end"

		const expected = "--- Sheet: Sparse ---\n\tmiddle\t\tend"
		expect(formatWorkbook(workbook)).toBe(expected)
		expect(worksheet.getRow(1).findCell(3)).toBeUndefined()
		const source = Buffer.from(await workbook.xlsx.writeBuffer())
		expect(await extractTextFromXLSX(source)).toBe(expected)
	})

	it("decodes only the selected buffer view when another workbook follows in the backing buffer", async () => {
		const approved = new ExcelJS.Workbook()
		const worksheet = approved.addWorksheet("Selected")
		worksheet.getCell("A1").value = "approved cell"
		worksheet.getCell("B1").value = 42
		const approvedBytes = Buffer.from(await approved.xlsx.writeBuffer())

		const unapproved = new ExcelJS.Workbook()
		unapproved.addWorksheet("Unapproved").getCell("A1").value = "outside selected bytes"
		const unapprovedBytes = Buffer.from(await unapproved.xlsx.writeBuffer())
		const prefix = Buffer.from("unapproved prefix")
		const backing = Buffer.concat([prefix, approvedBytes, unapprovedBytes])
		const source = backing.subarray(prefix.length, prefix.length + approvedBytes.length)

		// Passing source.buffer would expose the later, unapproved ZIP archive to the decoder.
		expect(source.byteOffset).toBeGreaterThan(0)
		expect(source.byteLength).toBeLessThan(source.buffer.byteLength)
		expect(await extractTextFromXLSX(source)).toBe("--- Sheet: Selected ---\napproved cell\t42")
	})

	it("rejects invalid workbook bytes instead of returning empty workbook text", async () => {
		await expect(extractTextFromXLSX(Buffer.from("not an XLSX archive"))).rejects.toThrow()
	})
})

describe("formatWorkbook", () => {
	describe("basic functionality", () => {
		it("should extract text with proper formatting", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = "Hello"
			worksheet.getCell("B1").value = "World"
			worksheet.getCell("A2").value = "Test"
			worksheet.getCell("B2").value = 123

			const result = formatWorkbook(workbook)

			expect(result).toContain("--- Sheet: Sheet1 ---")
			expect(result).toContain("Hello\tWorld")
			expect(result).toContain("Test\t123")
		})

		it("should skip rows with no content", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = "Row 1"
			// Row 2 is completely empty
			worksheet.getCell("A3").value = "Row 3"

			const result = formatWorkbook(workbook)

			expect(result).toContain("Row 1")
			expect(result).toContain("Row 3")
			// Should not contain empty rows
			expect(result).not.toMatch(/\n\t*\n/)
		})
	})

	describe("sheet handling", () => {
		it("should process multiple sheets", () => {
			const workbook = new ExcelJS.Workbook()

			const sheet1 = workbook.addWorksheet("First Sheet")
			sheet1.getCell("A1").value = "Sheet 1 Data"

			const sheet2 = workbook.addWorksheet("Second Sheet")
			sheet2.getCell("A1").value = "Sheet 2 Data"

			const result = formatWorkbook(workbook)

			expect(result).toContain("--- Sheet: First Sheet ---")
			expect(result).toContain("Sheet 1 Data")
			expect(result).toContain("--- Sheet: Second Sheet ---")
			expect(result).toContain("Sheet 2 Data")
		})

		it("should skip hidden sheets", () => {
			const workbook = new ExcelJS.Workbook()

			const visibleSheet = workbook.addWorksheet("Visible Sheet")
			visibleSheet.getCell("A1").value = "Visible Data"

			const hiddenSheet = workbook.addWorksheet("Hidden Sheet")
			hiddenSheet.getCell("A1").value = "Hidden Data"
			hiddenSheet.state = "hidden"

			const result = formatWorkbook(workbook)

			expect(result).toContain("--- Sheet: Visible Sheet ---")
			expect(result).toContain("Visible Data")
			expect(result).not.toContain("--- Sheet: Hidden Sheet ---")
			expect(result).not.toContain("Hidden Data")
		})

		it("should skip very hidden sheets", () => {
			const workbook = new ExcelJS.Workbook()

			const visibleSheet = workbook.addWorksheet("Visible Sheet")
			visibleSheet.getCell("A1").value = "Visible Data"

			const veryHiddenSheet = workbook.addWorksheet("Very Hidden Sheet")
			veryHiddenSheet.getCell("A1").value = "Very Hidden Data"
			veryHiddenSheet.state = "veryHidden"

			const result = formatWorkbook(workbook)

			expect(result).toContain("--- Sheet: Visible Sheet ---")
			expect(result).toContain("Visible Data")
			expect(result).not.toContain("--- Sheet: Very Hidden Sheet ---")
			expect(result).not.toContain("Very Hidden Data")
		})
	})

	describe("formatCellValue logic", () => {
		it("should handle null and undefined values", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = "Before"
			worksheet.getCell("A2").value = null
			worksheet.getCell("A3").value = undefined
			worksheet.getCell("A4").value = "After"

			const result = formatWorkbook(workbook)

			expect(result).toContain("Before")
			expect(result).toContain("After")
			// Should handle null/undefined as empty strings
			const lines = result.split("\n")
			const dataLines = lines.filter((line) => !line.startsWith("---") && line.trim())
			expect(dataLines).toHaveLength(2) // Only 'Before' and 'After' should create content
		})

		it("should format dates correctly", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			const testDate = new Date("2023-12-25")
			worksheet.getCell("A1").value = testDate

			const result = formatWorkbook(workbook)

			expect(result).toContain("2023-12-25")
		})

		it("should handle error values", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = { error: "#DIV/0!" }

			const result = formatWorkbook(workbook)

			expect(result).toContain("[Error: #DIV/0!]")
		})

		it("should handle rich text", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = {
				richText: [{ text: "Hello " }, { text: "World", font: { bold: true } }],
			}

			const result = formatWorkbook(workbook)

			expect(result).toContain("Hello World")
		})

		it("should handle hyperlinks", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = {
				text: "Roo Code",
				hyperlink: "https://roocode.com/",
			}

			const result = formatWorkbook(workbook)

			expect(result).toContain("Roo Code (https://roocode.com/)")
		})

		it("should handle formulas with and without results", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			worksheet.getCell("A1").value = { formula: "A2+A3", result: 30 }
			worksheet.getCell("A2").value = { formula: "SUM(B1:B10)" }

			const result = formatWorkbook(workbook)

			expect(result).toContain("30") // Formula with result
			expect(result).toContain("[Formula: SUM(B1:B10)]") // Formula without result
		})
	})

	describe("edge cases", () => {
		it("includes row 50000, marks row 50001 as truncated, and still formats the next sheet", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Large")
			worksheet.getCell("A50000").value = "last included row"
			worksheet.getCell("A50001").value = "excluded row content"
			worksheet.getCell("A50002").value = "also excluded"
			workbook.addWorksheet("Next").getCell("A1").value = "next sheet content"

			expect(formatWorkbook(workbook)).toBe(
				"--- Sheet: Large ---\nlast included row\n[... truncated at row 50001 ...]\n\n" +
					"--- Sheet: Next ---\nnext sheet content",
			)
		})

		it("should handle empty workbook", () => {
			const workbook = new ExcelJS.Workbook()
			workbook.addWorksheet("Empty Sheet")

			const result = formatWorkbook(workbook)

			expect(result).toContain("--- Sheet: Empty Sheet ---")
			expect(result.trim()).toBe("--- Sheet: Empty Sheet ---")
		})

		it("should handle workbook with only empty cells", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Sheet1")

			// Set cells but leave them empty
			worksheet.getCell("A1").value = ""
			worksheet.getCell("B1").value = ""

			const result = formatWorkbook(workbook)

			expect(result).toContain("--- Sheet: Sheet1 ---")
			// Should not contain any data rows since empty strings don't count as content
			const lines = result.split("\n").filter((line) => line.trim() && !line.startsWith("---"))
			expect(lines).toHaveLength(0)
		})
	})

	describe("workbook formatting limits", () => {
		it("does not create missing rows while scanning a sparse sheet", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Sparse rows")
			sheet.getCell("A50000").value = "last row"

			expect(sheet.findRow(1)).toBeUndefined()
			expect(formatWorkbook(workbook)).toContain("last row")
			expect(sheet.findRow(1)).toBeUndefined()
		})

		it("does not mark a styled blank row past the row limit as truncated", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Styled tail")
			sheet.getCell("A1").value = "kept"
			sheet.getCell("A60000").font = { bold: true }

			expect(formatWorkbook(workbook)).toBe("--- Sheet: Styled tail ---\nkept")
		})

		it("charges styled blank rows after the row limit", async () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Styled tail")
			sheet.getCell("A1").value = "kept"
			for (let row = 50001; row <= 50016; row++) {
				sheet.getCell(`XFD${row}`).font = { bold: true }
			}
			workbook.addWorksheet("Later").getCell("A1").value = "must not appear"

			const source = Buffer.from(await workbook.xlsx.writeBuffer())
			const result = await extractTextFromXLSX(source)
			expect(result).toBe("--- Sheet: Styled tail ---\nkept\n[... workbook text truncated ...]")
		})

		it("reports the first populated row beyond the row limit", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Sparse tail")
			sheet.getCell("A100000").value = "excluded"

			expect(formatWorkbook(workbook)).toBe("--- Sheet: Sparse tail ---\n[... truncated at row 100000 ...]")
		})

		it("does not probe every missing row above the row limit", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("High row")
			sheet.getCell("A1048576").value = "excluded"
			const findRow = sheet.findRow.bind(sheet)
			let calls = 0
			sheet.findRow = (rowNumber) => {
				calls++
				return findRow(rowNumber)
			}

			expect(formatWorkbook(workbook)).toBe("--- Sheet: High row ---\n[... truncated at row 1048576 ...]")
			expect(calls).toBeLessThanOrEqual(50000)
		})

		it("charges styled blank rows before scanning a later populated row", async () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Styled blanks")
			for (let row = 1; row <= 16; row++) {
				const cell = sheet.getCell(`XFD${row}`)
				cell.value = null
				cell.font = { bold: true }
			}
			sheet.getCell("A17").value = "must not be read"

			const source = Buffer.from(await workbook.xlsx.writeBuffer())
			const result = await extractTextFromXLSX(source)
			expect(result).toBe("--- Sheet: Styled blanks ---\n[... workbook text truncated ...]")
		})

		it("counts sparse column spans toward the workbook cell budget", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Sparse")
			for (let row = 1; row <= 16; row++) {
				sheet.getCell(`XFD${row}`).value = "end"
			}

			const result = formatWorkbook(workbook)
			expect(result.match(/end/g)).toHaveLength(15)
			expect(result).toContain("[... workbook text truncated ...]")
		})

		it("counts cells across sheets even in rows that emit no text", () => {
			const workbook = new ExcelJS.Workbook()
			const blankRow = Array<string>(500).fill("")
			for (const name of ["First", "Second"]) {
				const sheet = workbook.addWorksheet(name)
				sheet.addRows(Array.from({ length: 250 }, () => blankRow))
			}
			workbook.getWorksheet("First")!.getCell("A1").value = "kept"
			workbook.getWorksheet("Second")!.getCell("A251").value = "omitted"
			workbook.addWorksheet("Later")

			expect(formatWorkbook(workbook)).toBe(
				`--- Sheet: First ---\nkept${"\t".repeat(499)}\n\n--- Sheet: Second ---\n[... workbook text truncated ...]`,
			)
		})

		it("caps total text across sheets and keeps complete rows", () => {
			const workbook = new ExcelJS.Workbook()
			const value = "a".repeat(32_000)
			for (const name of ["First", "Second"]) {
				const sheet = workbook.addWorksheet(name)
				sheet.addRows(Array.from({ length: 17 }, () => [value]))
			}
			workbook.addWorksheet("Later")

			const result = formatWorkbook(workbook)
			expect(result.length).toBeLessThanOrEqual(1024 * 1024)
			expect(result.split("\n")).toEqual([
				"--- Sheet: First ---",
				...Array<string>(17).fill(value),
				"",
				"--- Sheet: Second ---",
				...Array<string>(15).fill(value),
				"[... workbook text truncated ...]",
			])
		})

		it("skips a long blank row and keeps later text that fits", async () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Near limit")
			for (let row = 0; row < 32; row++) sheet.addRow(["x".repeat(32_000)])
			sheet.addRow([" ".repeat(25_000)])
			sheet.addRow(["total: 42"])

			const source = Buffer.from(await workbook.xlsx.writeBuffer())
			const result = await extractTextFromXLSX(source)
			expect(result).toContain("total: 42")
			expect(result).not.toContain("[... workbook text truncated ...]")
		})

		it("preserves trailing fields in the last accepted row before truncation", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("Fields")
			sheet.getCell("A1").value = "a"
			sheet.getCell("D1").font = { bold: true }
			sheet.getCell("A2").value = "b"
			sheet.getCell("A3").value = "x".repeat(1024 * 1024)

			const result = formatWorkbook(workbook)
			expect(result).toBe("--- Sheet: Fields ---\na\t\t\t\nb\n[... workbook text truncated ...]")
		})

		it("rethrows invalid cell values instead of reporting truncation", () => {
			const workbook = new ExcelJS.Workbook()
			workbook.addWorksheet("Invalid").getCell("A1").value = new Date(Number.NaN)
			expect(() => formatWorkbook(workbook)).toThrow(RangeError)
		})

		it("reserves notice space at the exact output boundary", () => {
			const workbook = new ExcelJS.Workbook()
			const sheet = workbook.addWorksheet("A")
			const header = "--- Sheet: A ---\n"
			const notice = "[... workbook text truncated ...]"
			const value = "x".repeat(1024 * 1024 - notice.length - 1 - header.length - 1)
			sheet.addRow([value])
			workbook.addWorksheet("Later")

			const result = formatWorkbook(workbook)
			expect(result.startsWith(`${header}${value}\n`)).toBe(true)
			expect(result.endsWith(notice)).toBe(true)
			expect(result.length).toBe(1024 * 1024 - 1)
		})
	})

	describe("workbook formatting and path adapter", () => {
		it("should work with workbook objects", () => {
			const workbook = new ExcelJS.Workbook()
			const worksheet = workbook.addWorksheet("Test")
			worksheet.getCell("A1").value = "Test Data"

			const result = formatWorkbook(workbook)

			expect(result).toContain("Test Data")
		})

		it("should reject invalid file paths", async () => {
			await expect(extractTextFromFileWithMetadata("/non/existent/file.xlsx")).rejects.toThrow()
		})
	})
})
