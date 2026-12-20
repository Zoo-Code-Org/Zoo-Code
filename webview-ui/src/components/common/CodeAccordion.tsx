import { memo, useMemo } from "react"
import { VSCodeProgressRing } from "@vscode/webview-ui-toolkit/react"
import { Check, FileText, Trash2, X } from "lucide-react"
import { getIconForFilePath, getIconUrlByName } from "vscode-material-icons"
import { type ToolProgressStatus } from "@roo-code/types"
import { getLanguageFromPath } from "@src/utils/getLanguageFromPath"
import { formatPathTooltip } from "@src/utils/formatPathTooltip"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@/lib/utils"

import { ToolUseBlock, ToolUseBlockHeader } from "./ToolUseBlock"
import CodeBlock from "./CodeBlock"
import { PathTooltip } from "../ui/PathTooltip"
import DiffView from "./DiffView"

interface CodeAccordionProps {
	path?: string
	code?: string
	language: string
	progressStatus?: ToolProgressStatus
	isLoading?: boolean
	isExpanded: boolean
	isFeedback?: boolean
	onToggleExpand: () => void
	header?: string
	onJumpToFile?: () => void
	// New props for diff stats
	diffStats?: { added: number; removed: number }
	variant?: "default" | "file-row"
	onAcceptFile?: () => void
	onRejectFile?: () => void
	onDeleteFile?: () => void
	acceptFileLabel?: string
	rejectFileLabel?: string
	deleteFileLabel?: string
}

export function getFileDisplayInfo(path?: string) {
	if (!path) {
		return { fileName: "", dirPath: "", fileIconUrl: undefined as string | undefined }
	}
	const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "")
	const lastSlash = normalized.lastIndexOf("/")
	const name = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
	const dir = lastSlash > 0 ? normalized.slice(0, lastSlash) : ""
	const baseUri =
		typeof window !== "undefined"
			? (window as Window & { MATERIAL_ICONS_BASE_URI?: string }).MATERIAL_ICONS_BASE_URI
			: undefined
	const iconUrl = baseUri && name ? getIconUrlByName(getIconForFilePath(name), baseUri) : undefined
	return { fileName: name, dirPath: dir, fileIconUrl: iconUrl }
}

