import { memo, useEffect, useMemo, useState, useCallback, useRef } from "react"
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

// Message snapshots rebuild the edit arrays. Keep expensive diff work keyed
// to the row's actual content so updates to other files can reuse the patch.
const FileDiffRow = memo(function FileDiffRow({
	path,
	originalContent,
	finalContent,
	fallback,
	added,
	removed,
	isExpanded,
	onToggle,
}: {
	path: string
	originalContent?: string
	finalContent?: string | null
	fallback: string
	added: number
	removed: number
	isExpanded: boolean
	onToggle: (path: string) => void
}) {
	const { t } = useAppTranslation()
	const displayDiff = useMemo(
		() =>
			originalContent !== undefined && finalContent != null
				? createTwoFilesPatch(path, path, originalContent, finalContent)
				: fallback,
		[path, originalContent, finalContent, fallback],
	)
	const combinedStats = { added, removed }
	return (
		<div className="rounded border border-vscode-panel-border overflow-hidden">
			{isExpanded && finalContent === null && (
				<div role="status" className="px-2 text-xs text-vscode-descriptionForeground">
					<bdi>{path}</bdi> {t("chat:fileChangesInConversation.recordedDiff")}
				</div>
			)}
			<CodeAccordion
				path={path}
				code={displayDiff}
				language="diff"
				isExpanded={isExpanded}
				onToggleExpand={() => onToggle(path)}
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
})

const FileChangesPanel = memo(({ clineMessages, taskId, className }: FileChangesPanelProps) => {
	const { t } = useAppTranslation()
	const [panelExpanded, setPanelExpanded] = useState(false)
	const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set())
	const [finalContentByPath, setFinalContentByPath] = useState<Record<string, string | null>>({})
	// Match each disk response to the exact expansion that requested it.
	const pendingPathsRef = useRef(new Map<string, string>())
	const refreshAfterRead = useRef(new Map<string, ReturnType<typeof setTimeout>>())
	const cancelRefresh = useCallback((key: string) => {
		clearTimeout(refreshAfterRead.current.get(key))
		return refreshAfterRead.current.delete(key)
	}, [])
	// Keep outstanding reads across task changes. A reply from the old expansion
	// can trigger a fresh read, but must never populate the new expansion.
	const inFlight = useRef(new Map<string, { id: string; expires: number }>())
	const requestPreview = useCallback(
		(key: string) => {
			const identity = JSON.stringify([taskId, key])
			const now = Date.now()
			for (const [id, read] of inFlight.current) if (read.expires <= now) inFlight.current.delete(id)
			const prior = inFlight.current.get(identity)
			if (prior && !pendingPathsRef.current.has(key)) {
				pendingPathsRef.current.set(key, prior.id)
				refreshAfterRead.current.set(
					key,
					setTimeout(() => {
						refreshAfterRead.current.delete(key)
						if (pendingPathsRef.current.get(key) === prior.id) requestPreview(key)
					}, prior.expires - now),
				)
				return
			}

			const requestId = crypto.randomUUID()
			inFlight.current.set(identity, { id: requestId, expires: now + 5000 })
			pendingPathsRef.current.set(key, requestId)
			vscode.postMessage({ type: "readFileContent", text: key, requestId })
		},
		[taskId],
	)
	// The extension omits `originalContent` from the messages it posts; it is requested when a row is expanded.
	const [originalContentByKey, setOriginalContentByKey] = useState<Record<string, string | null>>({})
	// In-flight requests, keyed by task and message. Deliberately not reset with the caches below: a request cannot
	// be cancelled, so a reset would let a task switch (A -> B -> A) send a duplicate while the first is still open.
	const pendingOriginalRequestsRef = useRef<Set<string>>(new Set())

	// Task the expanded rows belong to; the reset below only lands after the render in which `taskId` changed, so
	// the request effect must not act on rows expanded under the previous task.
	const expandedTaskIdRef = useRef(taskId)

	useEffect(() => {
		pendingPathsRef.current.clear()
		setExpandedPaths(new Set())
		setFinalContentByPath({})
		const timers = refreshAfterRead.current
		return () => {
			for (const timer of timers.values()) clearTimeout(timer)
			timers.clear()
		}
	}, [taskId])

	// Originals are keyed by message id, which is stable across message updates, so they only reset per task
	useEffect(() => {
		setOriginalContentByKey({})
	}, [taskId])

	const fileChanges = useMemo(() => fileChangesFromMessages(clineMessages), [clineMessages])

	// Group by path so we show one row per file (multiple edits to same file combined for display)
	const byPath = useMemo(() => {
		const map = new Map<string, FileChangeEntry[]>()
		for (const entry of fileChanges) {
			const key = entry.path.replace(/^(?:\.\/)+/, "")
			const list = map.get(key) ?? []
			list.push(entry)
			map.set(key, list)
		}
		return map
	}, [fileChanges])

	// Keep a loaded preview across unrelated chat messages. Read again when the
	// file changes, the task changes, or the user opens the row again.
	// An editor save or command can change the disk diff without adding a chat edit.
	const request =
		panelExpanded && expandedPaths.size
			? clineMessages?.findLast((message) => message.say === "api_req_started")
			: undefined
	const revision = request && originalKey(request)
	const previousRevision = useRef(revision)
	const previousFiles = useRef(new Map<string, FileChangeEntry[]>())
	useEffect(() => {
		const refresh = previousRevision.current !== revision
		previousRevision.current = revision
		const previous = previousFiles.current
		const active = new Map<string, FileChangeEntry[]>()
		const unchanged = new Set<string>()
		if (panelExpanded && expandedTaskIdRef.current === taskId) {
			for (const path of expandedPaths) {
				const entries = byPath.get(path)
				if (!entries?.[0]?.hasOriginalContent) continue
				active.set(path, entries)
			}
		}
		previousFiles.current = active
		const discarded: string[] = []
		for (const [key, old] of previous) {
			const entries = active.get(key)
			const sameRow =
				entries &&
				old.length === entries.length &&
				entries.every(
					(entry, i) =>
						originalKey(entry) === originalKey(old[i]) &&
						entry.diff === old[i].diff &&
						entry.originalContent === old[i].originalContent,
				)
			if (!refresh && sameRow) {
				unchanged.add(key)
				continue
			}
			// Coalesce request revisions while the host is reading the same open row.
			if (sameRow && pendingPathsRef.current.has(key)) {
				// A lost reply must not block every later revision of this open row.
				if (!refreshAfterRead.current.has(key)) {
					const timer = setTimeout(() => {
						refreshAfterRead.current.delete(key)
						requestPreview(key)
					}, 5000)
					refreshAfterRead.current.set(key, timer)
				}
				unchanged.add(key)
			} else {
				cancelRefresh(key)
				if (pendingPathsRef.current.has(key)) inFlight.current.delete(JSON.stringify([taskId, key]))
				pendingPathsRef.current.delete(key)
			}
			discarded.push(key)
		}
		if (discarded.length)
			setFinalContentByPath((cached) => {
				const next = { ...cached }
				for (const key of discarded) delete next[key]
				return next
			})
		for (const key of active.keys()) {
			if (unchanged.has(key)) continue
			requestPreview(key)
		}
	}, [byPath, expandedPaths, taskId, revision, panelExpanded, requestPreview, cancelRefresh])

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

	// Request an omitted original for an expanded row.
	useEffect(() => {
		if (expandedTaskIdRef.current !== taskId) return
		for (const path of expandedPaths) {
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
	}, [expandedPaths, byPath, originalContentByKey, taskId])

	// Listen for fileContent and originalContent responses
	useEffect(() => {
		const handler = (event: MessageEvent) => {
			const message: ExtensionMessage = event.data
			if (message.type === "fileContent" && message.fileContent?.path != null) {
				const fc = message.fileContent
				if (!message.requestId) return
				for (const [identity, read] of inFlight.current)
					if (read.id === message.requestId) inFlight.current.delete(identity)
				if (pendingPathsRef.current.get(fc.path) !== message.requestId) return
				if (cancelRefresh(fc.path)) {
					requestPreview(fc.path)
					return
				}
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
	}, [taskId, requestPreview, cancelRefresh])

	if (fileChanges.length === 0) return null

	const fileCount = byPath.size

	return (
		<Collapsible open={panelExpanded} onOpenChange={setPanelExpanded} className={cn("px-3 shrink-0", className)}>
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
				role="region"
				className="max-h-[40vh] overflow-y-auto overscroll-contain"
				tabIndex={0}
				aria-label={t("chat:fileChangesInConversation.header", { count: fileCount })}>
				<div className="flex flex-col gap-1 pb-2 pl-6">
					{Array.from(byPath.entries()).map(([path, entries]) => {
						const originalContent =
							entries[0].originalContent ?? originalContentByKey[originalKey(entries[0])] ?? undefined
						const finalContent = finalContentByPath[path]
						const combinedStats = entries.reduce(
							(acc, e) => ({
								added: acc.added + (e.diffStats?.added ?? 0),
								removed: acc.removed + (e.diffStats?.removed ?? 0),
							}),
							{ added: 0, removed: 0 },
						)
						const isExpanded = expandedPaths.has(path)
						return (
							<FileDiffRow
								key={path}
								path={path}
								originalContent={originalContent}
								finalContent={finalContent}
								fallback={
									originalContent === undefined || finalContent == null
										? entries.map((entry) => entry.diff).join("\n\n")
										: ""
								}
								added={combinedStats.added}
								removed={combinedStats.removed}
								isExpanded={isExpanded}
								onToggle={togglePath}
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
