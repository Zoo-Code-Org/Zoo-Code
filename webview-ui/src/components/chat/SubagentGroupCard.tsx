import { memo, useState } from "react"
import {
	Ban,
	Bot,
	CheckCircle2,
	ChevronRight,
	Clock,
	GitBranch,
	GitMerge,
	Loader2,
	Trash2,
	XCircle,
} from "lucide-react"

import type { SubagentItemState } from "@roo-code/types"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import { cn } from "@/lib/utils"

interface SubagentGroupCardProps {
	subagents?: SubagentItemState[]
	isAsk?: boolean
}

function renderStatusIcon(status: SubagentItemState["status"]) {
	switch (status) {
		case "running":
			return <Loader2 className="size-3.5 shrink-0 animate-spin text-vscode-textLink-foreground" />
		case "completed":
			return <CheckCircle2 className="size-3.5 shrink-0 text-vscode-charts-green" />
		case "failed":
			return <XCircle className="size-3.5 shrink-0 text-vscode-errorForeground" />
		case "cancelled":
			return <Ban className="size-3.5 shrink-0 text-vscode-descriptionForeground opacity-70" />
		case "queued":
		default:
			return <Clock className="size-3.5 shrink-0 text-vscode-descriptionForeground opacity-70" />
	}
}

export const SubagentGroupCard = memo(({ subagents = [], isAsk = false }: SubagentGroupCardProps) => {
	const { t } = useAppTranslation()
	const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
	const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null)

	if (subagents.length === 0) {
		return null
	}

	const totalCount = subagents.length
	const completedCount = subagents.filter((s) => s.status === "completed").length
	const isActive = subagents.some((s) => s.status === "running" || s.status === "queued")
	const isGroupCollapsed = userCollapsed ?? (!isAsk && !isActive && totalCount > 1)

	const toggleRow = (id: string) => {
		setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))
	}

	return (
		<div className="flex flex-col gap-1.5">
			<button
				type="button"
				onClick={() => setUserCollapsed(!isGroupCollapsed)}
				aria-expanded={!isGroupCollapsed}
				className="group flex items-center gap-2 rounded-lg border-0 bg-transparent px-1 py-0.5 text-left text-[13px] font-medium text-vscode-foreground hover:bg-vscode-foreground/[0.04] cursor-pointer select-none">
				<Bot className="size-3.5 shrink-0 text-vscode-descriptionForeground" />
				<span className="min-w-0 flex-1 truncate">
					{isAsk
						? t("chat:subagents.wantsToRun", { count: totalCount })
						: isActive
							? t("chat:subagents.running", { completed: completedCount, total: totalCount })
							: t("chat:subagents.completed", { completed: completedCount, total: totalCount })}
				</span>
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 text-vscode-descriptionForeground opacity-60 transition-transform duration-150 group-hover:opacity-100",
						!isGroupCollapsed && "rotate-90 opacity-90",
					)}
				/>
			</button>
			{!isGroupCollapsed && (
				<div className="flex flex-col divide-y divide-vscode-panel-border/40 rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden">
					{subagents.map((agent) => {
						const hasDetails = Boolean(
							agent.summary || agent.error || agent.branch || (agent.changedFiles?.length ?? 0) > 0,
						)
						const isRowExpanded = Boolean(expandedIds[agent.id])
						const accessBadge =
							agent.access === "read_only"
								? t("chat:subagents.readOnly")
								: agent.workspace === "worktree"
									? t("chat:subagents.writeWorktree")
									: t("chat:subagents.writeShared")

						return (
							<div key={agent.id} className="flex flex-col">
								<div
									onClick={hasDetails ? () => toggleRow(agent.id) : undefined}
									className={cn(
										"flex items-center gap-2 px-3 py-1.5 text-xs select-none transition-colors",
										hasDetails && "cursor-pointer hover:bg-vscode-foreground/[0.04]",
									)}>
									{renderStatusIcon(agent.status)}
									<span className="min-w-0 truncate font-medium text-vscode-foreground">
										{agent.role}
									</span>
									<span className="shrink-0 rounded bg-vscode-foreground/[0.07] px-1.5 py-0.5 text-[10px] text-vscode-descriptionForeground">
										{accessBadge}
									</span>
									{agent.currentTool && agent.status === "running" && (
										<span className="min-w-0 truncate font-mono text-[11px] text-vscode-descriptionForeground">
											{agent.currentTool}
										</span>
									)}
									{(agent.changedFiles?.length ?? 0) > 0 && (
										<span className="shrink-0 rounded bg-vscode-charts-green/15 px-1.5 py-0.5 text-[10px] font-medium text-vscode-charts-green">
											{t("chat:subagents.changedFilesCount", {
												count: agent.changedFiles!.length,
											})}
										</span>
									)}
									<span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-vscode-descriptionForeground">
										{t("chat:subagents.turns", { turns: agent.turns, maxTurns: agent.maxTurns })}
									</span>
									{hasDetails && (
										<ChevronRight
											className={cn(
												"size-3.5 shrink-0 text-vscode-descriptionForeground opacity-60 transition-transform duration-150",
												isRowExpanded && "rotate-90 opacity-100",
											)}
										/>
									)}
								</div>
								{isRowExpanded && hasDetails && (
									<div className="border-t border-vscode-panel-border/40 bg-vscode-foreground/[0.015] px-3 py-2 text-xs text-vscode-descriptionForeground flex flex-col gap-1.5">
										{agent.branch && (
											<div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
												<div className="flex items-center gap-1.5">
													<GitBranch className="size-3 shrink-0" />
													<span className="font-medium">
														{t("chat:subagents.worktreeBranch")}:
													</span>
													<code className="text-[11px]">{agent.branch}</code>
												</div>
												{agent.worktreePath && !agent.worktreeResolution && (
													<div className="flex items-center gap-1.5">
														<button
															type="button"
															onClick={() =>
																vscode.postMessage({
																	type: "subagentWorktreeAction",
																	subagentId: agent.id,
																	subagentWorktreeAction: "merge",
																})
															}
															className="inline-flex items-center gap-1 rounded border border-vscode-button-border bg-vscode-button-background px-2 py-0.5 text-[11px] text-vscode-button-foreground hover:bg-vscode-button-hoverBackground cursor-pointer">
															<GitMerge className="size-3" />
															{t("chat:subagents.mergeWorktree")}
														</button>
														<button
															type="button"
															onClick={() =>
																vscode.postMessage({
																	type: "subagentWorktreeAction",
																	subagentId: agent.id,
																	subagentWorktreeAction: "discard",
																})
															}
															className="inline-flex items-center gap-1 rounded border border-vscode-panel-border bg-vscode-button-secondaryBackground px-2 py-0.5 text-[11px] text-vscode-button-secondaryForeground hover:bg-vscode-button-secondaryHoverBackground cursor-pointer">
															<Trash2 className="size-3" />
															{t("chat:subagents.discardWorktree")}
														</button>
													</div>
												)}
											</div>
										)}
										{agent.worktreeResolution && (
											<div className="text-[11px] font-medium text-vscode-descriptionForeground">
												{agent.worktreeResolution === "merged"
													? t("chat:subagents.worktreeMerged")
													: t("chat:subagents.worktreeDiscarded")}
											</div>
										)}
										{agent.changedFiles && agent.changedFiles.length > 0 && (
											<div className="flex flex-col gap-0.5 font-mono text-[11px]">
												{agent.changedFiles.map((fileLine, idx) => (
													<div key={idx} className="truncate text-vscode-foreground/85">
														{fileLine}
													</div>
												))}
											</div>
										)}
										{agent.summary && (
											<div className="whitespace-pre-wrap break-words text-vscode-foreground/90 leading-relaxed">
												{agent.summary}
											</div>
										)}
										{agent.error && (
											<div className="whitespace-pre-wrap break-words text-vscode-errorForeground">
												{agent.error}
											</div>
										)}
									</div>
								)}
							</div>
						)
					})}
				</div>
			)}
		</div>
	)
})

SubagentGroupCard.displayName = "SubagentGroupCard"
