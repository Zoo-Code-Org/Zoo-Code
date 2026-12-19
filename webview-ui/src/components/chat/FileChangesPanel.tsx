import { memo, useEffect, useMemo, useState, useCallback, useRef } from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { ChevronDown, ChevronUp, FileDiff } from "lucide-react"
import { createTwoFilesPatch } from "diff"

import type { ClineMessage, ExtensionMessage, PendingFileChangeSummary } from "@roo-code/types"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui"
import { cn } from "@/lib/utils"
import { vscode } from "@src/utils/vscode"

import { fileChangesFromMessages, type FileChangeEntry } from "./utils/fileChangesFromMessages"
import CodeAccordion from "../common/CodeAccordion"

interface FileChangesPanelProps {
	clineMessages: ClineMessage[] | undefined
	taskId?: string
	pendingChanges?: PendingFileChangeSummary[]
	className?: string
}

// `ts` is not unique, so the message's own id identifies it; `ts` only covers messages persisted without one.
const originalKey = (entry: { messageId?: string; ts: number }) => entry.messageId ?? `ts:${entry.ts}`
const normalizePathKey = (filePath: string) => filePath.replace(/\\/g, "/").replace(/^\.\//, "")

const FileChangesPanel = memo(({ clineMessages, taskId, pendingChanges, className }: FileChangesPanelProps) => {
	const { t } = useAppTranslation()
	const [panelExpanded, setPanelExpanded] = useState(false)
	const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
	const [finalContentByPath, setFinalContentByPath] = useState<Record<string, string | null>>({})
	const pendingPathsRef = useRef<Set<string>>(new Set())
	// The extension omits `originalContent` from the messages it posts; it is requested when a row is expanded.
	const [originalContentByKey, setOriginalContentByKey] = useState<Record<string, string | null>>({})
	// In-flight requests, keyed by task and message. Deliberately not reset with the caches below: a request cannot
	// be cancelled, so a reset would let a task switch (A -> B -> A) send a duplicate while the first is still open.
	const pendingOriginalRequestsRef = useRef<Set<string>>(new Set())

	// Task the expanded rows belong to; the reset below only lands after the render in which `taskId` changed, so
	// the request effect must not act on rows expanded under the previous task.
	const expandedTaskIdRef = useRef(taskId)

	// Reset expanded file rows and final content cache when the messages change
	useEffect(() => {
		setExpandedPaths(new Set())
		setFinalContentByPath({})
		pendingPathsRef.current = new Set()
	}, [clineMessages, taskId])

	// Originals are keyed by message id, which is stable across message updates, so they only reset per task
	useEffect(() => {
		setOriginalContentByKey({})
	}, [taskId])

	const fileChanges = useMemo(() => fileChangesFromMessages(clineMessages), [clineMessages])

	// Group by path so we show one row per file (multiple edits to same file combined for display)
	const byPath = useMemo(() => {
		const map = new Map<string, FileChangeEntry[]>()
		for (const entry of fileChanges) {
			const key = entry.path
			const list = map.get(key) ?? []
			list.push(entry)
			map.set(key, list)
		}
		return map
	}, [fileChanges])

	// A file can be pending without a card in the transcript (an edit recorded before the
	// message list was replayed, or a batch approval). Those rows still need a diff and the
	// per-file actions, so they get a placeholder entry instead of being dropped.
	const rows = useMemo(() => {
		const merged = new Map(byPath)
		for (const item of pendingChanges ?? []) {
			// Same task scoping as `pendingByPath`; without it a placeholder row would leak
			// another task's file into this task's panel.
			if (item.taskId && taskId && item.taskId !== taskId) continue
			if (merged.has(item.path)) continue
			merged.set(item.path, [
				{
					path: item.path,
					diff: item.isNewFile ? `New file: ${item.path}` : `Pending changes: ${item.path}`,
					diffStats: { added: item.added, removed: item.removed },
					hasOriginalContent: false,
				} as FileChangeEntry,
			])
		}
		return merged
	}, [byPath, pendingChanges, taskId])

	// Aggregate total lines added/removed across all files for the panel header
	const totalStats = useMemo(() => {
		return fileChanges.reduce(
			(acc, e) => ({
				added: acc.added + (e.diffStats?.added ?? 0),
				removed: acc.removed + (e.diffStats?.removed ?? 0),
			}),
			{ added: 0, removed: 0 },
		)
	}, [fileChanges])

	const togglePath = useCallback(
		(path: string) => {
			expandedTaskIdRef.current = taskId
			setExpandedPaths((prev) => {
				const next = new Set(prev)
				if (next.has(path)) next.delete(path)
				else next.add(path)
				return next
			})
		},
		[taskId],
	)

	// Request the final file content (and the omitted original content) when a row is expanded and the edit has an original
	useEffect(() => {
		if (expandedTaskIdRef.current !== taskId) return
		for (const path of expandedPaths) {
			const entries = byPath.get(path)
			if (!entries?.length) continue
			const first = entries[0]
			const lookupPath = path.startsWith("./") ? path.slice(2) : path
			if (
				first.hasOriginalContent &&
				!(lookupPath in finalContentByPath) &&
				!pendingPathsRef.current.has(lookupPath)
			) {
				pendingPathsRef.current.add(lookupPath)
				vscode.postMessage({ type: "readFileContent", text: lookupPath })
			}
			const requestKey = `${taskId ?? ""}|${originalKey(first)}`
			if (
				first.hasOriginalContent &&
				first.originalContent === undefined &&
				!(originalKey(first) in originalContentByKey) &&
				!pendingOriginalRequestsRef.current.has(requestKey)
			) {
				pendingOriginalRequestsRef.current.add(requestKey)
				vscode.postMessage({
					type: "readOriginalContent",
					messageTs: first.ts,
					messageId: first.messageId,
					taskId,
				})
			}
		}
	}, [expandedPaths, byPath, finalContentByPath, originalContentByKey, taskId])

	// Listen for fileContent and originalContent responses
	useEffect(() => {
		const handler = (event: MessageEvent) => {
			const message: ExtensionMessage = event.data
			if (message.type === "fileContent" && message.fileContent?.path != null) {
				const fc = message.fileContent
				pendingPathsRef.current.delete(fc.path)
				setFinalContentByPath((prev) => ({ ...prev, [fc.path]: fc.content ?? null }))
			} else if (message.type === "originalContent" && message.originalContentInfo) {
				const { taskId: responseTaskId, content, ...id } = message.originalContentInfo
				const key = originalKey(id)
				pendingOriginalRequestsRef.current.delete(`${responseTaskId ?? ""}|${key}`)
				// A late response for another task must not populate this task's cache.
				if (responseTaskId !== taskId) return
				setOriginalContentByKey((prev) => ({ ...prev, [key]: content }))
			}
		}
		window.addEventListener("message", handler)
		return () => window.removeEventListener("message", handler)
	}, [taskId])

	const handleReviewClick = useCallback(() => {
		setPanelExpanded(true)
		const firstPath = byPath.keys().next().value as string | undefined
		if (firstPath && expandedPaths.size === 0) {
			togglePath(firstPath)
		}
	}, [byPath, expandedPaths.size, togglePath])

	const pendingByPath = useMemo(() => {
		const map = new Map<string, PendingFileChangeSummary>()
		for (const item of pendingChanges ?? []) {
			// Entries written before task ids existed carry none; they stay visible so an
			// in-flight edit is never hidden. Once an entry has a task, only its own task shows it.
			if (item.taskId && taskId && item.taskId !== taskId) {
				continue
			}
			map.set(normalizePathKey(item.path), item)
		}
		return map
	}, [pendingChanges, taskId])

	const hasPendingChanges = (pendingChanges?.length ?? 0) > 0

	if (fileChanges.length === 0 && !hasPendingChanges) return null

	const fileCount = rows.size

	return (
		<Collapsible
			open={panelExpanded}
			onOpenChange={setPanelExpanded}
			className={cn(
				"shrink-0 mx-[15px] mb-1.5 rounded-[10px] border border-vscode-panel-border bg-vscode-foreground/[0.03] overflow-hidden",
				className,
			)}>
			<div className="flex items-center justify-between gap-2 px-3 py-1.5">
				<CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-left text-vscode-foreground hover:opacity-90 cursor-pointer border-0 bg-transparent">
					<span className="text-xs font-medium truncate">
						{t("chat:fileChangesInConversation.header", { count: fileCount })}
					</span>
					{totalStats.added > 0 || totalStats.removed > 0 ? (
						<div
							className="flex items-center gap-1.5 shrink-0 tabular-nums"
							aria-label={t("chat:fileChangesInConversation.lineStatsAriaLabel", {
								added: totalStats.added,
								removed: totalStats.removed,
							})}>
							<span className="text-xs font-medium text-vscode-charts-green" data-testid="total-added">
								+{totalStats.added}
							</span>
							<span className="text-xs font-medium text-vscode-charts-red" data-testid="total-removed">
								-{totalStats.removed}
							</span>
						</div>
					) : null}
					{panelExpanded ? (
						<ChevronUp className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden />
					) : (
						<ChevronDown className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden />
					)}
				</CollapsibleTrigger>
				{hasPendingChanges ? (
					<div className="flex items-center gap-1.5 shrink-0">
						<button
							type="button"
							onClick={() => vscode.postMessage({ type: "rejectAllPendingChanges", taskId })}
							className="inline-flex h-6 shrink-0 items-center rounded-md border-0 bg-transparent px-2 text-xs font-medium text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.08] hover:text-vscode-foreground cursor-pointer transition-colors">
							{t("chat:fileChangesInConversation.rejectAll")}
						</button>
						<button
							type="button"
							onClick={() => vscode.postMessage({ type: "acceptAllPendingChanges", taskId })}
							className="inline-flex h-6 shrink-0 items-center rounded-md border-0 bg-vscode-button-background px-2.5 text-xs font-medium text-vscode-button-foreground hover:bg-vscode-button-hoverBackground cursor-pointer transition-colors">
							{t("chat:fileChangesInConversation.acceptAll")}
						</button>
					</div>
				) : (
					<button
						type="button"
						onClick={handleReviewClick}
						className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-vscode-panel-border bg-vscode-foreground/[0.05] px-2 text-xs font-medium text-vscode-foreground hover:bg-vscode-foreground/[0.1] cursor-pointer transition-colors">
						<FileDiff className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden />
						<span>{t("chat:fileChangesInConversation.review")}</span>
					</button>
				)}
			</div>
			<CollapsibleContent className="max-h-[40vh] overflow-y-auto">
				<div className="flex flex-col border-t border-vscode-panel-border/60 divide-y divide-vscode-panel-border/40">
					{Array.from(rows.entries()).map(([path, entries]) => {
						const originalContent =
							entries[0].originalContent ?? originalContentByKey[originalKey(entries[0])] ?? undefined
						const lookupPath = path.startsWith("./") ? path.slice(2) : path
						const finalContent = finalContentByPath[lookupPath]
						const hasMergedDiff =
							originalContent !== undefined && finalContent != null && finalContent !== ""
						const displayDiff = hasMergedDiff
							? createTwoFilesPatch(path, path, originalContent, finalContent)
							: entries.map((e) => e.diff).join("\n\n")
						const combinedStats = entries.reduce(
							(acc, e) => ({
								added: acc.added + (e.diffStats?.added ?? 0),
								removed: acc.removed + (e.diffStats?.removed ?? 0),
							}),
							{ added: 0, removed: 0 },
						)
						const pendingItem = pendingByPath.get(normalizePathKey(path))
						const isExpanded = expandedPaths.has(path)
						return (
							<div key={path} className="overflow-hidden">
								<CodeAccordion
									path={path}
									code={displayDiff}
									language="diff"
									variant="file-row"
									isExpanded={isExpanded}
									onToggleExpand={() => togglePath(path)}
									diffStats={
										combinedStats.added > 0 || combinedStats.removed > 0 ? combinedStats : undefined
									}
									onAcceptFile={
										pendingItem
											? () =>
													vscode.postMessage({
														type: "acceptPendingChange",
														text: pendingItem.absolutePath,
														taskId,
													})
											: undefined
									}
									onRejectFile={
										pendingItem
											? () =>
													vscode.postMessage({
														type: "rejectPendingChange",
														text: pendingItem.absolutePath,
														taskId,
													})
											: undefined
									}
									onDeleteFile={
										pendingItem
											? () =>
													vscode.postMessage({
														type: "deletePendingChange",
														text: pendingItem.absolutePath,
														taskId,
													})
											: undefined
									}
									acceptFileLabel={t("chat:fileChangesInConversation.acceptFile")}
									rejectFileLabel={t("chat:fileChangesInConversation.rejectFile")}
									deleteFileLabel={t("chat:fileChangesInConversation.deleteFile")}
									onJumpToFile={
										path
											? () =>
													vscode.postMessage({
														type: "openFile",
														text:
															path.startsWith("/") ||
															/^[a-zA-Z]:[\\/]/.test(path) ||
															path.startsWith("./")
																? path
																: "./" + path,
													})
											: undefined
									}
								/>
							</div>
						)
					})}
				</div>
			</CollapsibleContent>
		</Collapsible>
	)
})

FileChangesPanel.displayName = "FileChangesPanel"

export default FileChangesPanel
