import { memo, useState } from "react"
import { ArrowRight, ChevronRight, ClipboardList, ExternalLink } from "lucide-react"

import { cn } from "@/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import MarkdownBlock from "../common/MarkdownBlock"
import { CopyIconButton } from "../common/CopyIconButton"

interface PlanCardProps {
	title?: string
	content?: string
	targetMode?: string
	isAsk?: boolean
	isAnswered?: boolean
}

export const PlanCard = memo(({ title, content, targetMode, isAsk = false, isAnswered = false }: PlanCardProps) => {
	const { t } = useAppTranslation()
	const [userExpanded, setUserExpanded] = useState<boolean | null>(null)
	const isExpanded = userExpanded ?? !(isAsk && isAnswered)

	return (
		<div className="flex flex-col rounded-xl border border-vscode-panel-border/80 bg-vscode-foreground/[0.025] overflow-hidden">
			<div
				onClick={content ? () => setUserExpanded(!isExpanded) : undefined}
				className={cn(
					"flex items-center gap-2 px-3 py-2 text-[13px] font-medium text-vscode-foreground",
					content && "cursor-pointer select-none hover:bg-vscode-foreground/[0.04] transition-colors",
				)}>
				<span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-vscode-textLink-foreground/12 text-vscode-textLink-foreground">
					<ClipboardList className="size-3.5" />
				</span>
				<span className="shrink-0 rounded bg-vscode-foreground/[0.07] px-1.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-vscode-descriptionForeground">
					{t("chat:plan.phaseLabel", { defaultValue: "Planning" })}
				</span>
				<span className="min-w-0 flex-1 truncate">
					{isAsk ? t("chat:plan.wantsToPresent") : t("chat:plan.presented")}
					{title ? `: ${title}` : ""}
				</span>
				{targetMode && (
					<span className="inline-flex items-center gap-1 rounded bg-vscode-badge-background px-1.5 py-0.5 text-[10px] font-medium text-vscode-badge-foreground shrink-0">
						<ArrowRight className="size-2.5" />
						{targetMode}
					</span>
				)}
				{content && (
					<CopyIconButton
						text={content}
						tooltip={t("chat:copyAsMarkdown")}
						ariaLabel={t("chat:copyAsMarkdown")}
						className="size-6 opacity-75 hover:opacity-100"
					/>
				)}
				{content && (
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation()
							vscode.postMessage({ type: "openMarkdownPreview", text: content })
						}}
						title={t("chat:openInPreview")}
						aria-label={t("chat:openInPreview")}
						className="inline-flex size-6 shrink-0 items-center justify-center rounded border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/10 hover:text-vscode-foreground cursor-pointer transition-colors">
						<ExternalLink className="size-3.5" aria-hidden />
					</button>
				)}
				{content && (
					<ChevronRight
						className={cn(
							"size-3.5 shrink-0 text-vscode-descriptionForeground opacity-70 transition-transform duration-150",
							isExpanded && "rotate-90 opacity-100",
						)}
					/>
				)}
			</div>
			{content && isExpanded && (
				<div className="max-h-96 overflow-y-auto border-t border-vscode-panel-border/60 bg-vscode-editor-background/60 px-3.5 py-2.5 text-xs text-vscode-foreground">
					<MarkdownBlock markdown={content} />
				</div>
			)}
		</div>
	)
})

PlanCard.displayName = "PlanCard"
