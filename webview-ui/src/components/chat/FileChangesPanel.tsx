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

// The number of edits distinguishes legacy siblings that share a timestamp.
const fileRevision = (entries: FileChangeEntry[], requestKey: string | undefined) => {
	const last = entries.at(-1)!
	return { key: entries.length + ":" + originalKey(last), diff: last.diff, requestKey }
}
type FileRevision = ReturnType<typeof fileRevision>
const isCurrentRevision = (cached: FileRevision | undefined, revision: FileRevision) =>
	cached?.key === revision.key && cached.diff === revision.diff && cached.requestKey === revision.requestKey

// Older messages can include a relative-path prefix. Use a single key for the row, cache, and reads.
const normalizeFilePath = (path: string) => path.replace(/^(?:\.\/)+/, "")

function FileChangeRow({
	path,
	entries,
	originalContent,
	finalContent,
	isExpanded,
	togglePath,
}: {
	path: string
	entries: FileChangeEntry[]
	originalContent?: string
	finalContent?: string | null
	isExpanded: boolean
	togglePath: (path: string) => void
}) {
	const mergedDiff = useMemo(() => {
		if (!isExpanded || originalContent === undefined || finalContent == null) return undefined
		return createTwoFilesPatch(path, path, originalContent, finalContent)
	}, [isExpanded, path, originalContent, finalContent])
	const displayDiff = isExpanded ? (mergedDiff ?? entries.map((entry) => entry.diff).join("\n\n")) : ""
	const combinedStats = entries.reduce(
		(acc, entry) => ({
			added: acc.added + (entry.diffStats?.added ?? 0),
			removed: acc.removed + (entry.diffStats?.removed ?? 0),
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
									text: "./" + path,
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
	const [finalContentByPath, setFinalContentByPath] = useState<
		Record<string, FileRevision & { content: string | null }>
	>({})
	const pendingPathsRef = useRef(new Map<string, FileRevision & { taskId?: string; invalidated?: boolean }>())
	// The extension omits `originalContent` from the messages it posts; it is requested when a row is expanded.
	const [originalContentByKey, setOriginalContentByKey] = useState<Record<string, string | null>>({})
	// In-flight requests, keyed by task and message. Deliberately not reset with the caches below: a request cannot
	// be cancelled, so a reset would let a task switch (A -> B -> A) send a duplicate while the first is still open.
	const pendingOriginalRequestsRef = useRef<Set<string>>(new Set())

	// Task the expanded rows belong to; the reset below only lands after the render in which `taskId` changed, so
	// the request effect must not act on rows expanded under the previous task.
	const expandedTaskIdRef = useRef(taskId)

	// Streaming replaces the messages array repeatedly. Keep the reader's expanded
	// rows and scroll position until the task itself changes.
	useEffect(() => {
		// Keep pending reads tracked until the path-only reply arrives, but never reuse
		// their contents after a task switch, even if the user returns to the original task.
		for (const request of pendingPathsRef.current.values()) request.invalidated = true
		setExpandedPaths(new Set())
		setFinalContentByPath({})
	}, [taskId])

	// Originals are keyed by message id, which is stable across message updates, so they only reset per task
	useEffect(() => {
		setOriginalContentByKey({})
	}, [taskId])

	const requestKey = useMemo(() => {
		for (let index = (clineMessages?.length ?? 0) - 1; index >= 0; index--) {
			const message = clineMessages?.[index]
			if (message?.say === "api_req_started") return originalKey(message)
		}
	}, [clineMessages])

	const fileChanges = useMemo(() => fileChangesFromMessages(clineMessages), [clineMessages])

	// Group by path so we show one row per file (multiple edits to same file combined for display)
	const byPath = useMemo(() => {
		const map = new Map<string, FileChangeEntry[]>()
		for (const entry of fileChanges) {
			const key = normalizeFilePath(entry.path)
			const list = map.get(key) ?? []
			list.push(entry)
			map.set(key, list)
		}
		return map
	}, [fileChanges])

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

	const handlePanelOpenChange = (open: boolean) => {
		if (!open) {
			for (const request of pendingPathsRef.current.values()) {
				if (request.taskId === taskId) request.invalidated = true
			}
			setFinalContentByPath({})
		}
		setPanelExpanded(open)
	}

	const togglePath = useCallback(
		(path: string) => {
			expandedTaskIdRef.current = taskId
			if (expandedPaths.has(path)) {
				const pending = pendingPathsRef.current.get(path)
				if (pending) pending.invalidated = true
				setFinalContentByPath((previous) => {
					const next = { ...previous }
					delete next[path]
					return next
				})
			}
			setExpandedPaths((prev) => {
				const next = new Set(prev)
				if (next.has(path)) next.delete(path)
				else next.add(path)
				return next
			})
		},
		[expandedPaths, taskId],
	)

	// Request the final file content (and the omitted original content) when a row is expanded and the edit has an original
	useEffect(() => {
		if (!panelExpanded || expandedTaskIdRef.current !== taskId) return
		for (const path of expandedPaths) {
			const entries = byPath.get(path)
			if (!entries?.length) continue
			const first = entries[0]
			const revision = fileRevision(entries, requestKey)
			if (
				first.hasOriginalContent &&
				!isCurrentRevision(finalContentByPath[path], revision) &&
				!pendingPathsRef.current.has(path)
			) {
				pendingPathsRef.current.set(path, { ...revision, taskId })
				vscode.postMessage({ type: "readFileContent", text: path, ...(taskId !== undefined ? { taskId } : {}) })
			}
			const originalRequestKey = `${taskId ?? ""}|${originalKey(first)}`
			if (
				first.hasOriginalContent &&
				first.originalContent === undefined &&
				!(originalKey(first) in originalContentByKey) &&
				!pendingOriginalRequestsRef.current.has(originalRequestKey)
			) {
				pendingOriginalRequestsRef.current.add(originalRequestKey)
				vscode.postMessage({
					type: "readOriginalContent",
					messageTs: first.ts,
					messageId: first.messageId,
					taskId,
				})
			}
		}
	}, [expandedPaths, byPath, finalContentByPath, originalContentByKey, panelExpanded, requestKey, taskId])

	// Listen for fileContent and originalContent responses
	useEffect(() => {
		const handler = (event: MessageEvent) => {
			const message: ExtensionMessage = event.data
			if (message.type === "fileContent" && message.fileContent?.path != null) {
				const fc = message.fileContent
				const request = pendingPathsRef.current.get(fc.path)
				if (!request) return
				pendingPathsRef.current.delete(fc.path)
				setFinalContentByPath((prev) =>
					request.taskId === taskId && !request.invalidated
						? { ...prev, [fc.path]: { ...request, content: fc.content ?? null } }
						: { ...prev },
				)
			} else if (message.type === "fileEditCommitted" && message.fileEdit && message.fileEdit.taskId === taskId) {
				const path = normalizeFilePath(message.fileEdit.path)
				const pending = pendingPathsRef.current.get(path)
				if (pending && pending.taskId === taskId) pending.invalidated = true
				setFinalContentByPath((prev) => {
					if (!Object.hasOwn(prev, path)) return prev
					const next = { ...prev }
					delete next[path]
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
		<Collapsible
			open={panelExpanded}
			onOpenChange={handlePanelOpenChange}
			className={cn("px-3 shrink-0", className)}>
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
						const cached = finalContentByPath[path]
						const finalContent = isCurrentRevision(cached, fileRevision(entries, requestKey))
							? cached?.content
							: undefined
						return (
							<FileChangeRow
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
