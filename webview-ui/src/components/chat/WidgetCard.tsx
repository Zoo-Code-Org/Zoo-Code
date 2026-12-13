import { memo, useMemo } from "react"
import { LayoutGrid } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"

interface WidgetCardProps {
	title?: string
	html?: string
	height?: number
	isPartial?: boolean
}

function buildSandboxedDataUri(bodyHtml: string): string {
	let bg = "#1e1e1e"
	let fg = "#cccccc"
	let muted = "#9aa0a6"
	let border = "rgba(255,255,255,0.14)"
	let accent = "#4ea1ff"

	if (typeof window !== "undefined" && typeof getComputedStyle === "function") {
		const cs = getComputedStyle(document.documentElement)
		bg = cs.getPropertyValue("--vscode-editor-background").trim() || bg
		fg = cs.getPropertyValue("--vscode-foreground").trim() || fg
		muted = cs.getPropertyValue("--vscode-descriptionForeground").trim() || muted
		border = cs.getPropertyValue("--vscode-panel-border").trim() || border
		accent = cs.getPropertyValue("--vscode-textLink-foreground").trim() || accent
	}

	const doc = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:;" />
<style>
:root { --bg: ${bg}; --fg: ${fg}; --muted: ${muted}; --border: ${border}; --accent: ${accent}; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 10px; background: transparent; color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 13px; }
</style>
</head>
<body>${bodyHtml}</body>
</html>`

	return `data:text/html;charset=utf-8,${encodeURIComponent(doc)}`
}

export const WidgetCard = memo(({ title, html, height = 300, isPartial = false }: WidgetCardProps) => {
	const { t } = useAppTranslation()
	const dataUri = useMemo(() => (!isPartial && html ? buildSandboxedDataUri(html) : ""), [html, isPartial])
	const safeHeight = Math.max(120, Math.min(640, height || 300))

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex items-center gap-2 text-[13px] font-medium text-vscode-foreground">
				<LayoutGrid className="size-4 shrink-0 text-vscode-textLink-foreground" />
				<span className="min-w-0 truncate">{title || t("chat:extraTools.widgetTitle")}</span>
			</div>
			{isPartial ? (
				<div
					className="flex items-center justify-center rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] px-3 py-4 text-xs text-vscode-descriptionForeground"
					style={{ height: `${safeHeight}px` }}>
					{t("chat:extraTools.widgetLoading")}
				</div>
			) : (
				dataUri && (
					<div className="rounded-xl border border-vscode-panel-border/75 bg-vscode-foreground/[0.02] overflow-hidden">
						<iframe
							title={title || t("chat:extraTools.widgetTitle")}
							src={dataUri}
							sandbox="allow-scripts"
							style={{ width: "100%", height: `${safeHeight}px`, border: "0", display: "block" }}
						/>
					</div>
				)
			)}
		</div>
	)
})

WidgetCard.displayName = "WidgetCard"
