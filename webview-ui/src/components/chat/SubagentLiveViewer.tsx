import { useCallback, useEffect, useState } from "react"
import { useEvent } from "react-use"
import { Bot, CheckCircle2, ChevronDown, ChevronUp, ClipboardList, ListChecks, X } from "lucide-react"

import type { ExtensionMessage, SubagentRunSnapshot, SubagentToolActivity } from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Modal } from "@src/components/common/Modal"
import { Button } from "@src/components/ui"
import { vscode } from "@src/utils/vscode"
import { cn } from "@src/lib/utils"

import { Markdown } from "./Markdown"

interface SubagentLiveViewerProps {
	runId: string
	title: string
	isOpen: boolean
	/** Latest run snapshot, so the dashboard can show progress without fetching. */
	run?: SubagentRunSnapshot
	/** True when the run already reached a terminal state. */
	ended?: boolean
	onClose: () => void
}

/** Formats a millisecond duration as a compact string, e.g. `2m 5s`, `8.4s`. */
function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) {
		return ""
	}
	const totalSeconds = ms / 1000
	if (totalSeconds < 60) {
		return `${totalSeconds.toFixed(1)}s`
	}
	const minutes = Math.floor(totalSeconds / 60)
	const seconds = Math.round(totalSeconds % 60)
	return `${minutes}m ${seconds}s`
}

function statusLabel(status: SubagentRunSnapshot["status"]): { key: string; tone: string } {
	switch (status) {
		case "running":
			return { key: "chat:subagents.dashRunning", tone: "text-yellow-600" }
		case "completed":
			return { key: "chat:subagents.dashCompleted", tone: "text-green-600" }
		case "failed":
			return { key: "chat:subagents.dashFailed", tone: "text-red-600" }
		case "cancelled":
			return { key: "chat:subagents.dashCancelled", tone: "text-vscode-descriptionForeground" }
		default:
			return { key: "chat:subagents.dashQueued", tone: "text-vscode-descriptionForeground" }
	}
}

/** Human label for one activity entry, falling back to the raw tool name. */
function actionLabel(activity: SubagentToolActivity, t: (k: string) => string): string {
	return activity.labelKey ? t(`chat:subagents.actions.${activity.labelKey}`) : activity.tool
}

/**
 * Read-only progress view for one subagent run. It leads with the instruction
 * the subagent was given, then shows the sequence of steps it has performed so
 * far, and the conclusion appears at the bottom once the run finishes. The raw
 * conversation (tool calls, outputs) is intentionally not shown here.
 */
