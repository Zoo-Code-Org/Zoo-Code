import React, { memo, useMemo, useState } from "react"
import {
	ArrowUpRight,
	Ban,
	Bot,
	Brain,
	CheckCircle2,
	ChevronUp,
	Circle,
	Clock,
	FileSearch,
	Globe,
	ListChecks,
	Loader2,
	Minimize2,
	PauseCircle,
	Pencil,
	Plug,
	Search,
	Sparkles,
	Terminal,
	XCircle,
	type LucideIcon,
} from "lucide-react"
import type {
	ClineMessage,
	ClineSayTool,
	CustomModePrompts,
	ModeConfig,
	SubagentItemState,
	TodoItem,
} from "@roo-code/types"
import { safeJsonParse } from "@roo/core"
import { getAllModes, getModeBySlug } from "@roo/modes"

import { cn } from "@/lib/utils"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"
import { BUILT_IN_MODE_ICONS, stripLeadingModeEmoji } from "@/utils/modeIcons"
import { inferStepCategory, isSilentApiReqBookkeeping, type StepActionCategory } from "@/utils/stepGrouping"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui"
import { useRooPortal } from "@/components/ui/hooks/useRooPortal"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName } from "./chatControlStyles"

export interface ComposerStatusBarProps {
	messages: ClineMessage[]
	todos?: TodoItem[]
	mode?: string
	customModes?: ModeConfig[]
	customModePrompts?: CustomModePrompts
	isTaskRunning: boolean
	isWaitingForUserAction: boolean
	childTaskIds?: string[]
	contextUsagePercent?: number
	onCondenseContext?: () => void
	isCondensing?: boolean
}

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

interface SubtaskSummary {
	id: string
	mode: string
	label: string
	childTaskId?: string
	isAnswered: boolean
}

interface ExtractedActivity {
	category: StepActionCategory
	toolName?: string
	target?: string
	isCompleted: boolean
}

function shortenTarget(raw?: string): string | undefined {
	if (!raw) return undefined
	const singleLine = raw.trim().split(/\r?\n/)[0]?.trim()
	if (!singleLine) return undefined
	if (singleLine.includes("/") || singleLine.includes("\\")) {
		const parts = singleLine.replace(/\\/g, "/").split("/").filter(Boolean)
		if (parts.length > 0 && !singleLine.includes(" ")) {
			return parts[parts.length - 1]
		}
	}
	return singleLine.length > 48 ? `${singleLine.slice(0, 45)}…` : singleLine
}

function extractLatestActivity(messages: ClineMessage[]): ExtractedActivity {
	let isCompleted = false
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]
		if (
			(msg.type === "say" && msg.say === "completion_result") ||
			(msg.type === "ask" && msg.ask === "completion_result")
		) {
			isCompleted = true
			continue
		}
		if (isSilentApiReqBookkeeping(msg)) continue
		if (
			msg.type === "say" &&
			(msg.say === "task" || msg.say === "user_feedback" || msg.say === "user_feedback_diff")
		) {
			break
		}
		if (msg.type === "say" && msg.say === "text" && !msg.text?.trim()) continue

		if (msg.ask === "command" || msg.say === "command_output") {
			let cmdTarget: string | undefined
			if (msg.ask === "command" && msg.text) {
				cmdTarget = shortenTarget(msg.text)
			} else {
				for (let j = i - 1; j >= 0; j--) {
					if (messages[j]?.ask === "command" && messages[j]?.text) {
						cmdTarget = shortenTarget(messages[j].text)
						break
					}
				}
			}
			return { category: "runningCommand", toolName: "execute_command", target: cmdTarget, isCompleted }
		}

		if ((msg.type === "ask" && msg.ask === "tool") || (msg.type === "say" && msg.say === "tool")) {
			const payload = safeJsonParse<ClineSayTool & { serverName?: string }>(msg.text)
			if (payload?.tool) {
				const target = shortenTarget(
					payload.path || payload.query || payload.url || payload.command || payload.serverName,
				)
				return {
					category: inferStepCategory(msg),
					toolName: payload.tool,
					target,
					isCompleted,
				}
			}
		}

		if (msg.type === "ask" && msg.ask === "use_mcp_server") {
			const payload = safeJsonParse<{ serverName?: string; toolName?: string }>(msg.text)
			return {
				category: "mcp",
				toolName: payload?.toolName,
				target: shortenTarget(payload?.serverName),
				isCompleted,
			}
		}

		if (msg.say === "reasoning") {
			return { category: "thinking", isCompleted }
		}

		if (msg.say === "codebase_search_result") {
			return { category: "searchingCode", isCompleted }
		}
	}

	return { category: "working", isCompleted }
}

