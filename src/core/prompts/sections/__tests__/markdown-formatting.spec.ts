import { describe, expect, it } from "vitest"

import { markdownFormattingSection } from "../markdown-formatting"

describe("markdownFormattingSection", () => {
	const section = markdownFormattingSection()

	it("keeps the MARKDOWN RULES header and the clickable-reference rule", () => {
		expect(section).toContain("MARKDOWN RULES")
		expect(section).toContain("[`filename OR language.declaration()`](relative/file/path.ext:line)")
	})

	// Issue #2200: the panel renders KaTeX math, but the prompt never named the flavour,
	// so the model had no way to emit output the panel renders as written.
	it("declares the chat flavour: standard Markdown with KaTeX math delimiters", () => {
		expect(section).toContain("KaTeX")
		expect(section).toContain("`$...$`")
		expect(section).toContain("`$$...$$`")
	})

	it("tells the model to escape bare dollar signs in prose", () => {
		expect(section).toContain("\\$")
		expect(section).toContain("code span")
	})
})
