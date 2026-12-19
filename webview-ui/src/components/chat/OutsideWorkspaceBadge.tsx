import { AlertTriangle } from "lucide-react"

import { useAppTranslation } from "@/i18n/TranslationContext"

interface OutsideWorkspaceBadgeProps {
	compact?: boolean
}

export function OutsideWorkspaceBadge({ compact = false }: OutsideWorkspaceBadgeProps) {
	const { t } = useAppTranslation()

	return (
		<span
			className={
				compact
					? "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-vscode-editorWarning-foreground"
					: "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-vscode-editorWarning-foreground"
			}
			style={{
				backgroundColor: "color-mix(in srgb, var(--vscode-editorWarning-foreground) 14%, transparent)",
			}}
			title={t("chat:fileOperations.outsideWorkspaceBadge")}>
			<AlertTriangle className="size-3 shrink-0" />
			{t("chat:fileOperations.outsideWorkspaceBadge")}
		</span>
	)
}
