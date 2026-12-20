import { render, screen, fireEvent } from "@/utils/test-utils"
import type { SubagentItemState } from "@roo-code/types"

import { SubagentGroupCard } from "../SubagentGroupCard"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) => {
			if (key === "chat:subagents.running") {
				return `Subagents (${options?.completed}/${options?.total})`
			}
			if (key === "chat:subagents.completed") {
				return `Subagents (${options?.completed}/${options?.total} done)`
			}
			if (key === "chat:subagents.turns") {
				return `${options?.turns}/${options?.maxTurns}`
			}
			if (key === "chat:subagents.changedFilesCount") {
				return `${options?.count} file(s)`
			}
			return key
		},
	}),
}))

describe("SubagentGroupCard", () => {
	const subagents: SubagentItemState[] = [
		{
			id: "sa-1",
			role: "Auth Researcher",
			access: "read_only",
			workspace: "inherit",
			status: "completed",
			turns: 3,
			maxTurns: 12,
			summary: "Verified auth tokens in src/auth.ts",
		},
		{
			id: "sa-2",
			role: "UI Bug Fixer",
			access: "write",
			workspace: "worktree",
			status: "running",
			turns: 2,
			maxTurns: 12,
			currentTool: "apply_diff",
			branch: "zoo/subagent-sa-2",
			changedFiles: ["M src/App.tsx"],
		},
	]

	it("renders live subagent statuses, badges, turn counts, and expands details on click", () => {
		render(<SubagentGroupCard subagents={subagents} />)

		expect(screen.getByText("Subagents (1/2)")).toBeInTheDocument()
		expect(screen.getByText("Auth Researcher")).toBeInTheDocument()
		expect(screen.getByText("UI Bug Fixer")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.readOnly")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.writeWorktree")).toBeInTheDocument()
		expect(screen.getByText("apply_diff")).toBeInTheDocument()
		expect(screen.getByText("3/12")).toBeInTheDocument()
		expect(screen.getByText("1 file(s)")).toBeInTheDocument()

		expect(screen.queryByText("Verified auth tokens in src/auth.ts")).not.toBeInTheDocument()
		fireEvent.click(screen.getByText("Auth Researcher"))
		expect(screen.getByText("Verified auth tokens in src/auth.ts")).toBeInTheDocument()
	})

	it("renders worktree merge and discard actions when worktreePath is present and unresolved", () => {
		const worktreeAgents: SubagentItemState[] = [
			{
				id: "sa-wt",
				role: "Feature Writer",
				access: "write",
				workspace: "worktree",
				status: "completed",
				turns: 4,
				maxTurns: 12,
				branch: "zoo/subagent-sa-wt",
				worktreePath: "/tmp/zoo-subagents/sa-wt",
				changedFiles: ["M src/feature.ts"],
			},
		]
		render(<SubagentGroupCard subagents={worktreeAgents} />)
		fireEvent.click(screen.getByText("Feature Writer"))
		expect(screen.getByText("chat:subagents.mergeWorktree")).toBeInTheDocument()
		expect(screen.getByText("chat:subagents.discardWorktree")).toBeInTheDocument()
	})
})
