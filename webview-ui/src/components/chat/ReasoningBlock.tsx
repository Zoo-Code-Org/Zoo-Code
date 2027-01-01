import { memo, useEffect, useRef, useState } from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"

import MarkdownBlock from "../common/MarkdownBlock"
import { Lightbulb, ChevronUp } from "lucide-react"
import { cn } from "@/lib/utils"

interface ReasoningBlockProps {
	content: string
	ts: number
	isStreaming: boolean
	isLast: boolean
	metadata?: any
}

// Streamed reasoning posts arrive far faster than a full Markdown parse can usefully run.
// Parse at most once per window while streaming. Completed text always parses at once.
// The window equals the host PARTIAL_MESSAGE_UPDATE_INTERVAL_MS (Task.ts). Each side
// pins its own constant to 120 (host: StreamingRenderInterval.spec.ts; here:
// ReasoningBlock.throttle.spec.tsx). See StreamingRenderThrottle.tla.
export const REASONING_RENDER_INTERVAL_MS = 120

// The child memoizes on the shown string, not on the latest string. A held update
// leaves the shown string unchanged, so the child skips its expensive Markdown parse.
const ShownMarkdown = memo(({ shown }: { shown: string }) => <MarkdownBlock markdown={shown} />)

const StreamingMarkdown = ({ content, isStreaming }: { content: string; isStreaming: boolean }) => {
	const [shown, setShown] = useState(content)
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
	const latestRef = useRef(content)
	const windowOpenRef = useRef(false)

	useEffect(() => {
		latestRef.current = content

		if (!isStreaming) {
			if (timerRef.current) {
				clearTimeout(timerRef.current)
				timerRef.current = undefined
			}
			windowOpenRef.current = false
			setShown(content)
			return
		}

		if (windowOpenRef.current) {
			return
		}

		windowOpenRef.current = true
		setShown(content)
		timerRef.current = setTimeout(() => {
			timerRef.current = undefined
			windowOpenRef.current = false
			setShown((prev) => (prev === latestRef.current ? prev : latestRef.current))
		}, REASONING_RENDER_INTERVAL_MS)
	}, [content, isStreaming])

	useEffect(() => {
		return () => {
			if (timerRef.current) {
				clearTimeout(timerRef.current)
				timerRef.current = undefined
			}
			windowOpenRef.current = false
		}
	}, [])

	return <ShownMarkdown shown={shown} />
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
				className="flex items-center justify-between mb-2.5 pr-2 cursor-pointer select-none"
				onClick={handleToggle}>
				<div className="flex items-center gap-2">
					<Lightbulb className="w-4" />
					<span className="font-bold text-vscode-foreground">{t("chat:reasoning.thinking")}</span>
					{elapsed > 0 && (
						<span className="text-sm text-vscode-descriptionForeground mt-0.5">{secondsLabel}</span>
					)}
				</div>
				<div className="flex items-center gap-2">
					<ChevronUp
						className={cn(
							"w-4 transition-all opacity-0 group-hover:opacity-100",
							isCollapsed && "-rotate-180",
						)}
					/>
				</div>
			</div>
			{(content?.trim()?.length ?? 0) > 0 && !isCollapsed && (
				<div
					ref={contentRef}
					className="border-l border-vscode-descriptionForeground/20 ml-2 pl-4 pb-1 text-vscode-descriptionForeground break-words">
					<StreamingMarkdown content={content} isStreaming={isStreaming} />
				</div>
			)}
		</div>
	)
}
