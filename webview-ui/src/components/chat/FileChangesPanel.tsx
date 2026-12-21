import { memo, useEffect, useLayoutEffect, useMemo, useState, useCallback, useRef } from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { ChevronDown, ChevronRight, FileDiff } from "lucide-react"
import { createTwoFilesPatch } from "diff"

import type { ClineMessage, ExtensionMessage } from "@roo-code/types"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui"
import { cn } from "@/lib/utils"
import { vscode } from "@src/utils/vscode"

import { fileChangesFromMessages, type FileChangeEntry } from "./utils/fileChangesFromMessages"
import CodeAccordion from "../common/CodeAccordion"

interface FileChangesPanelProps {
	clineMessages: ClineMessage[] | undefined
	taskId?: string
	className?: string
}

// `ts` is not unique, so the message's own id identifies it; `ts` only covers messages persisted without one.
const originalKey = (entry: { messageId?: string; ts: number }) => entry.messageId ?? `ts:${entry.ts}`

// Keep the optional disk snapshots small even when many rows remain open.
const MAX_DISK_SNAPSHOTS = 8
const MAX_SNAPSHOT_LENGTH = 256 * 1024 // UTF-16 code units per file.

type FileSnapshot = {
	requestId: string
	taskId?: string
	requestTurn?: string | number
	entries: FileChangeEntry[]
	content?: string | null
}

function isSameRevision(previous: FileChangeEntry[], current: FileChangeEntry[]): boolean {
	return (
		previous.length === current.length &&
		previous.every((entry, index) => {
			const next = current[index]
			return entry.ts === next.ts && entry.messageId === next.messageId && entry.diff === next.diff
		})
	)
}

function canReadDiskSnapshot(
	entries: FileChangeEntry[] | undefined,
	latestRequestIndex: number,
	hasCurrentMove: boolean,
): entries is FileChangeEntry[] {
	// Approval can appear in the transcript before the current tool writes
	// the file. Use recorded diffs for that request's edits. A move can also
	// change another open row through a different spelling of its path.
	return (
		!hasCurrentMove &&
		entries?.[0]?.hasOriginalContent === true &&
		(latestRequestIndex < 0 || entries[entries.length - 1].messageIndex < latestRequestIndex)
	)
}

const ChangedFileRow = ({
	path,
	entries,
	originalContent,
	finalContent,
	isExpanded,
	togglePath,
}: {
	path: string
	entries: FileChangeEntry[]
	originalContent: string | undefined
	finalContent: string | null | undefined
	isExpanded: boolean
	togglePath: (path: string) => void
}) => {
	const mergedDiff = useMemo(
		() =>
			isExpanded && originalContent !== undefined && finalContent != null
				? createTwoFilesPatch(path, path, originalContent, finalContent)
				: undefined,
		[isExpanded, path, originalContent, finalContent],
	)
	const displayDiff = isExpanded ? (mergedDiff ?? entries.map((entry) => entry.diff).join("\n\n")) : ""
	const combinedStats = entries.reduce(
		(acc, e) => ({
			added: acc.added + (e.diffStats?.added ?? 0),
			removed: acc.removed + (e.diffStats?.removed ?? 0),
		}),
		{ added: 0, removed: 0 },
	)
	return (
		<div className="rounded border border-vscode-panel-border overflow-hidden">
			<CodeAccordion
				path={path}
				code={displayDiff}
				language="diff"
				isExpanded={isExpanded}
				onToggleExpand={() => togglePath(path)}
				diffStats={combinedStats.added > 0 || combinedStats.removed > 0 ? combinedStats : undefined}
				onJumpToFile={
					path
						? () =>
								vscode.postMessage({
									type: "openFile",
									text: path.startsWith("./") ? path : "./" + path,
								})
						: undefined
				}
			/>
		</div>
	)
}