function extractSubagentState(
	messages: ClineMessage[],
	childTaskIds: string[] = [],
): {
	subagents: SubagentItemState[]
	subtasks: SubtaskSummary[]
} {
	let subagents: SubagentItemState[] = []
	const subtasks: SubtaskSummary[] = []
	let childIdx = 0

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]
		const isTool = (msg.type === "ask" && msg.ask === "tool") || (msg.type === "say" && msg.say === "tool")
		if (!isTool || !msg.text) continue

		const payload = safeJsonParse<ClineSayTool & { childTaskId?: string }>(msg.text)
		if (!payload) continue

		if (payload.tool === "runSubagents" && Array.isArray(payload.subagents)) {
			subagents = payload.subagents
		} else if (payload.tool === "newTask") {
			const linkedChildId = payload.childTaskId ?? childTaskIds[childIdx]
			if (msg.isAnswered === true || payload.childTaskId) {
				childIdx++
			}
			subtasks.push({
				id: msg.messageId || `subtask-${msg.ts}-${i}`,
				mode: payload.mode || "code",
				label: shortenTarget(payload.content) || payload.mode || "subtask",
				childTaskId: linkedChildId,
				isAnswered: msg.isAnswered === true,
			})
		}
	}

	return { subagents, subtasks }
}

function renderSubagentStatusIcon(status: SubagentItemState["status"]) {
	switch (status) {
		case "running":
			return <Loader2 className="size-3 shrink-0 animate-spin text-vscode-textLink-foreground" />
		case "completed":
			return <CheckCircle2 className="size-3 shrink-0 text-vscode-charts-green" />
		case "failed":
			return <XCircle className="size-3 shrink-0 text-vscode-errorForeground" />
		case "cancelled":
			return <Ban className="size-3 shrink-0 text-vscode-descriptionForeground opacity-70" />
		case "queued":
		default:
			return <Clock className="size-3 shrink-0 text-vscode-descriptionForeground opacity-70" />
	}
}

