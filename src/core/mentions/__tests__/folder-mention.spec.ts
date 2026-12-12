// npx vitest core/mentions/__tests__/folder-mention.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import ExcelJS from "exceljs"

import { parseMentions } from "../index"
import type { RooIgnoreController } from "../../ignore/RooIgnoreController"

vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
	},
}))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

/**
 * Paths the hoisted extractor mock below rejects with a read error. Kept on
 * globalThis so the hoisted factory and the test body share one slot; unset
 * means every file uses the real extractor.
 */
const readRejects = globalThis as unknown as {
	__folderMentionRejectedPaths?: Set<string>
	/** Extra extensions the mocked getSupportedBinaryFormats reports as extractable. */
	__folderMentionExtraFormats?: Set<string>
	/** When it returns a result, the mocked extractor returns it for that path. */
	__folderMentionFakeExtract?: (filePath: string) =>
		| {
				content: string
				totalLines: number
				returnedLines: number
				wasTruncated: boolean
		  }
		| undefined
}

vi.mock("../../../integrations/misc/extract-text", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../integrations/misc/extract-text")>()
	return {
		...actual,
		extractTextFromFileWithMetadata: async (filePath: string, limit?: number) => {
			const fake = readRejects.__folderMentionFakeExtract?.(filePath)
			if (fake) {
				return fake
			}
			if (readRejects.__folderMentionRejectedPaths?.has(filePath)) {
				throw new Error(`EACCES: permission denied, open '${filePath}'`)
			}
			return actual.extractTextFromFileWithMetadata(filePath, limit)
		},
		getSupportedBinaryFormats: () => [
			...actual.getSupportedBinaryFormats(),
			...(readRejects.__folderMentionExtraFormats ?? []),
		],
	}
})

/** Writes a text file with `count` numbered, marker-prefixed lines. */
async function writeLines(dir: string, name: string, count: number, marker: string): Promise<void> {
	const lines = Array.from({ length: count }, (_, k) => `${marker}_LINE_${k + 1}`)
	await fs.writeFile(path.join(dir, name), `${lines.join("\n")}\n`, "utf8")
}

/** An allow-all ignore controller; tests widen it with deny rules. Provides validateAccess only. */
function allowAllController(): RooIgnoreController {
	return { validateAccess: () => true } as unknown as RooIgnoreController
}

/** Builds a folder named `dirName` inside cwd and returns its absolute path. */
async function makeFolder(cwd: string, dirName: string): Promise<string> {
	const dir = path.join(cwd, dirName)
	await fs.mkdir(dir, { recursive: true })
	return dir
}