const FileChangesPanel = memo(({ clineMessages, taskId, className }: FileChangesPanelProps) => {
	const { t } = useAppTranslation()
	const [panelExpanded, setPanelExpanded] = useState(false)
	const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
	const [snapshots, setSnapshots] = useState<Map<string, FileSnapshot>>(() => new Map())
	// The extension omits `originalContent` from the messages it posts; it is requested when a row is expanded.
	const [originalContentByKey, setOriginalContentByKey] = useState<Record<string, string | null>>({})
	// In-flight requests, keyed by task and message. Deliberately not reset with the caches below: a request cannot
	// be cancelled, so a reset would let a task switch (A -> B -> A) send a duplicate while the first is still open.
	const pendingOriginalRequestsRef = useRef<Set<string>>(new Set())

	// Task the expanded rows belong to; the reset below only lands after the render in which `taskId` changed, so
	// the request effect must not act on rows expanded under the previous task.
	const expandedTaskIdRef = useRef(taskId)

	// Keep row expansion through streaming updates and reset it when switching tasks.
	useEffect(() => {
		setExpandedPaths(new Set())
		setSnapshots(new Map())
	}, [taskId])

	// Originals are keyed by message id, which is stable across message updates, so they only reset per task
	useEffect(() => {
		setOriginalContentByKey({})
	}, [taskId])

	const latestRequestIndex = clineMessages?.findLastIndex((message) => message.say === "api_req_started") ?? -1
	const latestRequest = clineMessages?.[latestRequestIndex]
	const requestTurn = latestRequest?.messageId ?? latestRequest?.ts
	const fileChanges = useMemo(() => fileChangesFromMessages(clineMessages), [clineMessages])
	const hasCurrentMove =
		latestRequestIndex >= 0 &&
		fileChanges.some((entry) => entry.messageIndex > latestRequestIndex && entry.movePath)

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

	// Once history or visibility invalidates a snapshot, discard it. A chat-only rewind can
	// restore an older turn and revision without restoring that version of the file on disk.
	useLayoutEffect(() => {
		setSnapshots((previous) => {
			const current = new Map(previous)
			for (const [path, snapshot] of previous) {
				const entries = byPath.get(path)
				if (
					!panelExpanded ||
					!expandedPaths.has(path) ||
					snapshot.taskId !== taskId ||
					snapshot.requestTurn !== requestTurn ||
					!canReadDiskSnapshot(entries, latestRequestIndex, hasCurrentMove) ||
					!isSameRevision(snapshot.entries, entries)
				) {
					current.delete(path)
				}
			}
			return current.size === previous.size ? previous : current
		})
	}, [byPath, expandedPaths, hasCurrentMove, latestRequestIndex, panelExpanded, requestTurn, taskId])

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

	const requestSnapshots = useCallback(
		(paths: Iterable<string>) => {
			const next = new Map(snapshots)
			for (const path of paths) {
				if (next.size >= MAX_DISK_SNAPSHOTS) break
				const entries = byPath.get(path)
				if (!canReadDiskSnapshot(entries, latestRequestIndex, hasCurrentMove) || next.has(path)) continue
				const requestId = crypto.randomUUID()
				next.set(path, { requestId, taskId, requestTurn, entries })
				vscode.postMessage({ type: "readFileContent", text: path, requestId, taskId })
			}
			if (next.size !== snapshots.size) setSnapshots(next)
		},
		[byPath, hasCurrentMove, latestRequestIndex, requestTurn, snapshots, taskId],
	)

	const togglePath = (path: string) => {
		expandedTaskIdRef.current = taskId
		const next = new Set(expandedPaths)
		if (next.delete(path)) {
			setExpandedPaths(next)
			return
		}
		next.add(path)
		setExpandedPaths(next)
		requestSnapshots([path])
	}

	const togglePanel = (open: boolean) => {
		setPanelExpanded(open)
		if (open && expandedTaskIdRef.current === taskId) requestSnapshots(expandedPaths)
	}

	// Load the historical original if the host omitted it from the message.
	useEffect(() => {
		if (!panelExpanded || expandedTaskIdRef.current !== taskId) return
		for (const path of expandedPaths) {
			if (!snapshots.has(path)) continue
			const entries = byPath.get(path)
			if (!entries?.length) continue
			const first = entries[0]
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
	}, [expandedPaths, byPath, originalContentByKey, panelExpanded, snapshots, taskId])

	// Listen for fileContent and originalContent responses
	useEffect(() => {
		const handler = (event: MessageEvent) => {
			const message: ExtensionMessage = event.data
			if (message.type === "fileContent" && message.fileContent?.path != null) {
				const { path, content } = message.fileContent
				setSnapshots((prev) => {
					const request = prev.get(path)
					if (!request || request.requestId !== message.requestId || request.taskId !== taskId) return prev
					if (content != null && content.length <= MAX_SNAPSHOT_LENGTH) {
						return new Map(prev).set(path, { ...request, content })
					}
					const next = new Map(prev)
					next.delete(path)
					return next
				})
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

	if (fileChanges.length === 0) return null

	const fileCount = byPath.size

	return (
		<Collapsible open={panelExpanded} onOpenChange={togglePanel} className={cn("px-3 shrink-0", className)}>
			<CollapsibleTrigger
				className={cn(
					"flex items-center gap-2 w-full py-2 rounded-md text-left text-vscode-foreground",
					"hover:bg-vscode-list-hoverBackground",
				)}>
				{panelExpanded ? (
					<ChevronDown className="size-4 shrink-0" aria-hidden />
				) : (
					<ChevronRight className="size-4 shrink-0" aria-hidden />
				)}
				<FileDiff className="size-4 shrink-0" aria-hidden />
				<span className="text-sm font-medium">
					{t("chat:fileChangesInConversation.header", { count: fileCount })}
				</span>
				{totalStats.added > 0 || totalStats.removed > 0 ? (
					<div
						className="flex items-center gap-2 ml-auto shrink-0"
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
			</CollapsibleTrigger>
			<CollapsibleContent
				data-testid="file-changes-list"
				className="max-h-[40vh] overflow-y-auto overscroll-contain"
				tabIndex={0}
				aria-label={t("chat:fileChangesInConversation.header", { count: fileCount })}>
				<div className="flex flex-col gap-1 pb-2 pl-6">
					{Array.from(byPath.entries()).map(([path, entries]) => {
						const originalContent =
							entries[0].originalContent ?? originalContentByKey[originalKey(entries[0])] ?? undefined
						const snapshot = snapshots.get(path)
						const finalContent =
							snapshot &&
							snapshot.taskId === taskId &&
							snapshot.requestTurn === requestTurn &&
							canReadDiskSnapshot(entries, latestRequestIndex, hasCurrentMove) &&
							isSameRevision(snapshot.entries, entries)
								? snapshot.content
								: undefined
						return (
							<ChangedFileRow
								key={path}
								path={path}
								entries={entries}
								originalContent={originalContent}
								finalContent={finalContent}
								isExpanded={panelExpanded && expandedPaths.has(path)}
								togglePath={togglePath}
							/>
						)
					})}
				</div>
			</CollapsibleContent>
		</Collapsible>
	)
})

FileChangesPanel.displayName = "FileChangesPanel"

export default FileChangesPanel
