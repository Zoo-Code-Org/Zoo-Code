// npx vitest run core/subagents/__tests__/formatSubagentResult.spec.ts

import type { SubagentToolOutcome } from "../types"
import { formatSubagentOutcome } from "../formatSubagentResult"

const base = (overrides: Partial<SubagentToolOutcome> = {}): SubagentToolOutcome => ({
	runId: "run-1",
	agentName: "explore",
	status: "completed",
	summary: "",
	filesRead: [],
	filesModified: [],
	toolCallCount: 3,
	tokenUsage: { input: 10, output: 4 },
	...overrides,
})

describe("formatSubagentOutcome", () => {
	it("reports the agent, status and duration summary", () => {
		const text = formatSubagentOutcome(base({ durationMs: 1500 }))

		expect(text).toContain('Subagent "explore" completed.')
		expect(text).toContain("Duration 1.5s · tools 3 · tokens in 10 / out 4")
	})

	it("marks a partial run that reached max turns", () => {
		const text = formatSubagentOutcome(base({ status: "failed", partial: true }))

		expect(text).toContain('Subagent "explore" failed (partial: max turns reached).')
	})

	it("omits the duration line when durationMs is absent", () => {
		const text = formatSubagentOutcome(base({ durationMs: undefined }))

		expect(text).not.toContain("Duration")
	})

	it("lists the files read and modified", () => {
		const text = formatSubagentOutcome(base({ filesRead: ["a.ts", "b.ts"], filesModified: ["b.ts"] }))

		expect(text).toContain("Files read: a.ts, b.ts")
		expect(text).toContain("Files modified: b.ts")
	})

	it("does not emit empty file sections", () => {
		const text = formatSubagentOutcome(base())

		expect(text).not.toContain("Files read")
		expect(text).not.toContain("Files modified")
	})

	it("reports a kept and a removed worktree", () => {
		const kept = formatSubagentOutcome(
			base({ worktree: { path: "/ws/wt", kept: true, filesChanged: 2, diffStat: "2 files" } }),
		)
		expect(kept).toContain("Worktree kept: /ws/wt (2 files changed)")
		expect(kept).toContain("Diff stat:\n2 files")

		const removed = formatSubagentOutcome(base({ worktree: { path: "/ws/wt", kept: false } }))
		expect(removed).toContain("Worktree removed: /ws/wt")
	})

	it("reports the error when present", () => {
		const text = formatSubagentOutcome(base({ error: "boom" }))

		expect(text).toContain("Error: boom")
	})

	it("appends the summary and transcript path when present", () => {
		const text = formatSubagentOutcome(
			base({ summary: "  Found the bug  ", transcriptPath: "/log/api_conversation_history.json" }),
		)

		expect(text).toContain("Summary:\nFound the bug")
		expect(text).toContain("Full transcript: /log/api_conversation_history.json")
	})

	it("omits the summary and transcript lines when absent", () => {
		const text = formatSubagentOutcome(base())

		expect(text).not.toContain("Summary:")
		expect(text).not.toContain("Full transcript")
	})
})
