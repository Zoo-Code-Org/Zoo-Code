import type { SubagentToolActivity } from "@roo-code/types"

import { AppProviders } from "../../../../playwright/AppProviders"
import { SubagentActivityFeed } from "../SubagentActivityFeed"

// One row per icon class: a read, a search without a path, a command, a write
// and the final report. The feed shows structure only, never tool output.
const activity: SubagentToolActivity[] = [
	{ id: 1, tool: "read_file", labelKey: "readfile", path: "src/core/subagents/SubagentManager.ts", ts: 0 },
	{ id: 2, tool: "codebase_search", labelKey: "codebasesearch", ts: 1000 },
	{ id: 3, tool: "execute_command", labelKey: "executecommand", ts: 2000 },
	{ id: 4, tool: "write_to_file", labelKey: "writetofile", path: "src/core/subagents/SubagentRunner.ts", ts: 3000 },
	{ id: 5, tool: "attempt_completion", labelKey: "completion", ts: 4000 },
]

export function SubagentActivityFeedStory() {
	return (
		<AppProviders>
			<div
				data-testid="subagent-activity-feed-story"
				className="w-[488px] max-w-full rounded-lg border border-vscode-panel-border bg-vscode-editor-background p-4 text-vscode-editor-foreground">
				<SubagentActivityFeed activity={activity} />
			</div>
		</AppProviders>
	)
}