export const ComposerStatusBar: React.FC<ComposerStatusBarProps> = memo(
	({
		messages,
		todos = [],
		mode,
		customModes,
		isTaskRunning,
		isWaitingForUserAction,
		childTaskIds,
		contextUsagePercent,
		onCondenseContext,
		isCondensing = false,
	}) => {
		const { t } = useAppTranslation()
		const portalContainer = useRooPortal("roo-portal")
		const [open, setOpen] = useState(false)

		const activity = useMemo(() => extractLatestActivity(messages), [messages])
		const { subagents, subtasks } = useMemo(
			() => extractSubagentState(messages, childTaskIds),
			[messages, childTaskIds],
		)

		const modeInfo = useMemo(() => {
			if (!mode) return null
			const allModes = getAllModes(customModes)
			const found = getModeBySlug(mode, customModes) ?? allModes.find((m) => m.slug === mode)
			const builtIn = mode in BUILT_IN_MODE_ICONS
			const key = `chat:modeSelector.modes.${mode}.name`
			const translated = t(key)
			const fallbackName = found ? stripLeadingModeEmoji(found.name) : mode
			const name = builtIn && translated !== key ? translated : fallbackName
			return {
				slug: mode,
				name,
				Icon: BUILT_IN_MODE_ICONS[mode] ?? Sparkles,
			}
		}, [mode, customModes, t])

		const safeTodos = useMemo(() => (Array.isArray(todos) ? todos : []), [todos])
		const todoTotal = safeTodos.length
		const todoDone = useMemo(() => safeTodos.filter((item) => item.status === "completed").length, [safeTodos])

		const subagentTotal = subagents.length > 0 ? subagents.length : subtasks.length
		const subagentCompleted =
			subagents.length > 0
				? subagents.filter((s) => s.status === "completed").length
				: subtasks.filter((s) => s.isAnswered).length
		const subagentActive =
			subagents.length > 0 && subagents.some((s) => s.status === "running" || s.status === "queued")

		const actionLabel = t(`chat:stepGroup.actions.${activity.category}`, { defaultValue: activity.category })
		const ActivityIcon = CATEGORY_ICON[activity.category]

		let stateLabel: string
		if (isTaskRunning) {
			stateLabel =
				activity.category === "working"
					? t("chat:composerStatus.running")
					: `${t("chat:composerStatus.running")}: ${actionLabel}`
		} else if (isWaitingForUserAction) {
			stateLabel = t("chat:composerStatus.waiting")
		} else if (activity.isCompleted) {
			stateLabel = t("chat:composerStatus.completed")
		} else {
			stateLabel = t("chat:composerStatus.idle")
		}

		const hasTodoChip = todoTotal > 0
		const allTodosDone = todoTotal > 0 && todoDone === todoTotal
		const todoPercent = todoTotal > 0 ? Math.round((todoDone / todoTotal) * 100) : 0
		const showCompactSuggestion =
			typeof contextUsagePercent === "number" &&
			contextUsagePercent >= 80 &&
			!isTaskRunning &&
			Boolean(onCondenseContext)

		return (
			<div className="flex min-w-0 max-w-full items-center gap-1.5" data-testid="composer-status-bar">
				{showCompactSuggestion && (
					<button
						type="button"
						disabled={isCondensing}
						onClick={onCondenseContext}
						data-testid="composer-compact-trigger"
						title={t("chat:task.condenseContext")}
						className={cn(
							"inline-flex shrink-0 items-center gap-1 rounded-full border border-vscode-editorWarning-foreground/35 bg-vscode-editorWarning-foreground/10 px-2 py-0.5 text-[11px] font-medium text-vscode-editorWarning-foreground transition-colors",
							"hover:bg-vscode-editorWarning-foreground/18 cursor-pointer disabled:opacity-50 disabled:cursor-default",
						)}>
						<Minimize2 className="size-3 shrink-0" aria-hidden="true" />
						<span>
							{contextUsagePercent}% · {t("chat:composerStatus.compact", { defaultValue: "Compact" })}
						</span>
					</button>
				)}
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger asChild>
						<button
							type="button"
							aria-expanded={open}
							data-testid="composer-status-trigger"
							className={cn(
								"inline-flex max-w-full items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-0.5 text-left text-[11.5px] text-vscode-descriptionForeground shadow-none transition-colors",
								"hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder cursor-pointer select-none",
								open && "bg-vscode-foreground/[0.04] text-vscode-foreground",
							)}>
							<span className="flex min-w-0 items-center gap-1.5">
								{isTaskRunning ? (
									<Loader2
										className="size-3 shrink-0 animate-spin text-vscode-textLink-foreground"
										aria-hidden="true"
									/>
								) : isWaitingForUserAction ? (
									<PauseCircle
										className="size-3 shrink-0 text-vscode-editorWarning-foreground"
										aria-hidden="true"
									/>
								) : activity.isCompleted ? (
									<span
										className="size-1.5 shrink-0 rounded-full bg-vscode-charts-green"
										aria-hidden="true"
									/>
								) : (
									<span
										className="size-1.5 shrink-0 rounded-full bg-vscode-descriptionForeground/50"
										aria-hidden="true"
									/>
								)}
								<span className="min-w-0 truncate font-medium text-vscode-foreground/85">
									{stateLabel}
								</span>
								{activity.target && messages.length > 0 && (
									<span className="hidden sm:inline-block max-w-[130px] truncate rounded bg-vscode-foreground/[0.05] px-1.5 py-0 text-[10.5px] font-mono text-vscode-descriptionForeground">
										{activity.target}
									</span>
								)}
							</span>

							<span className="flex shrink-0 items-center gap-2">
								{subagentTotal > 0 && (
									<span
										data-testid="composer-status-subagents"
										className={cn(
											"inline-flex items-center gap-1 text-[11px] tabular-nums",
											subagentActive
												? "text-vscode-textLink-foreground font-medium"
												: "text-vscode-descriptionForeground",
										)}>
										<Bot
											className={cn("size-3 shrink-0", subagentActive && "animate-pulse")}
											aria-hidden="true"
										/>
										<span>
											{subagentCompleted}/{subagentTotal}
										</span>
									</span>
								)}

								{hasTodoChip && (
									<span
										data-testid="composer-status-plan"
										className={cn(
											"inline-flex items-center gap-1 text-[11px] tabular-nums",
											allTodosDone
												? "text-vscode-charts-green"
												: isTaskRunning
													? "text-vscode-foreground/90 font-medium"
													: "text-vscode-descriptionForeground",
										)}>
										<ListChecks className="size-3 shrink-0" aria-hidden="true" />
										<span>
											{todoDone}/{todoTotal}
										</span>
									</span>
								)}

								{modeInfo && (
									<span
										data-testid="composer-status-mode"
										className="inline-flex items-center gap-1 text-[11px] text-vscode-descriptionForeground">
										<modeInfo.Icon className="size-3 shrink-0 opacity-80" aria-hidden="true" />
										<span className="max-w-[76px] truncate">{modeInfo.name}</span>
									</span>
								)}

								<ChevronUp
									className={cn(
										"size-3 shrink-0 opacity-60 transition-transform duration-150",
										open && "rotate-180 opacity-100",
									)}
									aria-hidden="true"
								/>
							</span>
						</button>
					</PopoverTrigger>

					<PopoverContent
						side="top"
						align="end"
						sideOffset={6}
						container={portalContainer}
						onOpenAutoFocus={(e) => e.preventDefault()}
						onCloseAutoFocus={(e) => e.preventDefault()}
						data-testid="composer-status-menu"
						className={cn(
							chatMenuBoundsClassName,
							chatMenuSurfaceClassName,
							"w-[min(360px,calc(100vw-24px))] rounded-xl p-2.5 text-xs shadow-lg",
						)}>
						<div className="flex flex-col gap-2.5">
							{/* Agent & Mode section */}
							<div className="flex flex-col gap-1.5">
								<div className="flex items-center justify-between gap-2">
									<span className="text-[10.5px] font-semibold uppercase tracking-wider text-vscode-descriptionForeground/80">
										{t("chat:composerStatus.agentSection")}
									</span>
									{modeInfo && (
										<span className="inline-flex items-center gap-1 rounded-md bg-vscode-foreground/[0.06] px-1.5 py-0.5 text-[11px] font-medium text-vscode-foreground">
											<modeInfo.Icon className="size-3 shrink-0 opacity-80" aria-hidden="true" />
											<span>{modeInfo.name}</span>
										</span>
									)}
								</div>
								<div className="flex items-center gap-2 rounded-lg bg-vscode-foreground/[0.03] px-2 py-1.5">
									{isWaitingForUserAction ? (
										<PauseCircle
											className="size-3.5 shrink-0 text-vscode-editorWarning-foreground"
											aria-hidden="true"
										/>
									) : !isTaskRunning && activity.isCompleted ? (
										<CheckCircle2
											className="size-3.5 shrink-0 text-vscode-charts-green"
											aria-hidden="true"
										/>
									) : !isTaskRunning && activity.category === "working" ? (
										<Circle
											className="size-3.5 shrink-0 text-vscode-descriptionForeground opacity-70"
											aria-hidden="true"
										/>
									) : (
										<ActivityIcon
											className={cn(
												"size-3.5 shrink-0 text-vscode-descriptionForeground",
												isTaskRunning &&
													activity.category === "working" &&
													"animate-spin text-vscode-textLink-foreground",
											)}
											aria-hidden="true"
										/>
									)}
									<div className="flex min-w-0 flex-1 flex-col">
										<span className="truncate font-medium text-vscode-foreground">
											{stateLabel}
										</span>
										{(activity.toolName || activity.target) && messages.length > 0 && (
											<span className="truncate font-mono text-[10.5px] text-vscode-descriptionForeground">
												{activity.toolName}
												{activity.toolName && activity.target ? " · " : ""}
												{activity.target}
											</span>
										)}
									</div>
								</div>
							</div>

							{/* Subagents section */}
							<div className="flex flex-col gap-1.5 border-t border-vscode-panel-border/40 pt-2">
								<div className="flex items-center justify-between gap-2">
									<span className="text-[10.5px] font-semibold uppercase tracking-wider text-vscode-descriptionForeground/80">
										{t("chat:composerStatus.subagentsSection")}
									</span>
									{subagentTotal > 0 && (
										<span className="text-[11px] tabular-nums text-vscode-descriptionForeground">
											{subagentCompleted}/{subagentTotal}
										</span>
									)}
								</div>
								{subagents.length > 0 ? (
									<div className="flex max-h-28 flex-col gap-1 overflow-y-auto">
										{subagents.map((agent) => (
											<div
												key={agent.id}
												className="flex items-center justify-between gap-2 rounded-md bg-vscode-foreground/[0.025] px-2 py-1">
												<span className="flex min-w-0 items-center gap-1.5">
													{renderSubagentStatusIcon(agent.status)}
													<span className="truncate font-medium text-vscode-foreground">
														{agent.role}
													</span>
													{agent.currentTool && agent.status === "running" && (
														<span className="truncate font-mono text-[10.5px] text-vscode-descriptionForeground">
															· {agent.currentTool}
														</span>
													)}
												</span>
												<span className="shrink-0 text-[10.5px] tabular-nums text-vscode-descriptionForeground">
													{agent.turns}/{agent.maxTurns}
												</span>
											</div>
										))}
									</div>
								) : subtasks.length > 0 ? (
									<div className="flex max-h-28 flex-col gap-1 overflow-y-auto">
										{subtasks.map((st) => (
											<div
												key={st.id}
												className="flex items-center justify-between gap-2 rounded-md bg-vscode-foreground/[0.025] px-2 py-1">
												<span className="flex min-w-0 items-center gap-1.5">
													{st.isAnswered ? (
														<CheckCircle2 className="size-3 shrink-0 text-vscode-charts-green" />
													) : (
														<Clock className="size-3 shrink-0 text-vscode-descriptionForeground opacity-70" />
													)}
													<span className="truncate font-medium text-vscode-foreground">
														{st.label}
													</span>
												</span>
												{st.childTaskId && (
													<button
														type="button"
														onClick={() => {
															vscode.postMessage({
																type: "showTaskWithId",
																text: st.childTaskId,
															})
															setOpen(false)
														}}
														aria-label={t("chat:subtasks.goToSubtask")}
														className="inline-flex shrink-0 items-center gap-0.5 border-0 bg-transparent p-0 text-[10.5px] text-vscode-textLink-foreground hover:underline cursor-pointer">
														<span>{st.mode}</span>
														<ArrowUpRight className="size-3" />
													</button>
												)}
											</div>
										))}
									</div>
								) : (
									<span className="text-[11px] text-vscode-descriptionForeground/75">
										{t("chat:composerStatus.noSubagents")}
									</span>
								)}
							</div>

							{/* Plan / Todo section */}
							<div className="flex flex-col gap-1.5 border-t border-vscode-panel-border/40 pt-2">
								<div className="flex items-center justify-between gap-2">
									<span className="text-[10.5px] font-semibold uppercase tracking-wider text-vscode-descriptionForeground/80">
										{t("chat:composerStatus.planSection")}
									</span>
									{todoTotal > 0 && (
										<span className="text-[11px] tabular-nums text-vscode-descriptionForeground">
											{todoDone}/{todoTotal}
										</span>
									)}
								</div>
								{todoTotal > 0 ? (
									<>
										<div className="h-1 w-full overflow-hidden rounded-full bg-vscode-foreground/10">
											<div
												className={cn(
													"h-full transition-all duration-200",
													allTodosDone
														? "bg-vscode-charts-green"
														: "bg-vscode-textLink-foreground",
												)}
												style={{ width: `${todoPercent}%` }}
											/>
										</div>
										<ul className="m-0 flex max-h-32 list-none flex-col gap-1 overflow-y-auto pl-0">
											{safeTodos.map((item, idx) => {
												const isDone = item.status === "completed"
												const isInProgress = item.status === "in_progress"
												return (
													<li
														key={item.id || `${idx}-${item.content}`}
														className={cn(
															"flex items-start gap-1.5 text-[11px] leading-snug",
															isDone &&
																"text-vscode-descriptionForeground/75 line-through",
															isInProgress && "font-medium text-vscode-foreground",
															!isDone &&
																!isInProgress &&
																"text-vscode-descriptionForeground",
														)}>
														{isDone ? (
															<CheckCircle2 className="mt-0.5 size-3 shrink-0 text-vscode-charts-green" />
														) : isInProgress && isTaskRunning ? (
															<Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-vscode-focusBorder" />
														) : (
															<Circle className="mt-0.5 size-3 shrink-0 opacity-60" />
														)}
														<span className="min-w-0 break-words">{item.content}</span>
													</li>
												)
											})}
										</ul>
									</>
								) : (
									<span className="text-[11px] text-vscode-descriptionForeground/75">
										{t("chat:composerStatus.noPlan")}
									</span>
								)}
							</div>
						</div>
					</PopoverContent>
				</Popover>
			</div>
		)
	},
)
