import React, { useMemo, useState } from "react"
import { ChevronDown, ChevronRight, CircleCheck, CircleX, Loader } from "lucide-react"
import type { ClineMessage } from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"

import { countRunSummary, parseRunSummary, type SubagentStatus } from "./utils/runSummaryData"

interface RunSummaryProps {
	/** Visible/combined chat messages of the current task. */
	messages: readonly ClineMessage[]
	apiMetrics: {
		totalTokensIn: number
		totalTokensOut: number
		totalCost?: number
		contextTokens: number
	}
	isTaskRunning: boolean
	taskStartTs?: number
	/** Latest todo list of the current task, taken from ChatView's getLatestTodo. */
	todos?: readonly { text?: string; completed?: boolean; status?: string }[]
}

const CATEGORY_KEYS: Record<string, string> = {
	read: "chat:runSummary.categories.read",
	edit: "chat:runSummary.categories.edit",
	command: "chat:runSummary.categories.command",
	search: "chat:runSummary.categories.search",
	browser: "chat:runSummary.categories.browser",
	other: "chat:runSummary.categories.other",
}

function formatDuration(ms: number): string {
	if (ms < 1000) {
		return "0s"
	}
	const seconds = Math.floor(ms / 1000)
	if (seconds < 60) {
		return `${seconds}s`
	}
	const minutes = Math.floor(seconds / 60)
	return `${minutes}m ${seconds % 60}s`
}

function SubagentIcon({ status }: { status: SubagentStatus }) {
	if (status === "completed") {
		return <CircleCheck className="size-3 shrink-0" aria-hidden="true" />
	}
	if (status === "failed" || status === "cancelled") {
		return <CircleX className="size-3 shrink-0" aria-hidden="true" />
	}
	return <Loader className="size-3 shrink-0 animate-spin" aria-hidden="true" />
}

function RunSummary({ messages, apiMetrics, isTaskRunning, taskStartTs, todos }: RunSummaryProps) {
	const { t } = useAppTranslation()
	const [expanded, setExpanded] = useState(false)
	const parsed = useMemo(() => parseRunSummary(messages), [messages])
	const counts = useMemo(() => countRunSummary(parsed, todos), [parsed, todos])

	const duration = isTaskRunning && taskStartTs ? formatDuration(Date.now() - taskStartTs) : undefined
	const phaseLabel = counts.activeStep
		? t(CATEGORY_KEYS[counts.activeStep.category] ?? CATEGORY_KEYS.other)
		: isTaskRunning
			? t("chat:runSummary.thinking")
			: t("chat:runSummary.idle")

	return (
		<div className="px-3 pb-1">
			<div className="rounded-md border border-vscode-panel-border/40 bg-vscode-foreground/[0.02] px-2 py-1 text-[11px] text-vscode-descriptionForeground">
				<button
					type="button"
					className="flex w-full cursor-pointer items-center gap-2 border-none bg-transparent p-0 text-left text-[11px] text-vscode-descriptionForeground"
					onClick={() => setExpanded((value) => !value)}
					aria-expanded={expanded}>
					{expanded ? (
						<ChevronDown className="size-3 shrink-0" aria-hidden="true" />
					) : (
						<ChevronRight className="size-3 shrink-0" aria-hidden="true" />
					)}
					<span className="shrink-0">{phaseLabel}</span>
					{counts.totalSteps > 0 && (
						<span className="shrink-0 opacity-70">· {t("chat:runSummary.steps", { count: counts.totalSteps })}</span>
					)}
					{parsed.subagents.length > 0 && (
						<span className="shrink-0 opacity-70">
							·{" "}
							{t("chat:runSummary.subagents", {
								running: counts.runningSubagents,
								total: parsed.subagents.length,
							})}
						</span>
					)}
					{parsed.checks.length > 0 && (
						<span className="shrink-0 opacity-70">
							·{" "}
							{t("chat:runSummary.checks", {
								passed: counts.passedChecks,
								failed: counts.failedChecks,
							})}
						</span>
					)}
					{duration && <span className="shrink-0 opacity-70">· {duration}</span>}
					<span className="ml-auto shrink-0 truncate opacity-60">
						{t("chat:runSummary.context", {
							used: Math.round(apiMetrics.contextTokens / 1000),
						})}
						{apiMetrics.totalCost !== undefined ? ` · $${apiMetrics.totalCost.toFixed(2)}` : ""}
					</span>
				</button>

				{expanded && counts.hasDetails && (
					<div className="mt-1 flex flex-col gap-1 border-t border-vscode-panel-border/40 pt-1">
						{parsed.steps.length > 0 && (
							<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
								{parsed.steps.map((step) => (
									<span key={step.category} className="opacity-80">
										{t(CATEGORY_KEYS[step.category] ?? CATEGORY_KEYS.other)}: {step.count}
										{step.active ? "…" : ""}
									</span>
								))}
							</div>
						)}
						{parsed.subagents.length > 0 && (
							<div className="flex flex-col gap-0.5">
								{parsed.subagents.map((agent, index) => (
									<div key={index} className="flex items-center gap-1.5">
										<SubagentIcon status={agent.status} />
										<span className="truncate">{agent.role}</span>
										<span className="shrink-0 opacity-60">{agent.status}</span>
									</div>
								))}
							</div>
						)}
						{parsed.checks.length > 0 && (
							<div className="flex flex-col gap-0.5">
								{parsed.checks.map((check, index) => (
									<div key={index} className="flex items-center gap-1.5">
										{check.status === "passed" && <CircleCheck className="size-3 shrink-0" aria-hidden="true" />}
										{check.status === "failed" && <CircleX className="size-3 shrink-0" aria-hidden="true" />}
										{check.status === "running" && (
											<Loader className="size-3 shrink-0 animate-spin" aria-hidden="true" />
										)}
										<span className="shrink-0 truncate">{check.command}</span>
									</div>
								))}
							</div>
						)}
						{counts.todosTotal > 0 && (
							<div className="opacity-80">
								{t("chat:runSummary.todos", { done: counts.todosDone, total: counts.todosTotal })}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	)
}

export default RunSummary
