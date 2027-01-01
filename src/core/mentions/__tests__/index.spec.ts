// npx vitest core/mentions/__tests__/index.spec.ts

import { parseMentions } from "../index"
import { getCommand } from "../../../services/command/commands"

vi.mock("../../../services/command/commands", () => ({ getCommand: vi.fn() }))

// Mock vscode
vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
	},
}))

// Mock i18n
vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

describe("parseMentions - URL mention handling", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("should replace URL mentions with quoted URL reference", async () => {
		const result = await parseMentions("Check @https://example.com", "/test")

		// URL mentions are now replaced with a quoted reference (no fetching)
		expect(result.text).toContain("'https://example.com'")
	})
})

it.each([
	{ selected: "unreadable", skillRequested: false },
	{ selected: "absent", skillRequested: true },
] as const)("uses skill fallback only when a command is $selected", async ({ selected, skillRequested }) => {
	if (selected === "unreadable") {
		vi.mocked(getCommand).mockRejectedValueOnce(new Error("The selected slash command could not be read"))
	} else {
		vi.mocked(getCommand).mockResolvedValueOnce(undefined)
	}
	const getSkillContent = vi.fn(async () => ({
		name: "shared",
		description: "A skill",
		path: "/skill/SKILL.md",
		source: "project" as const,
		instructions: "Skill instructions",
	}))

	const result = await parseMentions("/shared", "/test", undefined, undefined, false, true, 50, { getSkillContent })
	expect(getSkillContent).toHaveBeenCalledTimes(skillRequested ? 1 : 0)
	expect(result.slashCommandHelp?.includes("Skill instructions") ?? false).toBe(skillRequested)
})
