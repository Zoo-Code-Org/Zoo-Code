import { cn } from "@/lib/utils"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { CheckCircle2, Circle, CircleDot, ListChecks } from "lucide-react"
import { useState, useRef, useMemo, useEffect } from "react"

type TodoStatus = "completed" | "in_progress" | "pending"

function getTodoIcon(status: TodoStatus | null) {
	switch (status) {
		case "completed":
			return <CheckCircle2 className="size-3.5 mt-0.5 shrink-0 text-vscode-charts-green" />
		case "in_progress":
			return <CircleDot className="size-3.5 mt-0.5 shrink-0 text-vscode-charts-yellow" />
		default:
			return <Circle className="size-3.5 mt-0.5 shrink-0 opacity-50" />
	}
}

export function TodoListDisplay({ todos }: { todos: any[] }) {
	const [isCollapsed, setIsCollapsed] = useState(true)
	const { t } = useAppTranslation()
	const ulRef = useRef<HTMLUListElement>(null)
	const itemRefs = useRef<(HTMLLIElement | null)[]>([])
	const scrollIndex = useMemo(() => {
		const inProgressIdx = todos.findIndex((todo: any) => todo.status === "in_progress")
		if (inProgressIdx !== -1) return inProgressIdx
		return todos.findIndex((todo: any) => todo.status !== "completed")
	}, [todos])

	// Find the most important todo to display when collapsed
	const mostImportantTodo = useMemo(() => {
		const inProgress = todos.find((todo: any) => todo.status === "in_progress")
		if (inProgress) return inProgress
		return todos.find((todo: any) => todo.status !== "completed")
	}, [todos])
	useEffect(() => {
		if (isCollapsed) return
		if (!ulRef.current) return
		if (scrollIndex === -1) return
		const target = itemRefs.current[scrollIndex]
		if (target && ulRef.current) {
			const ul = ulRef.current
			const targetTop = target.offsetTop - ul.offsetTop
			const targetHeight = target.offsetHeight
			const ulHeight = ul.clientHeight
			const scrollTo = targetTop - (ulHeight / 2 - targetHeight / 2)
			ul.scrollTop = scrollTo
		}
	}, [todos, isCollapsed, scrollIndex])
	if (!Array.isArray(todos) || todos.length === 0) return null

	const totalCount = todos.length
	const completedCount = todos.filter((todo: any) => todo.status === "completed").length

	const allCompleted = completedCount === totalCount && totalCount > 0
	const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0

	return (
		<div data-todo-list className="mt-1 -mx-2.5 border-t border-vscode-sideBar-background overflow-hidden">
			<div
				className={cn(
					"flex items-center gap-2 pt-2 px-2.5 cursor-pointer select-none text-xs",
					mostImportantTodo?.status === "in_progress" && isCollapsed
						? "text-vscode-charts-yellow"
						: "text-vscode-foreground",
				)}
				onClick={() => setIsCollapsed((v) => !v)}>
				<ListChecks className="size-3.5 shrink-0 opacity-85" />
				<span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
					{isCollapsed
						? allCompleted
							? t("chat:todo.complete", { total: completedCount })
							: mostImportantTodo?.content // show current todo while not done
						: t("chat:todo.partial", { completed: completedCount, total: totalCount })}
				</span>
				{completedCount < totalCount && (
					<div className="shrink-0 text-vscode-descriptionForeground text-[11px] tabular-nums">
						{completedCount}/{totalCount}
					</div>
				)}
			</div>
			{!isCollapsed && (
				<div className="mx-2.5 mt-1.5 h-1 rounded-full bg-vscode-foreground/10 overflow-hidden">
					<div
						className="h-full rounded-full bg-vscode-charts-green transition-all duration-200"
						style={{ width: `${progressPct}%` }}
					/>
				</div>
			)}
			{/* Inline expanded list */}
			{!isCollapsed && (
				<ul ref={ulRef} className="list-none max-h-[300px] overflow-y-auto mt-2 -mb-1 pb-0 px-2 cursor-default">
					{todos.map((todo: any, idx: number) => {
						const icon = getTodoIcon(todo.status as TodoStatus)
						return (
							<li
								key={todo.id || todo.content}
								ref={(el) => (itemRefs.current[idx] = el)}
								className={cn(
									"font-light flex flex-row gap-2 items-start min-h-[20px] leading-normal mb-2",
									todo.status === "in_progress" && "text-vscode-charts-yellow",
									todo.status !== "in_progress" && todo.status !== "completed" && "opacity-60",
								)}>
								{icon}
								<span>{todo.content}</span>
							</li>
						)
					})}
				</ul>
			)}
		</div>
	)
}