export const SubagentLiveViewer = ({ runId, title, isOpen, run, ended = false, onClose }: SubagentLiveViewerProps) => {
	const { t } = useAppTranslation()
	const [snapshot, setSnapshot] = useState<SubagentRunSnapshot | undefined>(run)
	const [now, setNow] = useState(Date.now())
	const [progressExpanded, setProgressExpanded] = useState(false)

	useEffect(() => {
		if (!isOpen || !runId) {
			return
		}
		setSnapshot(run)
		vscode.postMessage({ type: "setSubagentLiveViewer", runId, open: true })

		return () => {
			vscode.postMessage({ type: "setSubagentLiveViewer", runId, open: false })
		}
	}, [isOpen, runId, run])

	// Tick once a second while open so the elapsed clock moves for active runs.
	// Terminal runs ignore `now` in the render (they use `durationMs`).
	useEffect(() => {
		if (!isOpen) {
			return
		}
		const id = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(id)
	}, [isOpen])

	const onMessage = useCallback(
		(event: MessageEvent) => {
			const message: ExtensionMessage = event.data
			if (message.type === "subagentUpdate" && message.subagentUpdate) {
				const match = message.subagentUpdate.runs.find((snap) => snap.runId === runId)
				if (match) {
					setSnapshot((prev) => ({ ...prev, ...match }))
				}
			}
		},
		[runId],
	)

	useEvent("message", onMessage)

	const status: SubagentRunSnapshot["status"] = snapshot?.status ?? (ended ? "completed" : "running")
	const badge = statusLabel(status)
	const isTerminal = status === "completed" || status === "failed" || status === "cancelled"
	const startedAt = snapshot?.startedAt
	const elapsed =
		startedAt === undefined ? undefined : formatDuration(snapshot?.durationMs ?? (isTerminal ? 0 : now - startedAt))
	const runActivity = snapshot?.activity ?? []

	// The activity is appended in chronological order (oldest to newest). The
	// dashboard stays compact by showing only the most recent few entries; the
	// rest are revealed when the "show all" toggle is opened.
	const RECENT_ACTIVITY_LIMIT = 5
	const hasMoreActivity = runActivity.length > RECENT_ACTIVITY_LIMIT
	const visibleActivity =
		hasMoreActivity && !progressExpanded ? runActivity.slice(-RECENT_ACTIVITY_LIMIT) : runActivity
	const hiddenCount = hasMoreActivity && !progressExpanded ? runActivity.length - RECENT_ACTIVITY_LIMIT : 0

	return (
		<Modal isOpen={isOpen} onClose={onClose}>
			<div className="flex items-center justify-between gap-2 border-b border-vscode-panel-border px-4 py-2.5">
				<div className="flex items-center gap-2 min-w-0">
					<Bot className="size-4 shrink-0" />
					<span className="text-xs font-medium truncate">{snapshot?.agentName ?? title}</span>
				</div>
				<div className="flex items-center gap-3 shrink-0">
					<span className={cn("text-xs font-medium", badge.tone)}>{t(badge.key)}</span>
					{elapsed && (
						<span className="text-vscode-descriptionForeground text-xs font-mono tabular-nums">
							{elapsed}
						</span>
					)}
					<Button variant="ghost" size="icon" onClick={onClose} aria-label={t("chat:subagents.close")}>
						<X className="size-4" />
					</Button>
				</div>
			</div>

			<div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
				<Section icon={<ClipboardList className="size-3.5" />} label={t("chat:subagents.dashInstruction")}>
					<Instruction snapshot={snapshot} t={t} />
				</Section>

				<Section
					icon={<ListChecks className="size-3.5" />}
					label={t("chat:subagents.dashProgress")}
					action={
						hasMoreActivity ? (
							<button
								className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider hover:bg-vscode-list-hoverBackground hover:text-vscode-foreground"
								onClick={() => setProgressExpanded((v) => !v)}
								aria-expanded={progressExpanded}>
								{progressExpanded ? (
									<ChevronUp className="size-3.5" />
								) : (
									<ChevronDown className="size-3.5" />
								)}
								{progressExpanded
									? t("chat:subagents.dashShowLess")
									: t("chat:subagents.dashShowMoreCount", { count: hiddenCount })}
							</button>
						) : undefined
					}>
					{runActivity.length === 0 ? (
						<div className="text-xs text-vscode-descriptionForeground">
							{t("chat:subagents.dashStarting")}
						</div>
					) : (
						<div className="flex flex-col">
							{visibleActivity.map((activity) => (
								<div key={activity.id} className="flex items-baseline gap-2 py-0.5 text-sm">
									<span className="w-5 flex-none text-xs text-vscode-descriptionForeground tabular-nums">
										{runActivity.findIndex((candidate) => candidate.id === activity.id) + 1}
									</span>
									<span className="truncate">
										<span className="font-medium">{actionLabel(activity, t)}</span>
										{activity.path && (
											<span className="text-vscode-descriptionForeground">
												{" "}
												· {activity.path}
											</span>
										)}
									</span>
								</div>
							))}
						</div>
					)}
					{status === "running" && snapshot?.currentAction && (
						<div className="mt-2 flex items-center gap-2 rounded border border-vscode-panel-border bg-vscode-editorWidget-background/40 px-3 py-2 text-sm">
							<span className="size-2 flex-none rounded-full bg-yellow-500 animate-pulse" />
							<span className="shrink-0 text-vscode-descriptionForeground">
								{t("chat:subagents.dashWorkingOn")}
							</span>
							<span className="truncate">{snapshot.currentAction}</span>
						</div>
					)}
				</Section>

				<Conclusion snapshot={snapshot} status={status} t={t} />
			</div>
		</Modal>
	)
}

