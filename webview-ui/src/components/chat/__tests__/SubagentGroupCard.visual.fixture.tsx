import type { SubagentRunSnapshot } from "@roo-code/types"

import { AppProviders } from "../../../../playwright/AppProviders"
import { SubagentGroupCard } from "../SubagentGroupCard"

const baseRun: Omit<SubagentRunSnapshot, "runId" | "toolUseId" | "status"> = {
	parentTaskId: "parent-1",
	groupId: "group-visual",
	agentName: "general",
	description: "",
	modelId: "claude-sonnet",
	startedAt: 0,
	toolCallCount: 0,
	tokenUsage: { input: 0, output: 0 },
	filesRead: [],
	filesModified: [],
}

// One run per visible state: running with a live ticker, completed with a
// summary and metadata, failed at the turn limit with a kept worktree, and
// queued behind the concurrency limit.
const runs: SubagentRunSnapshot[] = [
	{
		...baseRun,
		runId: "run-reviewer",
		toolUseId: "tool-reviewer",
		agentName: "reviewer",
		description: "Review the auth middleware",
		status: "running",
		currentAction: "Reading src/auth/session.ts",
		toolCallCount: 5,
		filesRead: ["src/auth/session.ts"],
		activity: [
			{ id: 1, tool: "read_file", labelKey: "readfile", path: "src/auth/session.ts", ts: 0 },
			{ id: 2, tool: "codebase_search", labelKey: "codebasesearch", ts: 1000 },
		],
	},
	{
		...baseRun,
		runId: "run-explore",
		toolUseId: "tool-explore",
		agentName: "explore",
		description: "Map the auth module",
		status: "completed",
		durationMs: 8400,
		toolCallCount: 3,
		filesRead: ["src/auth/jwt.ts", "src/auth/session.ts"],
		summary: "Tokens are validated in src/auth/jwt.ts and the session is stored in src/auth/session.ts.",
		activity: [
			{ id: 1, tool: "read_file", labelKey: "readfile", path: "src/auth/jwt.ts", ts: 0 },
			{ id: 2, tool: "search_files", labelKey: "searchfiles", path: "src/auth/session.ts", ts: 1000 },
			{ id: 3, tool: "attempt_completion", labelKey: "completion", ts: 2000 },
		],
	},
	{
		...baseRun,
		runId: "run-general",
		toolUseId: "tool-general",
		description: "Add the token refresh test",
		status: "failed",
		durationMs: 31000,
		toolCallCount: 15,
		filesModified: ["src/auth/refresh.test.ts", "src/auth/refresh.ts"],
		error: "Reached maxTurns (15) without attempt_completion",
		partial: true,
		isolation: "worktree",
		worktree: {
			path: "/tmp/zoo-subagent-worktrees/run-general",
			kept: true,
			filesChanged: 2,
			diffStat: "2 files changed, 48 insertions(+)",
		},
	},
	{
		...baseRun,
		runId: "run-queued",
		toolUseId: "tool-queued",
		description: "Document the session store",
		status: "queued",
	},
]

export function SubagentGroupCardStory() {
	return (
		<AppProviders>
			<div
				data-testid="subagent-group-card-story"
				className="w-[488px] max-w-full rounded-lg border border-vscode-panel-border bg-vscode-editor-background p-4 text-vscode-editor-foreground">
				<SubagentGroupCard groupId="group-visual" initialRuns={runs} />
			</div>
		</AppProviders>
	)
}
