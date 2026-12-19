import React, { memo, useMemo, useState } from "react"
import CodeAccordion from "../common/CodeAccordion"

interface FileDiff {
	path: string
	changeCount: number
	key: string
	content: string
	diffStats?: { added: number; removed: number }
	diffs?: Array<{
		content: string
		startLine?: number
	}>
}

interface BatchDiffApprovalProps {
	files: FileDiff[]
	ts: number
}

export const BatchDiffApproval = memo(({ files = [], ts }: BatchDiffApprovalProps) => {
	const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({})

	// Several consecutive edits to the same file are batched as separate entries; show
	// one row per file with the combined diff and stats instead of duplicate cards.
	const rows = useMemo(() => {
		const byPath = new Map<string, FileDiff>()
		for (const file of files ?? []) {
			const existing = byPath.get(file.path)
			if (!existing) {
				byPath.set(file.path, {
					...file,
					diffStats: file.diffStats ? { ...file.diffStats } : undefined,
					diffs: file.diffs ? [...file.diffs] : undefined,
				})
				continue
			}
			existing.changeCount += file.changeCount
			existing.content =
				existing.content && file.content
					? `${existing.content}\n\n${file.content}`
					: existing.content || file.content
			if (file.diffStats) {
				existing.diffStats = {
					added: (existing.diffStats?.added ?? 0) + file.diffStats.added,
					removed: (existing.diffStats?.removed ?? 0) + file.diffStats.removed,
				}
			}
			if (file.diffs) {
				existing.diffs = [...(existing.diffs ?? []), ...file.diffs]
			}
		}
		return Array.from(byPath.values())
	}, [files])

	if (rows.length === 0) {
		return null
	}

	const handleToggleExpand = (filePath: string) => {
		setExpandedFiles((prev) => ({
			...prev,
			[filePath]: !prev[filePath],
		}))
	}

	return (
		<div className="pt-1">
			<div className="flex flex-col divide-y divide-vscode-panel-border/40 rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden">
				{rows.map((file, index) => {
					// Use backend-provided unified diff only. Stats also provided by backend.
					const unified = file.content || ""

					return (
						<div key={`${file.path}-${index}-${ts}`}>
							<CodeAccordion
								path={file.path}
								code={unified}
								language="diff"
								variant="file-row"
								isExpanded={expandedFiles[file.path] || false}
								onToggleExpand={() => handleToggleExpand(file.path)}
								diffStats={file.diffStats ?? undefined}
							/>
						</div>
					)
				})}
			</div>
		</div>
	)
})

BatchDiffApproval.displayName = "BatchDiffApproval"