const CodeAccordion = ({
	path,
	code = "",
	language,
	progressStatus,
	isLoading,
	isExpanded,
	isFeedback,
	onToggleExpand,
	header,
	onJumpToFile,
	diffStats,
	variant = "default",
	onAcceptFile,
	onRejectFile,
	onDeleteFile,
	acceptFileLabel,
	rejectFileLabel,
	deleteFileLabel,
}: CodeAccordionProps) => {
	const { t } = useAppTranslation()
	const isFileRow = variant === "file-row"
	const inferredLanguage = useMemo(() => language ?? (path ? getLanguageFromPath(path) : "txt"), [path, language])
	const source = useMemo(() => code.trim(), [code])
	const hasHeader = Boolean(path || isFeedback || header)

	const { fileName, dirPath, fileIconUrl } = useMemo(
		() => (isFileRow && path ? getFileDisplayInfo(path) : { fileName: "", dirPath: "", fileIconUrl: undefined }),
		[isFileRow, path],
	)

	// Use provided diff stats only (render-only)
	const derivedStats = useMemo(() => {
		if (diffStats && (diffStats.added > 0 || diffStats.removed > 0)) return diffStats
		return null
	}, [diffStats])

	const hasValidStats = Boolean(derivedStats && (derivedStats.added > 0 || derivedStats.removed > 0))

	return (
		<ToolUseBlock className={isFileRow ? "rounded-none bg-transparent p-0" : undefined}>
			{hasHeader && (
				<ToolUseBlockHeader
					onClick={onToggleExpand}
					className={cn(
						"group",
						isFileRow &&
							"px-3 py-1.5 font-sans text-xs gap-2 hover:bg-vscode-list-hoverBackground/60 transition-colors",
					)}>
					{isLoading && <VSCodeProgressRing className="size-3 mr-2" />}
					{isFileRow && path ? (
						<div className="flex min-w-0 flex-1 items-center gap-2">
							{fileIconUrl ? (
								<img src={fileIconUrl} alt="" className="size-3.5 shrink-0" />
							) : (
								<FileText className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden />
							)}
							<PathTooltip content={formatPathTooltip(path)}>
								<div className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
									<span className="min-w-0 truncate font-medium text-vscode-foreground">
										{fileName}
									</span>
									{dirPath && (
										<span className="min-w-0 flex-1 truncate text-[11px] text-vscode-descriptionForeground/80">
											{dirPath}
										</span>
									)}
								</div>
							</PathTooltip>
						</div>
					) : header ? (
						<div className="flex items-center">
							<span className="codicon codicon-server mr-1.5"></span>
							<PathTooltip content={header}>
								<span className="whitespace-nowrap overflow-hidden text-ellipsis mr-2">{header}</span>
							</PathTooltip>
						</div>
					) : isFeedback ? (
						<div className="flex items-center">
							<span className={`codicon codicon-${isFeedback ? "feedback" : "codicon-output"} mr-1.5`} />
							<span className="whitespace-nowrap overflow-hidden text-ellipsis mr-2 [direction:rtl]">
								<bdo dir="ltr">
									{isFeedback
										? t("chat:codeAccordion.userEdits")
										: t("chat:codeAccordion.consoleLogs")}
								</bdo>
							</span>
						</div>
					) : (
						<>
							{path?.startsWith(".") && <span>.</span>}
							<PathTooltip content={formatPathTooltip(path)}>
								<span className="whitespace-nowrap overflow-hidden text-ellipsis text-left mr-2 [direction:rtl]">
									<bdo dir="ltr">{formatPathTooltip(path)}</bdo>
								</span>
							</PathTooltip>
						</>
					)}
					{!isFileRow && <div className="flex-grow-1" />}
					{/* Prefer diff stats over generic progress indicator if available */}
					{hasValidStats ? (
						<div
							className={cn(
								"flex items-center gap-1.5 shrink-0 tabular-nums",
								!isFileRow && "gap-2 mr-1",
							)}>
							<span className="text-[11px] font-medium text-vscode-charts-green">
								+{derivedStats!.added}
							</span>
							<span className="text-[11px] font-medium text-vscode-charts-red">
								-{derivedStats!.removed}
							</span>
						</div>
					) : (
						progressStatus &&
						progressStatus.text && (
							<>
								{progressStatus.icon && (
									<span className={`codicon codicon-${progressStatus.icon} mr-1`} />
								)}
								<span className="mr-1 ml-auto text-vscode-descriptionForeground">
									{progressStatus.text}
								</span>
							</>
						)
					)}
					{isFileRow && (onAcceptFile || onRejectFile || onDeleteFile) && (
						<div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
							{onAcceptFile && (
								<button
									type="button"
									onClick={(e) => {
										e.stopPropagation()
										onAcceptFile()
									}}
									aria-label={acceptFileLabel}
									title={acceptFileLabel}
									className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent text-vscode-charts-green hover:bg-vscode-foreground/10 cursor-pointer">
									<Check className="size-3.5" aria-hidden />
								</button>
							)}
							{onRejectFile && (
								<button
									type="button"
									onClick={(e) => {
										e.stopPropagation()
										onRejectFile()
									}}
									aria-label={rejectFileLabel}
									title={rejectFileLabel}
									className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent text-vscode-charts-red hover:bg-vscode-foreground/10 cursor-pointer">
									<X className="size-3.5" aria-hidden />
								</button>
							)}
							{onDeleteFile && (
								<button
									type="button"
									onClick={(e) => {
										e.stopPropagation()
										onDeleteFile()
									}}
									aria-label={deleteFileLabel}
									title={deleteFileLabel}
									className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/10 hover:text-vscode-charts-red cursor-pointer">
									<Trash2 className="size-3.5" aria-hidden />
								</button>
							)}
						</div>
					)}
					{onJumpToFile && path && (
						<span
							className={cn(
								"codicon codicon-link-external shrink-0",
								isFileRow
									? "text-vscode-descriptionForeground opacity-0 group-hover:opacity-100 hover:text-vscode-foreground transition-opacity"
									: "mr-1",
							)}
							style={{ fontSize: isFileRow ? 12 : 13.5 }}
							onClick={(e) => {
								e.stopPropagation()
								onJumpToFile()
							}}
							aria-label={t("chat:codeAccordion.openFileAriaLabel", { path })}
						/>
					)}
					{!onJumpToFile && (
						<span
							className={`opacity-0 group-hover:opacity-100 codicon codicon-chevron-${isExpanded ? "up" : "down"}`}></span>
					)}
				</ToolUseBlockHeader>
			)}
			{(!hasHeader || isExpanded) && (
				<div
					className={cn(
						"overflow-x-auto max-w-full",
						isFileRow && "border-t border-vscode-panel-border/50 bg-vscode-editor-background",
					)}>
					{inferredLanguage === "diff" ? (
						<DiffView source={source} filePath={path} />
					) : (
						<CodeBlock source={source} language={inferredLanguage} />
					)}
				</div>
			)}
		</ToolUseBlock>
	)
}

export default memo(CodeAccordion)
