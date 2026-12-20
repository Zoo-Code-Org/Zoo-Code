import type { ClineMessage } from "@roo-code/types"

import { countRunSummary, parseRunSummary } from "../components/chat/utils/runSummaryData"

function msg(overrides: Partial<ClineMessage>): ClineMessage {
	return { type: "say", ts: 1, partial: false, text: "", ...overrides } as ClineMessage
}

describe("parseRunSummary", () => {
	it("counts tool steps by category", () => {
		const data = parseRunSummary([
			msg({ ts: 1, say: "tool", text: JSON.stringify({ tool: "readFile", path: "a.ts" }) }),
			msg({ ts: 2, say: "tool", text: JSON.stringify({ tool: "appliedDiff", path: "a.ts" }) }),
			msg({ ts: 3, say: "tool", text: JSON.stringify({ tool: "searchFiles", path: "src" }) }),
		])
		const counts = countRunSummary(data)
		expect(counts.totalSteps).toBe(3)
		expect(data.steps.find((step) => step.category === "read")?.count).toBe(1)
		expect(data.steps.find((step) => step.category === "edit")?.count).toBe(1)
		expect(data.steps.find((step) => step.category === "search")?.count).toBe(1)
	})

	it("tracks subagents from run_subagents preview states", () => {
		const data = parseRunSummary([
			msg({
				partial: true,
				say: "tool",
				text: JSON.stringify({
					tool: "run_subagents",
					subagents: [
						{ id: "a", role: "Researcher", status: "running" },
						{ id: "b", role: "Reviewer", status: "queued" },
					],
				}),
			}),
		])
		expect(data.subagents).toEqual([
			{ role: "Researcher", status: "running" },
			{ role: "Reviewer", status: "queued" },
		])
		expect(countRunSummary(data).runningSubagents).toBe(2)
	})

	it("marks command checks running while partial and passed after output", () => {
		const data = parseRunSummary([
			msg({ ts: 1, type: "ask", ask: "command", partial: true, text: "npm test" }),
			msg({ ts: 1, type: "ask", ask: "command", partial: false, isAnswered: true, text: "npm test\nOutput:\nall good" }),
		])
		expect(data.checks).toEqual([{ command: "npm", status: "passed" }])
		expect(countRunSummary(data).passedChecks).toBe(1)
	})

	it("counts todos from the prop and exposure only when details exist", () => {
		const data = parseRunSummary([])
		expect(countRunSummary(data, [{ completed: true }, { completed: false }])).toMatchObject({
			todosDone: 1,
			todosTotal: 2,
			hasDetails: true,
		})
		expect(countRunSummary(data).hasDetails).toBe(false)
	})
})
