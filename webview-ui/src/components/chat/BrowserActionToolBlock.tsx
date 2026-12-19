import React from "react"
import { Compass } from "lucide-react"

import type { ClineSayTool } from "@roo-code/types"

import { ToolUseBlock, ToolUseBlockHeader } from "../common/ToolUseBlock"
import Thumbnails from "../common/Thumbnails"
import { OutsideWorkspaceBadge } from "./OutsideWorkspaceBadge"

export interface BrowserActionToolBlockProps {
	tool: ClineSayTool
	isAsk: boolean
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

	return (
		<>
			<div style={headerStyle}>
				<Compass className="w-4 shrink-0" />
				<span style={{ fontWeight: "bold" }}>
					{isAsk
						? t("chat:browser.wantsTo", { action: actionLabel })
						: t("chat:browser.did", { action: actionLabel })}
				</span>
				{isAsk && (isOutsideWorkspace || tool.isOutsideWorkspace) && <OutsideWorkspaceBadge />}
			</div>
			{(detail || tool.logs || (images && images.length > 0)) && (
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
