import ExcelJS from "exceljs"
import type { Buffer as NodeBuffer } from "node:buffer"

// ExcelJS 4.4.0 declares its Buffer as an ArrayBuffer, but its Node loader accepts
// Node Buffers directly. Correct that boundary without casts or copying the input.
declare module "exceljs" {
	interface Xlsx {
		load(buffer: NodeBuffer, options?: Partial<XlsxReadOptions>): Promise<Workbook>
	}
}

const ROW_LIMIT = 50000
// Bound both the sparse column spans ExcelJS scans and the text we retain across sheets.
const CELL_LIMIT = 250_000
const TEXT_LIMIT = 1024 * 1024
const WORKBOOK_TRUNCATED = "[... workbook text truncated ...]"

function formatCellValue(cell: ExcelJS.Cell): string {
	const value = cell.value
	if (value === null || value === undefined) {
		return ""
	}

	// Handle error values (#DIV/0!, #N/A, etc.)
	if (typeof value === "object" && "error" in value) {
		return `[Error: ${value.error}]`
	}

	// Handle dates - ExcelJS can parse them as Date objects
	if (value instanceof Date) {
		return value.toISOString().split("T")[0]
	}

	// Handle rich text
	if (typeof value === "object" && "richText" in value) {
		return value.richText.map((rt) => rt.text).join("")
	}

	// Handle hyperlinks
	if (typeof value === "object" && "text" in value && "hyperlink" in value) {
		return `${value.text} (${value.hyperlink})`
	}

	// Handle formulas - get the calculated result
	if (typeof value === "object" && "formula" in value) {
		if ("result" in value && value.result !== undefined && value.result !== null) {
			return value.result.toString()
		} else {
			return `[Formula: ${value.formula}]`
		}
	}

	return value.toString()
}

export async function extractTextFromXLSX(source: Buffer): Promise<string> {
	const workbook = new ExcelJS.Workbook()
	await workbook.xlsx.load(source)
	return formatWorkbook(workbook)
}

export function formatWorkbook(workbook: ExcelJS.Workbook): string {
	let excelText = ""
	let remainingCells = CELL_LIMIT
	const rowLimitReached = Symbol()
	const workbookLimitReached = Symbol()
	// Keep room for the truncation notice inside the text limit.
	const textLimit = TEXT_LIMIT - WORKBOOK_TRUNCATED.length - 1

	const append = (text: string) => {
		if (text.length > textLimit - excelText.length) {
			throw workbookLimitReached
		}
		excelText += text
	}

	try {
		for (const worksheet of workbook.worksheets) {
			if (worksheet.state === "hidden" || worksheet.state === "veryHidden") {
				continue
			}

			append(`--- Sheet: ${worksheet.name} ---\n`)

			// findRow skips gaps without creating them. eachRow filters styled blank
			// rows through hasValues before the cell budget can count them.
			for (let rowNumber = 1; rowNumber <= Math.min(worksheet.rowCount, ROW_LIMIT); rowNumber++) {
				const row = worksheet.findRow(rowNumber)
				if (!row) {
					continue
				}

				remainingCells -= row.cellCount
				if (remainingCells < 0) {
					throw workbookLimitReached
				}

				const remainingText = textLimit - excelText.length
				let rowText = ""
				let previousColumn = 1
				let hasContent = false
				row.eachCell((cell, column) => {
					const cellText = formatCellValue(cell)
					const gap = column - previousColumn
					if (gap + cellText.length > remainingText - rowText.length) {
						throw workbookLimitReached
					}
					rowText += "\t".repeat(gap) + cellText
					previousColumn = column
					hasContent ||= cellText.trim().length > 0
				})

				if (hasContent) {
					// Keep trailing empty fields if the row already has cells in those columns.
					const trailing = row.cellCount - previousColumn
					if (trailing + 1 > remainingText - rowText.length) {
						throw workbookLimitReached
					}
					append(rowText + "\t".repeat(trailing) + "\n")
				}
			}

			if (worksheet.rowCount > ROW_LIMIT) {
				try {
					// ExcelJS filters blank rows here. Throw to stop at the first data row.
					worksheet.eachRow((_row, rowNumber) => {
						if (rowNumber > ROW_LIMIT) {
							append(`[... truncated at row ${rowNumber} ...]\n`)
							throw rowLimitReached
						}
					})
				} catch (error) {
					if (error !== rowLimitReached) {
						throw error
					}
				}
			}

			append("\n")
		}
	} catch (error) {
		if (error !== workbookLimitReached) {
			throw error
		}
		return excelText.trimEnd() + "\n" + WORKBOOK_TRUNCATED
	}

	return excelText.trim()
}
