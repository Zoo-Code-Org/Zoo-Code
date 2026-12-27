import { vscode } from "@src/utils/vscode"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { Button } from "@src/components/ui"

import VersionIndicator from "../common/VersionIndicator"

/** The corner of the chat while no task is open. */
export const HomeActions = ({ onShowAnnouncement }: { onShowAnnouncement: () => void }) => {
	const { t } = useAppTranslation()
	const { remoteControlSessionActive } = useExtensionState()

	return (
		<div className="absolute top-2 right-3 z-10 flex items-center gap-2" data-testid="home-actions">
			{/* Sharing goes on after its task is closed, and the task header has the only other way to end it. */}
			{remoteControlSessionActive && (
				<Button
					variant="outline"
					size="sm"
					onClick={() => vscode.postMessage({ type: "endRemoteControlSession" })}>
					{t("chat:task.endRemoteSession")}
				</Button>
			)}
			<VersionIndicator onClick={onShowAnnouncement} />
		</div>
	)
}
