import { memo } from "react"
import { FileCode2 } from "lucide-react"

import { vscode } from "@src/utils/vscode"
import { formatPathTooltip } from "@src/utils/formatPathTooltip"
import { cn } from "@/lib/utils"

import { getFileDisplayInfo } from "../common/CodeAccordion"
import { PathTooltip } from "../ui/PathTooltip"
import { OutsideWorkspaceBadge } from "./OutsideWorkspaceBadge"

interface FilePermissionItem {
	path: string
	lineSnippet?: string
	isOutsideWorkspace?: boolean
	key: string
	content?: string // full path
}

interface BatchFilePermissionProps {
	files: FilePermissionItem[]
	onPermissionResponse?: (response: { [key: string]: boolean }) => void
	ts: number
}

export const BatchFilePermission = memo(({ files = [], onPermissionResponse, ts }: BatchFilePermissionProps) => {
	// Don't render if there are no files or no response handler
	if (!files?.length || !onPermissionResponse) {
		return null
	}

	return (
		<div className="pt-1">
			<div className="flex flex-col divide-y divide-vscode-panel-border/40 rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden">
				{files.map((file, index) => {
					const { fileName, dirPath, fileIconUrl } = getFileDisplayInfo(file.path)
					const tooltipText = formatPathTooltip(
						file.path,
						file.lineSnippet ? ` ${file.lineSnippet}` : undefined,
					)

					return (
						<div
							key={`${file.path}-${index}-${ts}`}
							onClick={() => vscode.postMessage({ type: "openFile", text: file.content })}
							className={cn(
								"group flex items-center gap-2 px-3 py-1.5 cursor-pointer select-none transition-colors",
								"hover:bg-vscode-foreground/[0.04]",
							)}>
							{fileIconUrl ? (
								<img src={fileIconUrl} alt="" className="size-3.5 shrink-0" />
							) : (
								<FileCode2 className="size-3.5 shrink-0 text-vscode-descriptionForeground opacity-80" />
							)}
							<PathTooltip content={tooltipText}>
								<div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden text-xs">
									<span className="shrink-0 font-medium text-vscode-foreground">
										{fileName || file.path}
									</span>
									{(dirPath || file.lineSnippet) && (
										<span className="min-w-0 flex-1 truncate text-[11px] text-vscode-descriptionForeground">
											{[dirPath, file.lineSnippet].filter(Boolean).join(" · ")}
										</span>
									)}
								</div>
							</PathTooltip>
							{file.isOutsideWorkspace && <OutsideWorkspaceBadge compact />}
							<span className="codicon codicon-link-external shrink-0 text-[13px] text-vscode-descriptionForeground opacity-50 transition-opacity group-hover:opacity-100" />
						</div>
					)
				})}
			</div>
		</div>
	)
})

BatchFilePermission.displayName = "BatchFilePermission"
