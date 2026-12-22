import React, { memo } from "react"
import { Check, Copy } from "lucide-react"

import { cn } from "@/lib/utils"
import { StandardTooltip } from "@src/components/ui"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useCopyToClipboard } from "@src/utils/clipboard"

interface CopyIconButtonProps {
	text: string
	tooltip?: string
	copiedTooltip?: string
	ariaLabel?: string
	className?: string
	iconClassName?: string
	feedbackDuration?: number
}

/**
 * Compact copy-to-clipboard icon button with consistent check feedback and tooltip.
 */
export const CopyIconButton = memo(
	({
		text,
		tooltip,
		copiedTooltip,
		ariaLabel,
		className,
		iconClassName,
		feedbackDuration = 1500,
	}: CopyIconButtonProps) => {
		const { t } = useAppTranslation()
		const { showCopyFeedback, copyWithFeedback } = useCopyToClipboard(feedbackDuration)

		const defaultLabel = tooltip ?? t("common:mermaid.buttons.copy")
		const feedbackLabel = copiedTooltip ?? t("chat:errorDetails.copied")

		return (
			<StandardTooltip content={showCopyFeedback ? feedbackLabel : defaultLabel}>
				<button
					type="button"
					aria-label={ariaLabel ?? defaultLabel}
					className={cn(
						"inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border-0 bg-transparent p-0 text-vscode-descriptionForeground opacity-60 transition-opacity hover:bg-vscode-toolbar-hoverBackground hover:text-vscode-foreground hover:opacity-100 focus-visible:opacity-100 cursor-pointer",
						className,
					)}
					onClick={(e) => {
						e.stopPropagation()
						copyWithFeedback(text, e)
					}}>
					{showCopyFeedback ? (
						<Check className={cn("size-3.5 shrink-0 text-vscode-charts-green", iconClassName)} />
					) : (
						<Copy className={cn("size-3.5 shrink-0", iconClassName)} />
					)}
				</button>
			</StandardTooltip>
		)
	},
)

CopyIconButton.displayName = "CopyIconButton"