function Section({
	icon,
	label,
	action,
	children,
}: {
	icon: React.ReactNode
	label: string
	action?: React.ReactNode
	children: React.ReactNode
}) {
	return (
		<div>
			<div className="mb-2 flex items-center gap-1.5 text-vscode-descriptionForeground">
				<span className="flex size-3.5 items-center justify-center">{icon}</span>
				<span className="text-[10px] font-bold uppercase tracking-wider">{label}</span>
				{action && <span className="ml-auto">{action}</span>}
			</div>
			{children}
		</div>
	)
}

/**
 * The instruction the subagent was given. It shows the short description by
 * default; clicking the description toggles the full prompt open, so the
 * dashboard stays compact at a glance but the exact task text is one click
 * away.
 */
function Instruction({ snapshot, t }: { snapshot?: SubagentRunSnapshot; t: (k: string) => string }) {
	const [open, setOpen] = useState(false)
	const prompt = snapshot?.prompt
	const canToggle = Boolean(prompt && prompt !== snapshot?.description)
	return (
		<div>
			<button
				className={cn(
					"flex w-full items-start gap-2 border-l-2 border-vscode-panel-border pl-3 text-left text-sm leading-relaxed break-words",
					canToggle && "cursor-pointer hover:text-vscode-foreground",
				)}
				onClick={() => canToggle && setOpen((v) => !v)}
				aria-expanded={open}
				disabled={!canToggle}>
				<span className="min-w-0 flex-1">{snapshot?.description || t("chat:subagents.dashStarting")}</span>
				{canToggle && (
					<ChevronDown
						className={cn(
							"mt-0.5 size-3.5 shrink-0 text-vscode-descriptionForeground transition-transform",
							open && "rotate-180",
						)}
					/>
				)}
			</button>
			{open && prompt && (
				<pre className="mt-2 ml-3 max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded border border-vscode-panel-border bg-vscode-editorWidget-background/40 p-3 font-mono text-xs leading-relaxed">
					{prompt}
				</pre>
			)}
		</div>
	)
}

/** Terminal state only: the conclusion appears once the run finishes. */
function Conclusion({
	snapshot,
	status,
	t,
}: {
	snapshot?: SubagentRunSnapshot
	status: SubagentRunSnapshot["status"]
	t: (k: string) => string
}) {
	if (status === "running" || status === "queued") {
		return null
	}

	let body: React.ReactNode
	let tone: string
	if (status === "failed") {
		tone = "text-red-600"
		body = <div className="whitespace-pre-wrap break-words text-sm text-red-600">{snapshot?.error}</div>
	} else if (status === "cancelled") {
		tone = "text-vscode-descriptionForeground"
		body = (
			<div className="text-sm text-vscode-descriptionForeground">{t("chat:subagents.dashCancelledOutcome")}</div>
		)
	} else {
		tone = "text-green-600"
		const summary = snapshot?.summary
		body = summary ? (
			<Markdown markdown={summary} />
		) : (
			<div className="text-sm text-vscode-descriptionForeground">{t("chat:subagents.dashNoSummary")}</div>
		)
	}

	return (
		<Section icon={<CheckCircle2 className={cn("size-3.5", tone)} />} label={t("chat:subagents.dashConclusion")}>
			<div className="border-l-2 border-vscode-panel-border pl-3">
				{snapshot?.partial && (
					<div className="mb-2 text-xs font-medium text-yellow-600">{t("chat:subagents.dashPartial")}</div>
				)}
				{body}
			</div>
		</Section>
	)
}
