import { AppProviders } from "../../../../playwright/AppProviders"
import { HomeActions } from "../HomeActions"

/** The corner of the empty chat while a task that is no longer open is still shared. */
export function HomeActionsStory() {
	return (
		<AppProviders initialState={{ remoteControlSessionActive: true }}>
			<div
				data-testid="home-actions-story"
				className="relative h-14 w-[300px] max-w-full bg-vscode-editor-background text-vscode-foreground">
				<HomeActions onShowAnnouncement={() => undefined} />
			</div>
		</AppProviders>
	)
}
