import { memo } from "react"
import { ClipboardList, ArrowRight } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import MarkdownBlock from "../common/MarkdownBlock"

interface PlanCardProps {
	title?: string
	content?: string
	targetMode?: string
	isAsk?: boolean
}

export const PlanCard = memo(({ title, content, targetMode, isAsk = false }: PlanCardProps) => {
	const { t } = useAppTranslation()

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-center gap-2 text-[13px] font-medium text-vscode-foreground">
				<ClipboardList className="size-4 shrink-0 text-vscode-textLink-foreground" />
				<span className="min-w-0 truncate">
					{isAsk ? t("chat:plan.wantsToPresent") : t("chat:plan.presented")}
					{title ? `: ${title}` : ""}
				</span>
				{targetMode && (
					<span className="ml-auto inline-flex items-center gap-1 rounded bg-vscode-badge-background px-1.5 py-0.5 text-[10px] font-medium text-vscode-badge-foreground shrink-0">
						<ArrowRight className="size-2.5" />
						{targetMode}
					</span>
				)}
			</div>
			{content && (
				<div className="max-h-96 overflow-y-auto rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] px-3.5 py-2.5 text-xs text-vscode-foreground">
					<MarkdownBlock markdown={content} />
				</div>
			)}
		</div>
	)
})

PlanCard.displayName = "PlanCard"
