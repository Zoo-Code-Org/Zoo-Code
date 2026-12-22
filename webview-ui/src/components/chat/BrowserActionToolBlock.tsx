import React from "react"
import { ChevronRight, Compass } from "lucide-react"

import type { ClineSayTool } from "@roo-code/types"

import { cn } from "@/lib/utils"
import { ToolUseBlock, ToolUseBlockHeader } from "../common/ToolUseBlock"
import Thumbnails from "../common/Thumbnails"
import { OutsideWorkspaceBadge } from "./OutsideWorkspaceBadge"

export interface BrowserActionToolBlockProps {
	tool: ClineSayTool
	isAsk: boolean
	isAnswered?: boolean
	isOutsideWorkspace?: boolean
	images?: string[]
	isExpanded: boolean
	onToggleExpand: () => void
	headerStyle: React.CSSProperties
	t: (key: string, options?: Record<string, unknown>) => string
}

export function BrowserActionToolBlock({
	tool,
	isAsk,
	isAnswered = false,
	isOutsideWorkspace = false,
	images,
	isExpanded,
	onToggleExpand,
	headerStyle,
	t,
}: BrowserActionToolBlockProps) {
	const actionName = tool.action ?? "action"
	const actionLabel = t(`chat:browser.actions.${actionName}`, { defaultValue: actionName })
	const detail = tool.url || tool.coordinate || tool.text
	const hasExpandableDetails = Boolean(tool.logs || (images && images.length > 0))
	const isCompact = !isAsk || isAnswered

	if (isCompact) {
		return (
			<div className="flex flex-col gap-1">
				<div
					onClick={hasExpandableDetails ? onToggleExpand : undefined}
					className={cn(
						"group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground transition-colors",
						hasExpandableDetails &&
							"cursor-pointer select-none hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground",
					)}>
					<Compass className="size-3.5 shrink-0 opacity-75" />
					<span className="shrink-0 font-medium text-vscode-foreground/90">
						{t("chat:browser.did", { action: actionLabel })}
					</span>
					{detail && (
						<code className="min-w-0 flex-1 truncate font-mono text-[11px] text-vscode-descriptionForeground">
							{detail}
						</code>
					)}
					{hasExpandableDetails && (
						<ChevronRight
							className={cn(
								"ml-auto size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
								isExpanded && "rotate-90 opacity-90",
							)}
						/>
					)}
				</div>
				{isExpanded && hasExpandableDetails && (
					<div className="pl-5 flex flex-col gap-1.5">
						{images && images.length > 0 && <Thumbnails images={images} />}
						{tool.logs && (
							<pre className="rounded-lg border border-vscode-panel-border/60 bg-vscode-editor-background px-3 py-2 text-xs font-mono whitespace-pre-wrap break-words max-h-48 overflow-y-auto text-vscode-descriptionForeground">
								{tool.logs}
							</pre>
						)}
					</div>
				)}
			</div>
		)
	}

	return (
		<>
			<div style={headerStyle}>
				<Compass className="w-4 shrink-0" />
				<span style={{ fontWeight: "bold" }}>{t("chat:browser.wantsTo", { action: actionLabel })}</span>
				{isAsk && (isOutsideWorkspace || tool.isOutsideWorkspace) && <OutsideWorkspaceBadge />}
			</div>
			{(detail || hasExpandableDetails) && (
				<div className="pl-6">
					<ToolUseBlock>
						<ToolUseBlockHeader
							className="group"
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								gap: "8px",
								padding: "8px 12px",
								cursor: tool.logs ? "pointer" : "default",
							}}
							onClick={tool.logs ? onToggleExpand : undefined}>
							<div className="flex items-center gap-2 min-w-0">
								<span className="text-xs font-medium shrink-0">{actionLabel}</span>
								{detail && (
									<code className="text-xs text-vscode-descriptionForeground truncate">{detail}</code>
								)}
							</div>
							{tool.logs && (
								<span
									className={`codicon codicon-chevron-${isExpanded ? "up" : "down"} shrink-0 opacity-60 group-hover:opacity-100`}
								/>
							)}
						</ToolUseBlockHeader>
						{images && images.length > 0 && (
							<div className="px-3 pb-2">
								<Thumbnails images={images} />
							</div>
						)}
						{isExpanded && tool.logs && (
							<pre className="px-3 py-2 text-xs font-mono border-t border-vscode-editorGroup-border whitespace-pre-wrap break-words max-h-48 overflow-y-auto text-vscode-descriptionForeground">
								{tool.logs}
							</pre>
						)}
					</ToolUseBlock>
				</div>
			)}
		</>
	)
}
