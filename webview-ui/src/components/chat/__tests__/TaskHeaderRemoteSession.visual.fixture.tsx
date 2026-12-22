import { providerIdentifiers, type ClineMessage } from "@roo-code/types"

import { AppProviders } from "../../../../playwright/AppProviders"
import TaskHeader from "../TaskHeader"

export type RemoteSessionState = "offer" | "active" | "unavailable"

const task: ClineMessage = {
	type: "say",
	say: "text",
	ts: new Date("2026-06-01T09:00:00Z").getTime(),
	text: "Fix the login bug in the session store",
}

/** The task header's remote session strip: the offer to share, a running session, and one Zoo cannot reach. */
export function TaskHeaderRemoteSessionStory({ state }: { state: RemoteSessionState }) {
	return (
		<AppProviders
			initialState={{
				apiConfiguration: { apiProvider: providerIdentifiers.zooGateway },
				zooCodeIsAuthenticated: true,
				zooCodeBaseUrl: "https://www.zoocode.dev",
				remoteControlEnabled: state !== "offer",
				remoteControlAvailable: state === "active",
				currentTaskItem: {
					id: "task-1",
					number: 1,
					ts: task.ts,
					task: task.text ?? "",
					tokensIn: 0,
					tokensOut: 0,
					totalCost: 0,
				},
			}}>
			<div
				data-testid="task-header-remote-session-story"
				className="w-[480px] max-w-full bg-vscode-editor-background p-2 text-vscode-foreground">
				<TaskHeader
					task={task}
					tokensIn={1200}
					tokensOut={800}
					totalCost={0.12}
					contextTokens={2000}
					buttonsDisabled={false}
					handleCondenseContext={() => undefined}
				/>
			</div>
		</AppProviders>
	)
}
