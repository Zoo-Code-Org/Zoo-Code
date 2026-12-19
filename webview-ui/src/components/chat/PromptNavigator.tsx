import React, { useEffect, useRef } from "react"
import { ArrowDown, ArrowUp, ListOrdered, X } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@/lib/utils"

import type { PromptEntry } from "./utils/promptEntries"

interface PromptNavigatorProps {
	entries: readonly PromptEntry[]
	/** Index into `entries` nearest the top of the viewport, or -1. */
	currentIndex: number
	/** Distance from the bottom of the chat area, so the button clears the scroll-to-bottom cluster. */
	bottom: number
	onJump: (entryIndex: number) => void
}

const PANEL_BG =
	"color-mix(in srgb, var(--vscode-sideBar-background, var(--vscode-editor-background)) 92%, var(--vscode-foreground) 4%)"
const CHIP_BG =
	"color-mix(in srgb, var(--vscode-foreground) 12%, var(--vscode-sideBar-background, var(--vscode-editor-background)))"
const CHIP_BORDER = "color-mix(in srgb, var(--vscode-foreground) 16%, transparent)"
const ACTIVE_BG = "color-mix(in srgb, var(--vscode-list-activeSelectionBackground, var(--vscode-focusBorder)) 28%, transparent)"
const HOVER_BG = "color-mix(in srgb, var(--vscode-foreground) 7%, transparent)"
const SUBTLE_BORDER = "color-mix(in srgb, var(--vscode-foreground) 12%, transparent)"

function PromptNavigator({ entries, currentIndex, bottom, onJump }: PromptNavigatorProps) {
	const { t } = useAppTranslation()
	const [open, setOpen] = React.useState(false)
	const rootRef = useRef<HTMLDivElement>(null)
	const activeRef = useRef<HTMLButtonElement>(null)

	const hasEntries = entries.length > 1

	useEffect(() => {
		if (!open) {
			return
		}
		activeRef.current?.scrollIntoView({ block: "nearest" })
	}, [open, currentIndex])

	useEffect(() => {
		if (!open) {
			return
		}
		const onPointerDown = (event: MouseEvent) => {
			if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
				setOpen(false)
			}
		}
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				setOpen(false)
			}
		}
		document.addEventListener("mousedown", onPointerDown)
		document.addEventListener("keydown", onKeyDown)
		return () => {
			document.removeEventListener("mousedown", onPointerDown)
			document.removeEventListener("keydown", onKeyDown)
		}
	}, [open])

	if (!hasEntries) {
		return null
	}

	const jump = (index: number) => {
		if (index < 0 || index >= entries.length) {
			return
		}
		onJump(index)
		setOpen(false)
	}

	const chipStyle: React.CSSProperties = {
		backgroundColor: CHIP_BG,
		borderColor: CHIP_BORDER,
		borderRadius: "9999px",
		width: "32px",
		height: "32px",
	}

	return (
		<div ref={rootRef} className="absolute right-3 z-20" style={{ bottom }}>
			{open && (
				<div
					className="absolute right-0 bottom-10 flex w-80 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-lg border shadow-xl"
					style={{ backgroundColor: PANEL_BG, borderColor: SUBTLE_BORDER, maxHeight: "min(60vh, 480px)" }}
					role="dialog"
					aria-label={t("chat:promptNavigatorTitle")}>
					<div
						className="flex items-center justify-between gap-2 border-b px-3 py-2"
						style={{ borderColor: SUBTLE_BORDER }}>
						<span className="min-w-0 flex-1 truncate text-[12px] font-medium text-vscode-foreground">
							{t("chat:promptNavigatorTitle")}
						</span>
						<button
							type="button"
							onClick={() => jump(currentIndex - 1)}
							disabled={currentIndex <= 0}
							aria-label={t("chat:promptNavigatorPrevious")}
							className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-vscode-foreground transition-opacity hover:opacity-80 disabled:cursor-default disabled:opacity-35">
							<ArrowUp className="size-3.5" aria-hidden="true" />
						</button>
						<button
							type="button"
							onClick={() => jump(currentIndex + 1)}
							disabled={currentIndex < 0 || currentIndex >= entries.length - 1}
							aria-label={t("chat:promptNavigatorNext")}
							className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-vscode-foreground transition-opacity hover:opacity-80 disabled:cursor-default disabled:opacity-35">
							<ArrowDown className="size-3.5" aria-hidden="true" />
						</button>
						<button
							type="button"
							onClick={() => setOpen(false)}
							aria-label={t("chat:promptNavigatorClose")}
							className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-vscode-foreground transition-opacity hover:opacity-80">
							<X className="size-3.5" aria-hidden="true" />
						</button>
					</div>
					<div className="min-h-0 flex-1 overflow-y-auto py-1 text-vscode-foreground">
						{entries.map((entry, index) => {
							const isCurrent = index === currentIndex
							return (
								<button
									key={entry.ts}
									type="button"
									ref={isCurrent ? activeRef : undefined}
									onClick={() => jump(index)}
									aria-current={isCurrent ? "true" : undefined}
									className={cn(
										"block w-full cursor-pointer px-3 py-1.5 text-left transition-colors",
										isCurrent ? "" : "hover:bg-[var(--vscode-list-hoverBackground)]",
									)}
									style={isCurrent ? { backgroundColor: ACTIVE_BG } : undefined}
									onMouseEnter={(event) => {
										if (!isCurrent) {
											event.currentTarget.style.backgroundColor = HOVER_BG
										}
									}}
									onMouseLeave={(event) => {
										if (!isCurrent) {
											event.currentTarget.style.backgroundColor = ""
										}
									}}>
									<span className="block truncate text-[12px] font-medium">{entry.title}</span>
									{entry.subtitle && (
										<span className="block truncate text-[11px] opacity-60">{entry.subtitle}</span>
									)}
								</button>
							)
						})}
					</div>
				</div>
			)}
			<button
				type="button"
				onClick={() => setOpen((value) => !value)}
				aria-label={t("chat:promptNavigatorOpen")}
				aria-expanded={open}
				style={chipStyle}
				className="inline-flex cursor-pointer items-center justify-center border text-vscode-foreground shadow-md transition-opacity hover:opacity-90">
				<ListOrdered className="size-4" aria-hidden="true" />
			</button>
		</div>
	)
}

export default PromptNavigator