describe("parseMentions - folder mention inline budget", () => {
	let cwd: string

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-folder-mention-"))
	})

	afterEach(async () => {
		await fs.rm(cwd, { recursive: true, force: true })
	})

	it("inlines a bounded sample of a large folder and names the skipped file as readable", async () => {
		const dir = await makeFolder(cwd, "pkg")
		for (const marker of ["A", "B", "C", "D", "E"]) {
			await writeLines(dir, `${marker.toLowerCase()}.txt`, 400, marker)
		}

		const result = await parseMentions("@/pkg/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The folder block exists and carries the listing with every file name.
		expect(block.type).toBe("folder")
		for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
			expect(block.content).toContain(name)
		}

		// Unfixed code inlines every line of every file (5 x 400); the budget
		// caps the sample at 250 lines per file and 1000 lines in total, so
		// exactly four files show their first line, every shown file stops at
		// its line 250, and line 251 never appears.
		expect(block.content.match(/_LINE_1\b/g) ?? []).toHaveLength(4)
		expect(block.content.match(/_LINE_250\b/g) ?? []).toHaveLength(4)
		expect(block.content).not.toContain("_LINE_251")
		expect(block.content).not.toContain("_LINE_400")

		// The total footprint of the block is bounded even though the folder
		// holds 2000 extracted lines.
		expect(block.content.length).toBeLessThan(60_000)

		// Exactly one file is skipped by the budget, and it stays readable:
		// the block names it and points at read_file.
		expect(block.content.match(/not inlined \(budget limit reached\)/g) ?? []).toHaveLength(1)
		expect(block.content).toContain("Use the read_file tool to read it")
	})

	it("caps a notebook's extracted lines that bypass the plain-text per-file cap", async () => {
		const dir = await makeFolder(cwd, "web")
		const cells = Array.from({ length: 150 }, (_, i) => ({
			cell_type: "code",
			source: [`cell ${i} prose\n`, `CELL${i}_TAIL`],
			metadata: {},
			outputs: [],
			execution_count: null,
		}))
		await fs.writeFile(
			path.join(dir, "data.ipynb"),
			JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 2 }),
			"utf8",
		)
		await writeLines(dir, "index.html", 10, "HTML")

		const result = await parseMentions("@/web/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// ~300 extracted lines from the notebook; the per-file budget caps the
		// inline at 250, so the last cell's content never enters the context.
		expect(block.content).toContain("index.html")
		expect(block.content).toContain("HTML_LINE_1")
		expect(block.content).not.toContain("CELL149_TAIL")
		// The truncated notebook gets recovery guidance without an offset: the
		// shown lines are extraction coordinates, and read_file slices raw
		// lines, which for a notebook are not the same numbering.
		// The total is exact: addLineNumbers' terminal newline makes the raw
		// split count 451, but the extraction renders 450 numbered lines, and
		// the notice reports rendered lines (PR #2680 round 6).
		expect(block.content).toContain("folder inline budget: showing 250 of 450 lines.")
		expect(block.content).toContain("Use the read_file tool on 'web/data.ipynb' to read it directly.")
		expect(block.content).not.toContain("offset=")
	})

	it("inlines a small folder fully with no budget notices", async () => {
		const dir = await makeFolder(cwd, "tiny")
		await writeLines(dir, "a.txt", 5, "AAA")
		await writeLines(dir, "b.txt", 5, "BBB")

		const result = await parseMentions("@/tiny/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// Every body appears in full.
		expect(block.content).toContain("AAA_LINE_1")
		expect(block.content).toContain("AAA_LINE_5")
		expect(block.content).toContain("BBB_LINE_1")
		expect(block.content).toContain("BBB_LINE_5")
		// Nothing was skipped and nothing was truncated.
		expect(block.content).not.toContain("Files not inlined")
		expect(block.content).not.toContain("folder inline budget")
	})

	it("names the exact continuation offset when one file fills the block", async () => {
		const dir = await makeFolder(cwd, "solo")
		await writeLines(dir, "big.txt", 400, "BIG")

		const result = await parseMentions("@/solo/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// 250 lines shown of the file's 400 lines. The notice names the exact
		// next raw line so the model can continue with read_file.
		expect(block.content).toContain(
			"[folder inline budget: showing 250 of 400 lines. Use the read_file tool on 'solo/big.txt' with offset=251 to read more.]",
		)
		expect(block.content).not.toContain("_LINE_251")
	})

	it("never inlines the content of an ignored file, even when told to show ignored files", async () => {
		const dir = await makeFolder(cwd, "mixed")
		await writeLines(dir, "secret.txt", 20, "SECRET")
		await writeLines(dir, "open.txt", 20, "OPEN")
		// The double provides validateAccess only; the real controller's other
		// members are unused on this path.
		const controller = {
			validateAccess: (p: string) => !p.includes("secret"),
		} as unknown as RooIgnoreController

		const result = await parseMentions("@/mixed/", cwd, undefined, controller, true)
		const block = result.contentBlocks[0]

		expect(block.content).toContain("OPEN_LINE_1")
		expect(block.content).not.toContain("SECRET_LINE_1")
		// The ignored file is still listed, marked as locked.
		expect(block.content).toContain("🔒 secret.txt")
	})

	it("names an unreadable file instead of dropping it silently", async () => {
		const dir = await makeFolder(cwd, "guard")
		await writeLines(dir, "ok.txt", 10, "OK")
		const locked = path.join(dir, "locked.txt")
		await fs.writeFile(locked, "LOCKED_LINE_1\n", "utf8")

		// The extractor mock rejects only for locked.txt, so the error-
		// recovery path runs deterministically on every platform and user;
		// a chmod 0o000 does not block reads on Windows or as root.
		readRejects.__folderMentionRejectedPaths = new Set([locked])

		try {
			const result = await parseMentions("@/guard/", cwd, undefined, allowAllController())
			const block = result.contentBlocks[0]

			expect(block.content).toContain("OK_LINE_1")
			// The full note line is pinned: prefix, exact path, reason, advice.
			expect(block.content).toContain(
				"- guard/locked.txt — not inlined (not readable). Use the read_file tool to read it.",
			)
			expect(block.content).toContain("Use the read_file tool to read it")
		} finally {
			readRejects.__folderMentionRejectedPaths = undefined
		}
	})

	it("lists a binary file as not inlined instead of dumping its bytes", async () => {
		const dir = await makeFolder(cwd, "assets")
		await fs.writeFile(
			path.join(dir, "blob.bin"),
			Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]), Buffer.from("BINPAYLOAD", "utf8")]),
		)
		await writeLines(dir, "readme.txt", 5, "TXT")

		const result = await parseMentions("@/assets/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		expect(block.content).toContain("TXT_LINE_1")
		// The binary file stays named and readable.
		expect(block.content).toContain("--- Files not inlined ---")
		expect(block.content).toContain("blob.bin")
		expect(block.content).toContain("not inlined (not readable)")
		expect(block.content).toContain("Use the read_file tool to read it")
		// No binary content enters the block.
		expect(block.content).not.toContain("BINPAYLOAD")
	})

	it("bounds a notebook whose one oversized source line would pass the line caps", async () => {
		const dir = await makeFolder(cwd, "nb")
		const cells = [
			{
				cell_type: "code",
				source: [`${"H".repeat(2_000_000)} END_OF_HUGE\n`],
				metadata: {},
				outputs: [],
				execution_count: null,
			},
			{
				cell_type: "code",
				source: ["TAIL_AFTER_HUGE\n"],
				metadata: {},
				outputs: [],
				execution_count: null,
			},
		]
		await fs.writeFile(
			path.join(dir, "big.ipynb"),
			JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 2 }),
			"utf8",
		)
		await writeLines(dir, "normal.txt", 10, "NORM")

		const result = await parseMentions("@/nb/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The oversized line passes both line caps as a single line; the
		// character budget is what keeps the block bounded. No complete line
		// of the notebook fits it, so the notebook is named, not dumped.
		expect(block.content.length).toBeLessThan(20_000)
		expect(block.content).toContain("big.ipynb")
		expect(block.content).toContain("not inlined (budget limit reached)")
		expect(block.content).not.toContain("END_OF_HUGE")
		expect(block.content).not.toContain("TAIL_AFTER_HUGE")
		// The plain neighbor file inlines in full.
		expect(block.content).toContain("NORM_LINE_10")
	})

	it("keeps the directory listing and a sample inline when the budget caps the folder", async () => {
		const dir = await makeFolder(cwd, "big")
		for (let i = 1; i <= 6; i++) {
			await writeLines(dir, `f${i}.txt`, 400, `F${i}`)
		}

		const result = await parseMentions("@/big/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// Every name is in the listing, so the model can target read_file.
		for (let i = 1; i <= 6; i++) {
			expect(block.content).toContain(`f${i}.txt`)
		}
		// The block header and the section separators are pinned: the folder
		// header opens the listing, each inlined file carries the read_file
		// header plus a File: line, sections join with one blank line, and
		// the notes section follows.
		expect(block.content).toContain("[read_file for folder 'big/']\nFolder listing:")
		expect(block.content).toContain("\n\n[read_file for 'big/f1.txt']\nFile: big/f1.txt\n")
		expect(block.content).toContain("\n\n[read_file for 'big/f2.txt']\nFile: big/f2.txt\n")
		expect(block.content).toContain("\n\n--- Files not inlined ---\n")
		// Some sample was inlined, and the rest is named as readable.
		expect(block.content).toContain("F1_LINE_1")
		expect(block.content.match(/not inlined \(budget limit reached\)/g) ?? []).toHaveLength(2)
	})

	it("names every file as not inlined when nothing can be inlined", async () => {
		const dir = await makeFolder(cwd, "binonly")
		await fs.writeFile(
			path.join(dir, "first.bin"),
			Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]), Buffer.from("FIRSTBIN", "utf8")]),
		)
		await fs.writeFile(
			path.join(dir, "second.bin"),
			Buffer.concat([Buffer.from([0x00, 0x03, 0x02, 0xff, 0xfe]), Buffer.from("SECONDBIN", "utf8")]),
		)

		const result = await parseMentions("@/binonly/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The listing survives so every file stays targetable, and each one
		// carries exactly one not-inlined note; no file-contents section
		// exists because nothing was inlined.
		expect(block.content).toContain("[read_file for folder 'binonly/']")
		expect(block.content).toContain("first.bin")
		expect(block.content).toContain("second.bin")
		expect(block.content).toContain("--- Files not inlined ---")
		expect(block.content.match(/not inlined \(not readable\)/g) ?? []).toHaveLength(2)
		expect(block.content).not.toContain("--- File Contents ---")
		expect(block.content).not.toContain("FIRSTBIN")
		expect(block.content).not.toContain("SECONDBIN")
	})

	it("names the unescaped path in the read_file advice for an escaped-space folder mention", async () => {
		const dir = await makeFolder(cwd, "my dir")
		await writeLines(dir, "a.txt", 400, "AAA")

		const result = await parseMentions("@/my\\ dir/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The mention carries the '\\ ' escape, but the advice must name the
		// real path read_file accepts, not the escaped spelling.
		expect(block.content).toContain(
			"[folder inline budget: showing 250 of 400 lines. Use the read_file tool on 'my dir/a.txt' with offset=251 to read more.]",
		)
		expect(block.content).not.toContain("my\\ dir/a.txt")
	})

	it("inlines a supported binary format instead of calling it unreadable", async () => {
		const dir = await makeFolder(cwd, "docs")
		await fs.writeFile(
			path.join(dir, "report.fakebin"),
			Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]), Buffer.from("FAKE_PDF_TEXT", "utf8")]),
		)
		await writeLines(dir, "notes.txt", 5, "TXT")

		// '.fakebin' behaves like the real extractable formats: its bytes are
		// binary, yet the extractor converts it.
		readRejects.__folderMentionExtraFormats = new Set([".fakebin"])
		readRejects.__folderMentionFakeExtract = (filePath: string) =>
			filePath.endsWith("report.fakebin")
				? { content: "1 | FAKE_PDF_TEXT\n", totalLines: 1, returnedLines: 1, wasTruncated: false }
				: undefined

		try {
			const result = await parseMentions("@/docs/", cwd, undefined, allowAllController())
			const block = result.contentBlocks[0]

			// The extractable file's converted content inlines; the neighbor
			// stays intact; no 'not readable' note exists for the fakebin.
			expect(block.content).toContain("FAKE_PDF_TEXT")
			expect(block.content).toContain("TXT_LINE_1")
			expect(block.content).not.toContain("- docs/report.fakebin — not inlined")
		} finally {
			readRejects.__folderMentionExtraFormats = undefined
			readRejects.__folderMentionFakeExtract = undefined
		}
	})

	it("inlines a 250-line file in full with no truncation notice", async () => {
		const dir = await makeFolder(cwd, "exact")
		await writeLines(dir, "one.txt", 250, "ONE")

		const result = await parseMentions("@/exact/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The file sits exactly at the per-file cap, so nothing is cut and no
		// budget notice may appear: 'showing 250 of 251' would read as a cut
		// that did not happen.
		expect(block.content).toContain("ONE_LINE_250")
		expect(block.content).not.toContain("folder inline budget")
		expect(block.content).not.toContain("not inlined")
		expect(block.content).not.toContain("offset=")
	})

	it("keeps a real blank line at the extraction limit with the exact total", async () => {
		const dir = await makeFolder(cwd, "blankcut")
		// 3000 real lines, the last one the reader returns is blank, and the
		// file has no terminal newline: the cut line is a real line, not the
		// phantom a terminal newline makes.
		const lines = Array.from({ length: 3000 }, (_, k) => (k === 1999 ? "" : `CUT_LINE_${k + 1}`))
		await fs.writeFile(path.join(dir, "big.txt"), lines.join("\n"), "utf8")

		const result = await parseMentions("@/blankcut/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The extraction cut lands on the blank line 2000. Nothing may be
		// removed there: the notice keeps the file's true line count and the
		// continuation offset follows the shown lines (PR #2680 round 6).
		expect(block.content).toContain(
			"[folder inline budget: showing 250 of 3000 lines. Use the read_file tool on 'blankcut/big.txt' with offset=251 to read more.]",
		)
	})

	it("keeps a real workbook row that matches the phantom shape", async () => {
		const dir = await makeFolder(cwd, "xlsxrow")
		const workbook = new ExcelJS.Workbook()
		const sheet = workbook.addWorksheet("Data")
		sheet.addRow(["probe"])
		sheet.addRow(["7 |"])
		await workbook.xlsx.writeFile(path.join(dir, "book.xlsx"))

		const result = await parseMentions("@/xlsxrow/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// Workbook rows are unnumbered, so a row whose text is "7 |" is real
		// content. The phantom rule applies to numbered output only
		// (PR #2680 round 10), so the row must stay and the file must not
		// carry a skip note.
		expect(block.content).toContain("probe")
		expect(block.content).toContain("7 |")
		expect(block.content).not.toContain("not inlined")
	})

	it("names a partial-take continuation offset other than the per-file cap", async () => {
		const dir = await makeFolder(cwd, "order")
		await writeLines(dir, "a.txt", 400, "A")
		await writeLines(dir, "b.txt", 400, "B")
		await writeLines(dir, "c.txt", 400, "C")
		await writeLines(dir, "d.txt", 100, "D")
		await writeLines(dir, "e.txt", 400, "E")

		const result = await parseMentions("@/order/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// a-c take 250 lines each and d takes 100, leaving 150 of the 1000
		// folder lines for e: the notice must continue at 151, proving the
		// offset tracks the shown count instead of a constant.
		expect(block.content).toContain(
			"[folder inline budget: showing 150 of 400 lines. Use the read_file tool on 'order/e.txt' with offset=151 to read more.]",
		)
	})

	it("hides an ignored file completely when ignored files are not shown", async () => {
		const dir = await makeFolder(cwd, "hidden")
		await writeLines(dir, "secret.txt", 20, "SECRET")
		await writeLines(dir, "open.txt", 20, "OPEN")
		// The double provides validateAccess only; the real controller's other
		// members are unused on this path.
		const controller = {
			validateAccess: (p: string) => !p.includes("secret"),
		} as unknown as RooIgnoreController

		const result = await parseMentions("@/hidden/", cwd, undefined, controller, false)
		const block = result.contentBlocks[0]

		expect(block.content).toContain("OPEN_LINE_1")
		// The ignored name appears nowhere: not in the listing, not in the
		// notes.
		expect(block.content).not.toContain("secret.txt")
		expect(block.content).not.toContain("🔒")
		expect(block.content).not.toContain("SECRET_LINE")
	})

	it("never names an ignored file in the not-inlined notes", async () => {
		const dir = await makeFolder(cwd, "mix2")
		await writeLines(dir, "secret.txt", 20, "SECRET")
		for (const marker of ["A", "B", "C", "D", "E"]) {
			await writeLines(dir, `${marker.toLowerCase()}.txt`, 400, marker)
		}
		// The double provides validateAccess only; the real controller's other
		// members are unused on this path.
		const controller = {
			validateAccess: (p: string) => !p.includes("secret"),
		} as unknown as RooIgnoreController

		const result = await parseMentions("@/mix2/", cwd, undefined, controller, true)
		const block = result.contentBlocks[0]

		// The ignored file is listed locked, but the budget note names only
		// the readable file that lost the budget race (e.txt).
		expect(block.content).toContain("🔒 secret.txt")
		expect(block.content).toContain(
			"- mix2/e.txt — not inlined (budget limit reached). Use the read_file tool to read it.",
		)
		expect(block.content).not.toContain("secret.txt — not inlined")
		expect(block.content).not.toContain("SECRET_LINE")
	})

	it("treats an upper-case extractable extension as extractable in the advice", async () => {
		const dir = await makeFolder(cwd, "casefold")
		const cells = Array.from({ length: 150 }, (_, i) => ({
			cell_type: "code",
			source: [`cell ${i} prose\n`, `CELL${i}_TAIL`],
			metadata: {},
			outputs: [],
			execution_count: null,
		}))
		await fs.writeFile(
			path.join(dir, "data.IPYNB"),
			JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 2 }),
			"utf8",
		)
		await writeLines(dir, "index.html", 10, "HTML")

		const result = await parseMentions("@/casefold/", cwd, undefined, allowAllController())
		const block = result.contentBlocks[0]

		// The extractor matches extensions case-insensitively, so the advice
		// must too: a truncated notebook gets the offset-less direct-read
		// line even though the mention spells the extension upper-case.
		expect(block.content).toContain("folder inline budget: showing 250 of")
		expect(block.content).toContain("Use the read_file tool on 'casefold/data.IPYNB' to read it directly.")
		expect(block.content).not.toContain("offset=")
	})
})
