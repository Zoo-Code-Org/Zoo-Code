import { useEffect, useRef, useState } from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"

import MarkdownBlock from "../common/MarkdownBlock"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"

interface ReasoningBlockProps {
	content: string
	ts: number
	isStreaming: boolean
	isLast: boolean
	metadata?: any
}

export const ReasoningBlock = ({ content, isStreaming, isLast }: ReasoningBlockProps) => {
	const { t } = useAppTranslation()
	const { reasoningBlockCollapsed } = useExtensionState()

	const [isCollapsed, setIsCollapsed] = useState(reasoningBlockCollapsed)

	const startTimeRef = useRef<number>(Date.now())
	const [elapsed, setElapsed] = useState<number>(0)
	const contentRef = useRef<HTMLDivElement>(null)

	useEffect(() => {
		setIsCollapsed(reasoningBlockCollapsed)
	}, [reasoningBlockCollapsed])

	useEffect(() => {
		if (isLast && isStreaming) {
			const tick = () => setElapsed(Date.now() - startTimeRef.current)
			tick()
			const id = setInterval(tick, 1000)
			return () => clearInterval(id)
		}
	}, [isLast, isStreaming])

	const seconds = Math.floor(elapsed / 1000)
	const secondsLabel = t("chat:reasoning.seconds", { count: seconds })

	const handleToggle = () => {
		setIsCollapsed(!isCollapsed)
	}

	return (
		<div className="group">
			<div
				className="inline-flex max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-[13px] text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.04] hover:text-vscode-foreground cursor-pointer select-none transition-colors"
				onClick={handleToggle}>
				<span className="font-medium">{t("chat:reasoning.thinking")}</span>
				{elapsed > 0 && (
					<>
						<span className="opacity-50">·</span>
						<span className="tabular-nums opacity-85">{secondsLabel}</span>
					</>
				)}
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 opacity-65 transition-transform duration-150",
						!isCollapsed && "rotate-90 opacity-90",
					)}
				/>
			</div>
			{(content?.trim()?.length ?? 0) > 0 && !isCollapsed && (
				<div
					ref={contentRef}
					className="mt-1 border-l border-vscode-panel-border/70 ml-2.5 pl-3.5 pb-1 text-xs text-vscode-descriptionForeground/90 break-words">
					<MarkdownBlock markdown={content} />
				</div>
			)}
		</div>
	)
}
