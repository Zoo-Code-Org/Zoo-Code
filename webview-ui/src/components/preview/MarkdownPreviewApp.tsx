import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { Check, Copy, FileCode2, FileText } from "lucide-react"

import i18next, { FALLBACK_LANGUAGE, loadLanguage } from "@src/i18n/setup"
import { TranslationContext } from "@src/i18n/TranslationContext"
import { useCopyToClipboard } from "@src/utils/clipboard"
import { vscode } from "@src/utils/vscode"
import { TooltipProvider } from "@src/components/ui"
import { STANDARD_TOOLTIP_DELAY } from "@src/components/ui/standard-tooltip"
import MarkdownBlock from "@src/components/common/MarkdownBlock"

export interface MarkdownPreviewPayload {
	markdown: string
	title?: string
	language?: string
}

interface MarkdownPreviewAppProps {
	initialData: MarkdownPreviewPayload
}

export const MarkdownPreviewApp: React.FC<MarkdownPreviewAppProps> = ({ initialData }) => {
	const [payload, setPayload] = useState<MarkdownPreviewPayload>(initialData)
	const requestedLanguage = payload.language || FALLBACK_LANGUAGE

	useEffect(() => {
		let cancelled = false
		void loadLanguage(requestedLanguage).then(() => {
			if (!cancelled) {
				void i18next.changeLanguage(requestedLanguage)
			}
		})
		return () => {
			cancelled = true
		}
	}, [requestedLanguage])

	const subscribe = useCallback((onLanguageChanged: () => void) => {
		i18next.on("languageChanged", onLanguageChanged)
		return () => i18next.off("languageChanged", onLanguageChanged)
	}, [])

	const renderedLanguage = useSyncExternalStore(subscribe, () => i18next.language || FALLBACK_LANGUAGE)
	const t = useMemo(() => i18next.getFixedT(renderedLanguage), [renderedLanguage])

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const msg = event.data
			if (msg?.type === "updateMarkdownPreview" && typeof msg.markdown === "string") {
				setPayload({
					markdown: msg.markdown,
					title: typeof msg.title === "string" ? msg.title : undefined,
					language: typeof msg.language === "string" ? msg.language : undefined,
				})
			}
		}
		window.addEventListener("message", onMessage)
		return () => window.removeEventListener("message", onMessage)
	}, [])

	const { showCopyFeedback, copyWithFeedback } = useCopyToClipboard(1500)

	const handleCopyAll = useCallback(
		(e: React.MouseEvent<HTMLButtonElement>) => {
			copyWithFeedback(payload.markdown, e)
			vscode.postMessage({ type: "copyMarkdownPreview", text: payload.markdown })
		},
		[copyWithFeedback, payload.markdown],
	)

	const handleOpenSource = useCallback(() => {
		vscode.postMessage({
			type: "openMarkdownSource",
			text: payload.markdown,
			values: payload.title ? { title: payload.title } : undefined,
		})
	}, [payload.markdown, payload.title])

	const translationValue = useMemo(() => ({ t, language: renderedLanguage }), [t, renderedLanguage])

	const displayTitle = payload.title?.trim() || t("chat:markdownPreview.defaultTitle", { defaultValue: "Preview" })

	return (
		<TranslationContext.Provider value={translationValue}>
			<TooltipProvider delayDuration={STANDARD_TOOLTIP_DELAY}>
				<div className="min-h-screen bg-vscode-editor-background text-vscode-editor-foreground">
					<header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-vscode-panel-border/75 bg-vscode-editor-background/95 px-5 py-2.5 backdrop-blur-sm">
						<div className="flex min-w-0 items-center gap-2">
							<FileText className="size-4 shrink-0 text-vscode-textLink-foreground" aria-hidden="true" />
							<span className="truncate text-[13px] font-medium text-vscode-foreground">
								{displayTitle}
							</span>
						</div>
						<div className="flex shrink-0 items-center gap-2">
							<button
								type="button"
								onClick={handleCopyAll}
								data-testid="preview-copy-all"
								className="inline-flex h-7 items-center gap-1.5 rounded-md border border-vscode-panel-border bg-vscode-foreground/[0.05] px-2.5 text-xs font-medium text-vscode-foreground hover:bg-vscode-foreground/[0.1] cursor-pointer transition-colors">
								{showCopyFeedback ? (
									<Check className="size-3.5 text-vscode-charts-green" aria-hidden="true" />
								) : (
									<Copy className="size-3.5 text-vscode-descriptionForeground" aria-hidden="true" />
								)}
								<span>
									{showCopyFeedback
										? t("chat:errorDetails.copied", { defaultValue: "Copied" })
										: t("chat:markdownPreview.copy", { defaultValue: "Copy" })}
								</span>
							</button>
							<button
								type="button"
								onClick={handleOpenSource}
								data-testid="preview-open-source"
								className="inline-flex h-7 items-center gap-1.5 rounded-md border border-vscode-panel-border bg-transparent px-2.5 text-xs font-medium text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.08] hover:text-vscode-foreground cursor-pointer transition-colors">
								<FileCode2 className="size-3.5" aria-hidden="true" />
								<span>{t("chat:markdownPreview.openSource", { defaultValue: "Source (.md)" })}</span>
							</button>
						</div>
					</header>
					<main className="mx-auto max-w-4xl px-6 py-6 text-[14px] leading-relaxed">
						<MarkdownBlock markdown={payload.markdown} />
					</main>
				</div>
			</TooltipProvider>
		</TranslationContext.Provider>
	)
}
