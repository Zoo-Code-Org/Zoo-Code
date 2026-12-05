import { useEffect } from "react"

import type { ExtensionMessage, SubagentRunSnapshot, SubagentStatus } from "@roo-code/types"

import { AppProviders } from "../../../../playwright/AppProviders"
import { SubagentActivityChip } from "../SubagentGroupCard"

function run(runId: string, status: SubagentStatus): SubagentRunSnapshot {
	return {
		runId,
		parentTaskId: "parent-header",
		toolUseId: `tool-${runId}`,
		groupId: "group-header",
		agentName: "explore",
		description: "Explore",
		modelId: "claude-sonnet",
		status,
		startedAt: 0,
		toolCallCount: 0,
		tokenUsage: { input: 0, output: 0 },
		filesRead: [],
		filesModified: [],
	}
}

// The chip follows live updates and only counts runs that have not finished,
// so the story sends one update with two active runs and one finished run.
const update: ExtensionMessage = {
	type: "subagentUpdate",
	subagentUpdate: {
		parentTaskId: "parent-header",
		groupId: "group-header",
		runs: [run("run-1", "running"), run("run-2", "running"), run("run-3", "completed")],
	},
}

export function SubagentHeaderChipStory() {
	useEffect(() => {
		window.dispatchEvent(new MessageEvent("message", { data: update }))
	}, [])

	return (
		<AppProviders>
			<div
				data-testid="subagent-header-chip-story"
				className="flex w-[488px] max-w-full items-center justify-between gap-2 rounded-lg border border-vscode-panel-border bg-vscode-editor-background px-3 py-2 text-vscode-editor-foreground">
				<span className="truncate text-sm font-bold">Review the auth middleware</span>
				<SubagentActivityChip parentTaskId="parent-header" />
			</div>
		</AppProviders>
	)
}
