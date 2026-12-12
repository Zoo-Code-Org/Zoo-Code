import React, { memo, useState } from "react"
import CodeAccordion from "../common/CodeAccordion"

interface FileDiff {
	path: string
	changeCount: number
	key: string
	content: string
	// Destination path of a move edit (apply_patch "Move to"). The row names
	// the resource and the destination next to the source path.
	movePath?: string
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

	if (!files?.length) {
		return null
	}

	const handleToggleExpand = (filePath: string) => {
		setExpandedFiles((prev) => ({
			...prev,
			[filePath]: !prev[filePath],
		}))
	}

	return (
		<div className="pt-[5px]">
			<div className="flex flex-col gap-0 border border-border rounded-md p-1">
				{files.map((file, index) => {
					// Use backend-provided unified diff only. Stats also provided by backend.
					const unified = file.content || ""

					return (
						<div key={`${file.path}-${index}-${ts}`}>
							{file.movePath && (
								<div className="px-1 pb-1 text-xs text-vscode-descriptionForeground">
									{`${file.path} → ${file.movePath}`}
								</div>
							)}
							<CodeAccordion
								path={file.path}
								code={unified}
								language="diff"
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
