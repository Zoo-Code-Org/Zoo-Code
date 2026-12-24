import type { ClineMessage } from "@roo-code/types"

import { mergeReadToolResults } from "../mergeReadToolResults"

function toolMessage(type: "ask" | "say", tool: string, path: string, content?: string): ClineMessage {
	return {
		type,
		...(type === "ask" ? { ask: "tool" as const } : { say: "tool" as const }),
		ts: type === "ask" ? 1 : 2,
		text: JSON.stringify({ tool, path, content }),
	}
}

describe("mergeReadToolResults", () => {
	it.each(["listFilesTopLevel", "listFilesRecursive", "searchFiles"])("shows a %s result in its ask row", (tool) => {
		const rows = mergeReadToolResults([
			toolMessage("ask", tool, "linked"),
			toolMessage("say", tool, "linked", "notes.txt"),
		])

		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({ type: "say", say: "tool", isAnswered: true })
		expect(JSON.parse(rows[0].text ?? "").content).toBe("notes.txt")
	})

	it("keeps a denied legacy ask with blank content as an ask", () => {
		const ask = toolMessage("ask", "searchFiles", "src", "")
		ask.isAnswered = true
		expect(mergeReadToolResults([ask])).toEqual([ask])
	})

	it("marks an empty search result as completed", () => {
		const rows = mergeReadToolResults([
			toolMessage("ask", "searchFiles", "src", ""),
			toolMessage("say", "searchFiles", "src", ""),
		])
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({ type: "say", say: "tool", isAnswered: true })
		expect(JSON.parse(rows[0].text ?? "").content).toBe("")
	})

	it("keeps a result when the requested path differs", () => {
		const rows = mergeReadToolResults([
			toolMessage("ask", "listFilesRecursive", "one"),
			toolMessage("say", "listFilesRecursive", "two", "notes.txt"),
		])

		expect(rows).toHaveLength(2)
	})

	it("attaches a result across approval feedback and keeps that feedback", () => {
		const rows = mergeReadToolResults([
			toolMessage("ask", "listFilesRecursive", "one"),
			{ type: "say", say: "user_feedback", ts: 2, text: "approved with note" },
			toolMessage("say", "listFilesRecursive", "one", "notes.txt"),
		])

		expect(rows).toHaveLength(2)
		expect(JSON.parse(rows[0].text ?? "").content).toBe("notes.txt")
		expect(rows[1]).toMatchObject({ say: "user_feedback", text: "approved with note" })
	})
})
