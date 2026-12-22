import React, { useEffect, useId, useMemo, useState } from "react"
import { useAppTranslation } from "@src/i18n/TranslationContext"

interface HtmlWidgetBlockProps {
	code: string
}

const MAX_WIDGET_HEIGHT = 450

function readHostThemeCss(): string {
	if (typeof window === "undefined") return ""
	const styles = getComputedStyle(document.documentElement)
	const readVar = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback

	const bg = readVar("--vscode-editor-background", "#1e1e1e")
	const fg = readVar("--vscode-foreground", "#cccccc")
	const muted = readVar("--vscode-descriptionForeground", "#9ca3af")
	const border = readVar("--vscode-panel-border", "rgba(128,128,128,0.25)")
	const primary = readVar("--vscode-button-background", "#0e639c")
	const primaryFg = readVar("--vscode-button-foreground", "#ffffff")
	const chart1 = readVar("--vscode-charts-blue", "#3794ff")
	const chart2 = readVar("--vscode-charts-green", "#3fb950")
	const chart3 = readVar("--vscode-charts-yellow", "#d29922")

	return `
		:root {
			--background: ${bg};
			--content: ${bg};
			--card: ${bg};
			--foreground: ${fg};
			--muted-foreground: ${muted};
			--border: ${border};
			--card-border: ${border};
			--primary: ${primary};
			--primary-foreground: ${primaryFg};
			--secondary: color-mix(in srgb, ${fg} 10%, transparent);
			--secondary-foreground: ${fg};
			--chart-1: ${chart1};
			--chart-2: ${chart2};
			--chart-3: ${chart3};
			color-scheme: ${document.body.classList.contains("vscode-light") ? "light" : "dark"};
		}
		*, *::before, *::after {
			box-sizing: border-box;
		}
		html, body {
			margin: 0;
			padding: 0;
			height: auto;
			background: transparent;
			color: var(--foreground);
			font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
			font-size: 13px;
			line-height: 1.4;
			overflow-x: hidden;
		}
		#zoo-widget-root {
			padding: 10px 12px;
		}
		button {
			font: inherit;
			color: var(--primary-foreground);
			background: var(--primary);
			border: 0;
			border-radius: 6px;
			padding: 4px 10px;
			cursor: pointer;
		}
		input[type="range"] {
			accent-color: var(--primary);
		}
	`
}

export const HtmlWidgetBlock: React.FC<HtmlWidgetBlockProps> = ({ code }) => {
	const { t } = useAppTranslation()
	const widgetId = useId()
	const [height, setHeight] = useState(52)

	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			const data = event.data
			if (data?.type === "zoo-widget-height" && data?.id === widgetId && typeof data?.height === "number") {
				const next = Math.max(36, Math.min(MAX_WIDGET_HEIGHT, Math.ceil(data.height)))
				setHeight(next)
			}
		}
		window.addEventListener("message", onMessage)
		return () => window.removeEventListener("message", onMessage)
	}, [widgetId])

	const dataUri = useMemo(() => {
		const themeCss = readHostThemeCss()
		const resizeScript = `
			<script>
				(function () {
					var id = ${JSON.stringify(widgetId)};
					function notify() {
						var root = document.getElementById("zoo-widget-root") || document.body;
						var h = root ? Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight || 0)) : 80;
						parent.postMessage({ type: "zoo-widget-height", id: id, height: h }, "*");
					}
					var target = document.getElementById("zoo-widget-root") || document.body;
					if (typeof ResizeObserver !== "undefined" && target) {
						new ResizeObserver(notify).observe(target);
					}
					window.addEventListener("load", notify);
					requestAnimationFrame(notify);
					setTimeout(notify, 50);
					setTimeout(notify, 200);
				})();
			</script>
		`
		const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:;" />`

		let doc: string
		if (/<html[\s>]/i.test(code)) {
			doc = code
				.replace(/<\/head>/i, `${cspMeta}<style>${themeCss}</style></head>`)
				.replace(/<body([^>]*)>/i, `<body$1><div id="zoo-widget-root">`)
				.replace(/<\/body>/i, `</div>${resizeScript}</body>`)
		} else {
			doc = `<!DOCTYPE html><html><head><meta charset="utf-8" />${cspMeta}<style>${themeCss}</style></head><body><div id="zoo-widget-root">${code}</div>${resizeScript}</body></html>`
		}
		return `data:text/html;charset=utf-8,${encodeURIComponent(doc)}`
	}, [code, widgetId])

	return (
		<div className="my-2 overflow-hidden rounded-[10px] border border-vscode-panel-border/70 bg-vscode-foreground/[0.02]">
			<iframe
				title={t("chat:markdown.widgetTitle")}
				sandbox="allow-scripts"
				src={dataUri}
				style={{ height: `${height}px` }}
				className="block w-full border-0 bg-transparent"
			/>
		</div>
	)
}
