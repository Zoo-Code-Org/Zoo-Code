import { providerIdentifiers, zooPassDefaultModelId, type ClineMessage } from "@roo-code/types"

import { AppProviders } from "../../../../playwright/AppProviders"
import TaskHeader from "../TaskHeader"

const task: ClineMessage = {
	type: "say",
	say: "text",
	ts: Date.UTC(2026, 5, 1, 12),
	text: "Fix the failing parser tests",
}

export function TaskHeaderContextStory() {
	return (
		<AppProviders
			initialState={{
				apiConfiguration: {
					apiProvider: providerIdentifiers.zooPass,
					zooPassModelId: zooPassDefaultModelId,
				},
				currentTaskItem: {
					id: "parser-tests",
					number: 1,
					ts: task.ts,
					task: task.text ?? "",
					tokensIn: 22_000,
					tokensOut: 2_000,
					totalCost: 0.12,
				},
			}}>
			<div
				data-testid="task-header-context-story"
				className="w-[480px] max-w-full bg-vscode-editor-background p-2 text-vscode-foreground">
				<TaskHeader
					task={task}
					tokensIn={22_000}
					tokensOut={2_000}
					totalCost={0.12}
					contextTokens={24_000}
					buttonsDisabled={false}
					handleCondenseContext={() => undefined}
				/>
			</div>
		</AppProviders>
	)
}
