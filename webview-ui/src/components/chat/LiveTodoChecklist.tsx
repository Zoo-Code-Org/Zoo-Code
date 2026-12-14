import React, { memo, useMemo, useState } from "react"
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2 } from "lucide-react"
import type { TodoItem } from "@roo-code/types"

import { cn } from "@src/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"

interface LiveTodoChecklistProps {
	todos?: TodoItem[]
	/** True while the task is still running; a lingering pending todo then keeps a static icon. */
	isActive?: boolean
	className?: string
}

export const LiveTodoChecklist: React.FC<LiveTodoChecklistProps> = memo(({ todos, isActive = false, className }) => {
	const { t } = useAppTranslation()
	const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null)

	const safeTodos = useMemo(() => (Array.isArray(todos) ? todos : []), [todos])
	const total = safeTodos.length
	const completed = useMemo(() => safeTodos.filter((item) => item.status === "completed").length, [safeTodos])
	const activeItem = useMemo(
		() =>
			safeTodos.find((item) => item.status === "in_progress") ??
			safeTodos.find((item) => item.status !== "completed"),
		[safeTodos],
	)

	if (total === 0) {
		return null
	}

	const allDone = completed === total
	// The task may finish with intentionally undone items (for example a user decision).
	// Only animate while the task is active so a finished checklist does not look busy.
	const showActivity = isActive && !allDone
	const isCollapsed = userCollapsed !== null ? userCollapsed : allDone

	return (
		<div
			data-testid="live-todo-checklist"
			className={cn(
				"mx-3 my-1.5 rounded-xl border border-vscode-foreground/12 bg-vscode-foreground/[0.03] px-3 py-2 text-xs",
				className,
			)}>
			<button
				type="button"
				onClick={() => setUserCollapsed(!isCollapsed)}
				aria-expanded={!isCollapsed}
				className="flex w-full items-center justify-between gap-2 border-0 bg-transparent p-0 text-left cursor-pointer select-none text-vscode-foreground focus:outline-none">
				<span className="flex min-w-0 items-center gap-1.5">
					{allDone ? (
						<CheckCircle2 className="size-3.5 shrink-0 text-vscode-charts-green" />
					) : showActivity ? (
						<Loader2 className="size-3.5 shrink-0 animate-spin text-vscode-focusBorder" />
					) : (
						<Circle className="size-3.5 shrink-0 text-vscode-descriptionForeground opacity-60" />
					)}
					<span className="truncate font-medium text-[12px]">
						{isCollapsed && activeItem ? activeItem.content : t("chat:liveChecklist.title")}
					</span>
				</span>
				<span className="flex shrink-0 items-center gap-1.5 text-[11px] text-vscode-descriptionForeground">
					<span>{t("chat:liveChecklist.progress", { completed, total })}</span>
					{isCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
				</span>
			</button>

			{!isCollapsed && (
				<ul className="mt-2 space-y-1.5 list-none pl-0 m-0">
					{safeTodos.map((item, idx) => {
						const isDone = item.status === "completed"
						const isInProgress = item.status === "in_progress"
						return (
							<li
								key={item.id || `${idx}-${item.content}`}
								className={cn(
									"flex items-start gap-2 leading-snug",
									isDone && "text-vscode-descriptionForeground/80",
									isInProgress && "text-vscode-foreground font-medium",
									!isDone && !isInProgress && "text-vscode-descriptionForeground",
								)}>
								{isDone ? (
									<CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-vscode-charts-green" />
								) : isInProgress && isActive ? (
									<Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-vscode-focusBorder" />
								) : (
									<Circle className="mt-0.5 size-3.5 shrink-0 opacity-45" />
								)}
								<span className="min-w-0 break-words text-[12.5px]">{item.content}</span>
							</li>
						)
					})}
				</ul>
			)}
		</div>
	)
})
