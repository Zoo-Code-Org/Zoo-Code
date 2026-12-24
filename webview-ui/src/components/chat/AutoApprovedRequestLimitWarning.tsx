import React, { memo, useState } from "react"
import { Trans } from "react-i18next"
import { useAppTranslation } from "@src/i18n/TranslationContext"

import type { ClineMessage } from "@roo-code/types"
import { safeJsonParse } from "@roo/core"

import { vscode } from "@src/utils/vscode"
import { Button } from "@src/components/ui"

type AutoApprovedRequestLimitWarningProps = {
	message: ClineMessage
}

export const AutoApprovedRequestLimitWarning = memo(({ message }: AutoApprovedRequestLimitWarningProps) => {
	const { t } = useAppTranslation()
	const [buttonClicked, setButtonClicked] = useState(false)
	// A stale or corrupt persisted text must fall back to the default
	// wording instead of throwing during render and taking the panel down.
	const { count, type = "requests" } = safeJsonParse<{ count?: string | number; type?: string }>(message.text) ?? {}

	if (buttonClicked) {
		return null
	}

	const isCostLimit = type === "cost"
	const titleKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.title"
		: "ask.autoApprovedRequestLimitReached.title"
	const descriptionKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.description"
		: "ask.autoApprovedRequestLimitReached.description"
	const buttonKey = isCostLimit
		? "ask.autoApprovedCostLimitReached.button"
		: "ask.autoApprovedRequestLimitReached.button"

	return (
		<>
			<div style={{ display: "flex", alignItems: "center", gap: "8px", color: "var(--vscode-foreground)" }}>
				<span className="codicon codicon-warning" />
				<span style={{ fontWeight: "bold" }}>
					<Trans t={t} i18nKey={titleKey} ns="chat" />
				</span>
			</div>

			<div
				className="bg-vscode-panel-border flex flex-col gap-3"
				style={{
					borderRadius: "4px",
					display: "flex",
					marginTop: "15px",
					padding: "14px 16px 22px",
					justifyContent: "center",
				}}>
				<div className="flex justify-between items-center">
					<Trans t={t} i18nKey={descriptionKey} ns="chat" values={{ count }} />
				</div>
				<Button
					style={{ width: "100%", padding: "6px", borderRadius: "4px" }}
					onClick={(e) => {
						e.preventDefault()
						setButtonClicked(true)
						vscode.postMessage({ type: "askResponse", askResponse: "yesButtonClicked" })
					}}>
					<Trans t={t} i18nKey={buttonKey} ns="chat" />
				</Button>
			</div>
		</>
	)
})
