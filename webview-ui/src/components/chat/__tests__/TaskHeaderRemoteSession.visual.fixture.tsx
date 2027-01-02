import { providerIdentifiers, type ClineMessage } from "@roo-code/types"

import { AppProviders } from "../../../../playwright/AppProviders"
import type { RemoteSessionState } from "../RemoteSessionButton"
import TaskHeader from "../TaskHeader"

const task: ClineMessage = {
	type: "say",
	say: "text",
	ts: new Date("2026-06-01T09:00:00Z").getTime(),
	text: "Fix the login bug in the session store",
}

/** The task header's remote session button in each of its states. The test opens it. */
export function TaskHeaderRemoteSessionStory({ state }: { state: RemoteSessionState }) {
	return (
		<AppProviders
			initialState={{
				apiConfiguration: {
					apiProvider:
						state === "needs-gateway" ? providerIdentifiers.anthropic : providerIdentifiers.zooGateway,
				},
				remoteControlNeedsGateway: state === "needs-gateway",
				zooCodeIsAuthenticated: true,
				zooCodeBaseUrl: "https://www.zoocode.dev",
				remoteControlEnabled: state === "active" || state === "reconnecting",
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
				className="min-h-[300px] w-[480px] max-w-full bg-vscode-editor-background p-2 text-vscode-foreground">
				<TaskHeader
					task={task}
					tokensIn={1200}
					tokensOut={800}
					totalCost={0.12}
					contextTokens={0}
					buttonsDisabled={false}
					handleCondenseContext={() => undefined}
				/>
			</div>
		</AppProviders>
	)
}
