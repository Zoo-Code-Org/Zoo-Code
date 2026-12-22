import React, { memo, useEffect, useMemo, useState } from "react"
import {
	Bot,
	Brain,
	ChevronRight,
	FileSearch,
	Globe,
	ListChecks,
	Loader2,
	Pencil,
	Plug,
	Search,
	Terminal,
	type LucideIcon,
} from "lucide-react"
import type { ClineMessage } from "@roo-code/types"

import { cn } from "@src/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import {
	countMeaningfulSteps,
	inferLatestStepCategory,
	inferStepCategory,
	isSilentApiReqBookkeeping,
	type StepActionCategory,
	type StepGroupItem,
} from "@src/utils/stepGrouping"

/** AGY-style phase icon per inferred step category. */
const CATEGORY_ICON: Record<StepActionCategory, LucideIcon> = {
	readingFiles: FileSearch,
	editingFiles: Pencil,
	searchingCode: Search,
	runningCommand: Terminal,
	browsing: Globe,
	mcp: Plug,
	delegating: Bot,
	thinking: Brain,
	updatingPlan: ListChecks,
	working: Loader2,
}

interface StepGroupRowProps {
	group: StepGroupItem
	isExpanded: boolean
	onToggleExpand: (ts: number) => void
	renderMessage: (message: ClineMessage, index: number, isLastInGroup: boolean) => React.ReactNode
}

function formatDurationSeconds(seconds: number): string {
	if (seconds < 60) {
		return `${seconds}s`
	}
	const mins = Math.floor(seconds / 60)
	const rem = seconds % 60
	return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

export const StepGroupRow: React.FC<StepGroupRowProps> = memo(
	({ group, isExpanded, onToggleExpand, renderMessage }) => {
		const { t } = useAppTranslation()
		const [now, setNow] = useState(() => Date.now())

		useEffect(() => {
			if (!group.isActive) {
				return
			}
			setNow(Date.now())
			const id = setInterval(() => setNow(Date.now()), 1000)
			return () => clearInterval(id)
		}, [group.isActive])

		const stepCount = countMeaningfulSteps(group.messages)
		const lastMessage = group.messages[group.messages.length - 1]
		const elapsedMs = Math.max(0, group.endTs - group.ts)
		const elapsedSeconds = Math.floor(elapsedMs / 1000)
		// While active, the timer measures the current step, not the whole run, so a
		// multi-minute group does not look like one stalled reasoning request.
		const currentStepElapsedMs = Math.max(0, now - (lastMessage?.ts ?? group.ts))
		const currentStepSeconds = Math.floor(currentStepElapsedMs / 1000)
		const category = inferLatestStepCategory(group.messages)
		const actionLabel = t(`chat:stepGroup.actions.${category}`)
		const stepsPart = t("chat:stepGroup.steps", { count: stepCount })

		let summaryText: string
		if (group.isActive) {
			const activeTitle =
				category === "working"
					? t("chat:stepGroup.working")
					: t("chat:stepGroup.running", { action: actionLabel })
			if (currentStepSeconds > 0) {
				summaryText = `${activeTitle} · ${formatDurationSeconds(currentStepSeconds)} · ${stepsPart}`
			} else if (stepCount > 0) {
				summaryText = `${activeTitle} · ${stepsPart}…`
			} else {
				summaryText = `${activeTitle}…`
			}
		} else {
			const workedPart =
				elapsedSeconds >= 1
					? t("chat:stepGroup.workedFor", { duration: formatDurationSeconds(elapsedSeconds) })
					: undefined
			summaryText = workedPart ? `${workedPart} · ${stepsPart}` : stepsPart
		}

		const PhaseIcon = CATEGORY_ICON[category]
		const visibleMessages = useMemo(() => {
			const filtered = group.messages.filter(
				(msg) =>
					!isSilentApiReqBookkeeping(msg) && !(msg.type === "say" && msg.say === "text" && !msg.text?.trim()),
			)
			return filtered.length > 0 ? filtered : group.messages
		}, [group.messages])

		return (
			<div className="px-3 py-1" data-testid={`step-group-${group.ts}`} data-category={category}>
				<div
					className={cn(
						"w-full max-w-full rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden",
						group.isActive && "border-vscode-focusBorder/40",
					)}>
					<button
						type="button"
						onClick={() => onToggleExpand(group.ts)}
						aria-expanded={isExpanded}
						className={cn(
							"flex w-full max-w-full items-center gap-2 border-0 bg-transparent px-2.5 py-1.5 text-left text-[12.5px] font-medium text-vscode-descriptionForeground shadow-none transition-colors",
							"hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder cursor-pointer select-none",
						)}>
						<span
							className={cn(
								"flex size-5 shrink-0 items-center justify-center rounded-md bg-vscode-foreground/[0.06] text-vscode-descriptionForeground",
								group.isActive && "text-vscode-focusBorder",
							)}
							aria-hidden="true">
							<PhaseIcon
								className={cn("size-3.5", group.isActive && category === "working" && "animate-spin")}
							/>
						</span>
						<span className="min-w-0 flex-1 truncate">{summaryText}</span>
						{group.isActive && category !== "working" && (
							<Loader2 className="size-3.5 shrink-0 animate-spin text-vscode-focusBorder" />
						)}
						<ChevronRight
							className={cn(
								"size-3.5 shrink-0 opacity-70 transition-transform duration-150",
								isExpanded && "rotate-90 opacity-100",
							)}
						/>
					</button>
					{isExpanded && (
						<div className="flex max-h-[340px] flex-col gap-0.5 overflow-y-auto border-t border-vscode-panel-border/50 px-2 py-1.5">
							{visibleMessages.map((msg, idx) => (
								<div key={`${msg.ts}-${idx}`} data-step-category={inferStepCategory(msg)}>
									{renderMessage(msg, idx, idx === visibleMessages.length - 1)}
								</div>
							))}
						</div>
					)}
				</div>
			</div>
		)
	},
)
