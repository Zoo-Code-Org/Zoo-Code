// npx vitest run core/mentions/__tests__/expandFeedbackMentions.spec.ts

import { describe, it, expect, beforeEach, vi } from "vitest"

import { expandFeedbackMentions } from "../processUserContentMentions"
import { getCommand } from "../../../services/command/commands"

vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
	},
}))

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

// The real parseMentions runs; only command resolution is pinned so the test
// exercises the actual expansion path instead of a copy of it.
vi.mock("../../../services/command/commands", () => ({
	getCommand: vi.fn(async (_cwd: string, name: string) =>
		name === "cmd"
			? {
					name: "cmd",
					content: "CMD-BODY-MARKER",
					source: "project" as const,
					filePath: "/test/.zoo/commands/cmd.md",
				}
			: undefined,
	),
}))

const expand = (text: string) => expandFeedbackMentions(text, { cwd: "/test" })

describe("expandFeedbackMentions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("expands a known command token the way a message box does", async () => {
		const result = await expand("/cmd\ncontinue the work")

		expect(result.text).toBe("Command 'cmd' (see below for command content)\ncontinue the work")
		expect(result.appendedContent).toContain('<command name="cmd">')
		expect(result.appendedContent).toContain("CMD-BODY-MARKER")
	})

	it("leaves an unknown command token raw", async () => {
		const result = await expand("/nope-cmd please note this")

		expect(result.text).toContain("/nope-cmd")
		expect(result.appendedContent).toBe("")
	})

	it("leaves plain text unchanged", async () => {
		const result = await expand("just words, no commands")

		expect(result.text).toBe("just words, no commands")
		expect(result.appendedContent).toBe("")
	})

	it("resolves commands against the task cwd", async () => {
		await expand("/cmd")
		expect(vi.mocked(getCommand)).toHaveBeenCalledWith("/test", "cmd")
	})

	it("property: a known command never survives raw and unknown text survives", async () => {
		// Seeded LCG so a failure reproduces; the tokens mirror the invariant
		// alphabet of docs/architecture/tla/FeedbackExpansion.tla.
		let seed = 0x1047
		const next = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff
			return seed / 0x7fffffff
		}
		const pick = <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)]!

		const tokens = ["/cmd", "/nope-cmd", "beta", "tail"]
		for (let i = 0; i < 200; i++) {
			const count = 1 + Math.floor(next() * 4)
			const s = Array.from({ length: count }, () => pick(tokens)).join(" ")
			const result = await expand(s)

			if (s.includes("/cmd")) {
				expect(result.text, `case ${i}: ${s}`).not.toContain("/cmd")
				expect(result.appendedContent, `case ${i}: ${s}`).toContain("CMD-BODY-MARKER")
			}
			if (s.includes("/nope-cmd")) {
				expect(result.text, `case ${i}: ${s}`).toContain("/nope-cmd")
			}
			if (s.includes("beta")) {
				expect(result.text, `case ${i}: ${s}`).toContain("beta")
			}
		}
	})
})
