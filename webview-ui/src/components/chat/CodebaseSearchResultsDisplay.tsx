import React, { useState } from "react"
import CodebaseSearchResult from "./CodebaseSearchResult"
import { Trans } from "react-i18next"
import { ChevronRight, Search } from "lucide-react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@/lib/utils"

interface CodebaseSearchResultsDisplayProps {
	results: Array<{
		filePath: string
		score: number
		startLine: number
		endLine: number
		codeChunk: string
	}>
}

const CodebaseSearchResultsDisplay: React.FC<CodebaseSearchResultsDisplayProps> = ({ results }) => {
	const { t } = useAppTranslation()
	const [codebaseSearchResultsExpanded, setCodebaseSearchResultsExpanded] = useState(false)

	return (
		<div className="flex flex-col gap-1">
			<div
				onClick={() => setCodebaseSearchResultsExpanded(!codebaseSearchResultsExpanded)}
				className="group flex items-center gap-2 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground cursor-pointer select-none transition-colors">
				<Search className="size-3.5 shrink-0 opacity-75" />
				<span className="min-w-0 flex-1 truncate">
					<Trans
						t={t}
						i18nKey="chat:codebaseSearch.didSearch"
						count={results.length}
						values={{ count: results.length }}
					/>
				</span>
				<ChevronRight
					className={cn(
						"ml-auto size-3.5 shrink-0 opacity-50 transition-transform duration-150 group-hover:opacity-100",
						codebaseSearchResultsExpanded && "rotate-90 opacity-90",
					)}
				/>
			</div>

			{codebaseSearchResultsExpanded && (
				<div className="ml-5 flex flex-col gap-1">
					{results.map((result, idx) => (
						<CodebaseSearchResult
							key={idx}
							filePath={result.filePath}
							score={result.score}
							startLine={result.startLine}
							endLine={result.endLine}
							language="plaintext"
							snippet={result.codeChunk}
						/>
					))}
				</div>
			)}
		</div>
	)
}

export default CodebaseSearchResultsDisplay
