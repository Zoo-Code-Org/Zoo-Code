import { useEffect, useState } from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"

import { ProgressIndicator } from "../ProgressIndicator"

interface InProgressRowProps {
	eventType: "condense_context" | "sliding_window_truncation"
	/** Timestamp of the operation start; falls back to mount time. */
	startedAt?: number
}

function formatElapsed(seconds: number): string {
	if (seconds < 60) {
		return `${seconds}s`
	}
	const mins = Math.floor(seconds / 60)
	const rest = seconds % 60
	return rest > 0 ? `${mins}m ${rest}s` : `${mins}m`
}

/**
 * Displays an in-progress indicator for context management operations.
 * Shows a spinner with operation-specific text based on the event type.
 */
export function InProgressRow({ eventType, startedAt }: InProgressRowProps) {
	const { t } = useAppTranslation()
	const [mountedAt] = useState(() => Date.now())
	const [now, setNow] = useState(() => Date.now())

	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(id)
	}, [])

	const elapsedSeconds = Math.floor(Math.max(0, now - (startedAt ?? mountedAt)) / 1000)

	const progressText =
		eventType === "condense_context"
			? t("chat:contextManagement.condensation.inProgress")
			: t("chat:contextManagement.truncation.inProgress")

	return (
		<div className="flex items-center gap-2">
			<ProgressIndicator />
			<span className="font-bold text-vscode-foreground">
				{elapsedSeconds > 0 ? `${progressText} ${formatElapsed(elapsedSeconds)}` : progressText}
			</span>
		</div>
	)
}
