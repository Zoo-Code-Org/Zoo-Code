import { memo } from "react"
import { Bot, Brain, Code2, GitBranch, Globe, Search, Stethoscope, Terminal } from "lucide-react"

import type { ClineSayTool } from "@roo-code/types"
import { useAppTranslation } from "@src/i18n/TranslationContext"

import { PlanCard } from "./PlanCard"
import { SubagentGroupCard } from "./SubagentGroupCard"
import { WidgetCard } from "./WidgetCard"
import { OutsideWorkspaceBadge } from "./OutsideWorkspaceBadge"

interface ExtraToolBlockProps {
	tool: ClineSayTool
	isAsk: boolean
	isPartial?: boolean
	isOutsideWorkspace?: boolean
}

export const EXTRA_TOOL_KINDS = new Set<ClineSayTool["tool"]>([
	"runSubagents",
	"presentPlan",
	"renderWidget",
	"fetchUrl",
	"webSearch",
	"getDiagnostics",
	"codeNavigation",
	"messageSubagent",
	"manageSubagentWorktree",
	"memorySave",
	"readBackgroundOutput",
	"stopBackgroundCommand",
])

export const ExtraToolBlock = memo(
	({ tool, isAsk, isPartial = false, isOutsideWorkspace = false }: ExtraToolBlockProps) => {
		const { t } = useAppTranslation()

		switch (tool.tool) {
			case "runSubagents":
				return <SubagentGroupCard subagents={tool.subagents} isAsk={isAsk} />

			case "presentPlan":
				return (
					<PlanCard
						title={tool.planTitle}
						content={tool.content}
						targetMode={tool.targetMode}
						isAsk={isAsk}
					/>
				)

			case "renderWidget":
				return (
					<WidgetCard
						title={tool.planTitle}
						html={tool.content}
						height={tool.widgetHeight}
						isPartial={isPartial}
					/>
				)

			case "fetchUrl":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Globe className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{isAsk ? t("chat:extraTools.wantsToFetchUrl") : t("chat:extraTools.fetchedUrl")}
						</span>
						{tool.url && (
							<span className="min-w-0 truncate font-mono text-[11px] text-vscode-textLink-foreground">
								{tool.url}
							</span>
						)}
						{isAsk && (isOutsideWorkspace || tool.isOutsideWorkspace) && <OutsideWorkspaceBadge compact />}
					</div>
				)

			case "webSearch":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Search className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{isAsk ? t("chat:extraTools.wantsToSearchWeb") : t("chat:extraTools.searchedWeb")}
						</span>
						{tool.query && <span className="min-w-0 truncate italic">{tool.query}</span>}
						{isAsk && (isOutsideWorkspace || tool.isOutsideWorkspace) && <OutsideWorkspaceBadge compact />}
					</div>
				)

			case "getDiagnostics":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Stethoscope className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{isAsk
								? t("chat:extraTools.wantsToCheckDiagnostics")
								: t("chat:extraTools.checkedDiagnostics")}
						</span>
						{(tool.path || tool.severity) && (
							<span className="min-w-0 truncate font-mono text-[11px]">
								{tool.path || t("chat:extraTools.workspaceScope")}
								{tool.severity ? ` (${tool.severity})` : ""}
							</span>
						)}
					</div>
				)

			case "codeNavigation":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Code2 className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{t("chat:extraTools.codeNavigation", { action: tool.action ?? "symbols" })}
						</span>
						{(tool.path || tool.query) && (
							<span className="min-w-0 truncate font-mono text-[11px]">
								{tool.path ? `${tool.path}${tool.lineNumber ? `:${tool.lineNumber}` : ""}` : tool.query}
							</span>
						)}
					</div>
				)

			case "messageSubagent":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Bot className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{t("chat:extraTools.messageSubagent")}
						</span>
						{tool.subagentId && <code className="text-[11px]">{tool.subagentId}</code>}
						{tool.content && <span className="min-w-0 truncate">{tool.content}</span>}
					</div>
				)

			case "manageSubagentWorktree":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<GitBranch className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{tool.action === "discard"
								? t("chat:extraTools.discardWorktree")
								: t("chat:extraTools.mergeWorktree")}
						</span>
						{tool.subagentId && <code className="text-[11px]">{tool.subagentId}</code>}
					</div>
				)

			case "memorySave":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Brain className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{t("chat:extraTools.memoryAction", { action: tool.action ?? "save" })}
						</span>
						{tool.content && <span className="min-w-0 truncate">{tool.content}</span>}
					</div>
				)

			case "readBackgroundOutput":
			case "stopBackgroundCommand":
				return (
					<div className="flex items-center gap-2 text-xs text-vscode-descriptionForeground">
						<Terminal className="size-3.5 shrink-0 opacity-75" />
						<span className="shrink-0 font-medium text-vscode-foreground">
							{tool.tool === "stopBackgroundCommand"
								? t("chat:extraTools.stopBackground")
								: t("chat:extraTools.readBackground")}
						</span>
						{tool.processId && <code className="text-[11px]">{tool.processId}</code>}
					</div>
				)

			default:
				return null
		}
	},
)

ExtraToolBlock.displayName = "ExtraToolBlock"
