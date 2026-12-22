import React, { Suspense, lazy, memo, useMemo, useState } from "react"
import ReactMarkdown from "react-markdown"
import styled from "styled-components"
import { visit } from "unist-util-visit"
import rehypeKatex from "rehype-katex"
import remarkMath from "remark-math"
import remarkGfm from "remark-gfm"
import { ExternalLink, Image as ImageIcon } from "lucide-react"

import { vscode } from "@src/utils/vscode"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { type AlertType, remarkAgyMarkdown, remarkGithubAlerts } from "@src/utils/markdown"

import CodeBlock from "./CodeBlock"
import { HtmlWidgetBlock } from "./HtmlWidgetBlock"

const MermaidBlock = lazy(() => import("./MermaidBlock"))

// Codicon glyphs used as the leading icon for each GitHub-style alert type.
const ALERT_ICONS: Record<AlertType, string> = {
	note: "codicon-info",
	tip: "codicon-lightbulb",
	important: "codicon-report",
	warning: "codicon-warning",
	caution: "codicon-flame",
}

// Human-readable label shown in the alert header.
const ALERT_LABELS: Record<AlertType, string> = {
	note: "Note",
	tip: "Tip",
	important: "Important",
	warning: "Warning",
	caution: "Caution",
}

interface MarkdownBlockProps {
	markdown?: string
	nestedDepth?: number
}

function shouldDefaultPreviewMarkdown(source: string): boolean {
	const lines = source.trim().split(/\r?\n/)
	if (lines.length < 3) return false
	return /(^|\n)\s{0,3}(?:#{1,6}\s|\|.+\||>\s*\[!|<details\b|[-*]\s+\[[ xX]\])/.test(source)
}

function formatImageHost(src: string): string {
	try {
		return new URL(src).hostname
	} catch {
		return src.split("/").pop() || "image"
	}
}

const MarkdownImage = memo(({ src, alt, style, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) => {
	const [failed, setFailed] = useState(false)
	if (!src) return null

	const isLocalImage = typeof src === "string" && !src.includes("://") && !src.startsWith("data:")
	if (failed && /^https?:\/\//i.test(src)) {
		return (
			<a
				href={src}
				target="_blank"
				rel="noopener noreferrer"
				className="inline-flex items-center gap-1.5 rounded-md border border-vscode-panel-border bg-vscode-foreground/[0.04] px-2 py-0.5 text-[11px] font-mono text-vscode-foreground/85 hover:bg-vscode-foreground/[0.08] no-underline my-1">
				<ImageIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
				<span>{alt?.trim() || formatImageHost(src)}</span>
				<ExternalLink className="size-2.5 shrink-0 opacity-60" aria-hidden="true" />
			</a>
		)
	}

	return (
		<span className="markdown-image-wrap">
			<img
				{...props}
				src={src}
				alt={alt ?? ""}
				loading="lazy"
				onError={() => setFailed(true)}
				onClick={
					isLocalImage
						? () =>
								vscode.postMessage({
									type: "openFile",
									text: src.startsWith("/") || src.startsWith("./") ? src : `./${src}`,
								})
						: undefined
				}
				style={isLocalImage ? { ...style, cursor: "pointer" } : style}
			/>
			{alt ? <span className="markdown-image-caption">{alt}</span> : null}
		</span>
	)
})
MarkdownImage.displayName = "MarkdownImage"

const StyledMarkdown = styled.div`
	* {
		font-weight: 400;
	}

	strong {
		font-weight: 600;
	}

	code:not(pre > code) {
		font-family: var(--vscode-editor-font-family, monospace);
		font-size: 0.85em;
		color: var(--vscode-textPreformat-foreground) !important;
		background-color: color-mix(in srgb, var(--vscode-foreground) 7%, transparent) !important;
		border: 1px solid color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
		border-radius: 5px;
		padding: 1px 5px;
		white-space: pre-line;
		word-break: break-word;
		overflow-wrap: anywhere;
	}

	/* Target only Dark High Contrast theme using the data attribute VS Code adds to the body */
	body[data-vscode-theme-kind="vscode-high-contrast"] & code:not(pre > code) {
		color: var(
			--vscode-editorInlayHint-foreground,
			var(--vscode-symbolIcon-stringForeground, var(--vscode-charts-orange, #e9a700))
		);
	}

	/* KaTeX styling */
	.katex {
		font-size: 1.1em;
		color: var(--vscode-editor-foreground);
		font-family: KaTeX_Main, "Times New Roman", serif;
		line-height: 1.2;
		white-space: normal;
		text-indent: 0;
	}

	.katex-display {
		display: block;
		margin: 1em 0;
		text-align: center;
		padding: 0.5em;
		overflow-x: auto;
		overflow-y: hidden;
		background-color: var(--vscode-textCodeBlock-background);
		border-radius: 3px;
	}

	.katex-error {
		color: var(--vscode-errorForeground);
	}

	font-family:
		var(--vscode-font-family),
		system-ui,
		-apple-system,
		BlinkMacSystemFont,
		"Segoe UI",
		Roboto,
		Oxygen,
		Ubuntu,
		Cantarell,
		"Open Sans",
		"Helvetica Neue",
		sans-serif;

	font-size: var(--zoo-chat-font-size, var(--vscode-font-size, 13px));

	p,
	li,
	ol,
	ul {
		line-height: 1.35em;
	}

	li {
		margin: 0.5em 0;
	}

	ol,
	ul {
		padding-left: 2em;
		margin-left: 0;
	}

	ol {
		list-style-type: decimal;
	}

	ul {
		list-style-type: disc;
	}

	ol ol {
		list-style-type: lower-alpha;
	}

	ol ol ol {
		list-style-type: lower-roman;
	}

	p {
		white-space: pre-wrap;
		margin: 1em 0 0.25em;
	}

	/* Prevent layout shifts during streaming */
	pre {
		min-height: 3em;
		transition: height 0.2s ease-out;
	}

	/* Code block container styling */
	div:has(> pre) {
		position: relative;
		contain: layout style;
		padding: 0.5em 1em;
	}

	a {
		color: var(--vscode-textLink-foreground);
		text-decoration: none;
		text-decoration-color: var(--vscode-textLink-foreground);
		&:hover {
			color: var(--vscode-textLink-activeForeground);
			text-decoration: underline;
		}
	}

	h1 {
		font-size: 1.65em;
		font-weight: 700;
		margin: 1.35em 0 0.5em;
	}

	h2 {
		font-size: 1.35em;
		font-weight: 500;
		margin: 1.35em 0 0.5em;
	}

	h3 {
		font-size: 1.2em;
		font-weight: 500;
	}

	/* Table styles for remark-gfm */
	table {
		border-collapse: collapse;
		margin: 1em 0;
		width: auto;
		min-width: 50%;
		max-width: 100%;
		table-layout: fixed;
	}

	/* Table wrapper for horizontal scrolling */
	.table-wrapper {
		overflow-x: auto;
		margin: 1em 0;
	}

	th,
	td {
		border: 1px solid var(--vscode-panel-border);
		padding: 8px 12px;
		text-align: left;
		word-wrap: break-word;
		overflow-wrap: break-word;
	}

	th {
		background-color: var(--vscode-editor-background);
		font-weight: 600;
		color: var(--vscode-foreground);
	}

	tr:nth-child(even) {
		background-color: var(--vscode-editor-inactiveSelectionBackground);
	}

	tr:hover {
		background-color: var(--vscode-list-hoverBackground);
	}

	/* GFM task list checkboxes without bullet clutter */
	ul.contains-task-list {
		list-style: none;
		padding-left: 0.25rem;
	}

	li.task-list-item {
		display: flex;
		align-items: flex-start;
		gap: 0.45rem;
		margin: 0.25rem 0;
	}

	li.task-list-item > input[type="checkbox"] {
		margin-top: 0.24rem;
		accent-color: var(--vscode-button-background);
		flex-shrink: 0;
		cursor: default;
	}

	.markdown-image-wrap {
		display: inline-flex;
		flex-direction: column;
		gap: 0.35rem;
		margin: 0.65rem 0;
		max-width: 100%;
		border: 1px solid var(--vscode-panel-border);
		border-radius: 0.65rem;
		padding: 0.35rem;
		background: color-mix(in srgb, var(--vscode-foreground) 3%, transparent);
	}

	.markdown-image-wrap img {
		display: block;
		max-width: 100%;
		max-height: 22rem;
		border-radius: 0.45rem;
		object-fit: contain;
	}

	.markdown-image-caption {
		font-size: 0.8em;
		color: var(--vscode-descriptionForeground);
		padding: 0 0.2rem;
	}

	/* GitHub-style Markdown alerts (#258). The accent color per type is set via
	   the --alert-accent custom property on the element itself. */
	.markdown-alert {
		margin: 0.65em 0;
		padding: 0.55em 0.9em;
		border: 1px solid color-mix(in srgb, var(--alert-accent, var(--vscode-textBlockQuote-border)) 22%, transparent);
		border-left: 3px solid var(--alert-accent, var(--vscode-textBlockQuote-border));
		border-radius: 8px;
		background-color: color-mix(
			in srgb,
			var(--alert-accent, var(--vscode-textBlockQuote-border)) 7%,
			var(--vscode-editor-background)
		);
	}

	.markdown-alert > :first-child {
		margin-top: 0;
	}

	.markdown-alert > :last-child {
		margin-bottom: 0;
	}

	.markdown-alert-title {
		display: flex;
		align-items: center;
		gap: 0.5em;
		font-weight: 600;
		color: var(--alert-accent, var(--vscode-foreground));
		margin-bottom: 0.25em;
	}

	.markdown-alert-title .codicon {
		font-size: 1em;
	}

	.markdown-alert-note {
		--alert-accent: var(--vscode-charts-blue, var(--vscode-textLink-foreground));
	}

	.markdown-alert-tip {
		--alert-accent: var(--vscode-charts-green, var(--vscode-terminal-ansiGreen));
	}

	.markdown-alert-important {
		--alert-accent: var(--vscode-charts-purple, var(--vscode-textLink-foreground));
	}

	.markdown-alert-warning {
		--alert-accent: var(--vscode-charts-yellow, var(--vscode-editorWarning-foreground));
	}

	.markdown-alert-caution {
		--alert-accent: var(--vscode-charts-red, var(--vscode-editorError-foreground));
	}

	.markdown-details {
		margin: 0.7em 0;
		border: 1px solid color-mix(in srgb, var(--vscode-foreground) 12%, transparent);
		border-radius: 8px;
		background: color-mix(in srgb, var(--vscode-foreground) 2.5%, transparent);
		overflow: hidden;
	}

	.markdown-details-summary {
		display: flex;
		align-items: center;
		gap: 0.45em;
		padding: 0.48em 0.75em;
		font-weight: 500;
		cursor: pointer;
		user-select: none;
		list-style: none;
		color: var(--vscode-foreground);
	}

	.markdown-details-summary::before {
		content: "▸";
		display: inline-block;
		font-size: 0.85em;
		opacity: 0.75;
		transition: transform 0.15s ease;
	}

	.markdown-details[open] > .markdown-details-summary::before {
		transform: rotate(90deg);
	}

	.markdown-details-summary::-webkit-details-marker {
		display: none;
	}

	.markdown-details-body {
		padding: 0.5em 0.8em 0.65em;
		border-top: 1px solid color-mix(in srgb, var(--vscode-foreground) 8%, transparent);
	}

	kbd.markdown-kbd {
		font-family: var(--vscode-editor-font-family, monospace);
		font-size: 0.82em;
		padding: 1px 5px;
		border-radius: 4px;
		border: 1px solid color-mix(in srgb, var(--vscode-foreground) 22%, transparent);
		border-bottom-width: 2px;
		background: color-mix(in srgb, var(--vscode-foreground) 7%, var(--vscode-editor-background));
		color: var(--vscode-foreground);
	}
`

const MarkdownBlock = memo(({ markdown, nestedDepth = 0 }: MarkdownBlockProps) => {
	const { t } = useAppTranslation()

	const components = useMemo(
		() => ({
			table: ({ children, ...props }: any) => {
				return (
					<div className="table-wrapper">
						<table {...props}>{children}</table>
					</div>
				)
			},
			a: ({ href, children, ...props }: any) => {
				const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
					// Only process file:// protocol or local file paths
					const isLocalPath = href?.startsWith("file://") || href?.startsWith("/") || !href?.includes("://")

					if (!isLocalPath) {
						return
					}

					e.preventDefault()

					// Handle absolute vs project-relative paths
					let filePath = href.replace("file://", "")

					// Extract line number if present (supports both path:123 and path#L123-L145)
					const hashMatch = filePath.match(/^(.*)#L(\d+)(?:-L?\d+)?$/i)
					const colonMatch = !hashMatch ? filePath.match(/^(.*):(\d+)(?:-\d+)?$/) : null
					const match = hashMatch ?? colonMatch
					let values = undefined
					if (match) {
						filePath = match[1]
						values = { line: parseInt(match[2]) }
					}

					// Add ./ prefix if needed
					if (!filePath.startsWith("/") && !filePath.startsWith("./")) {
						filePath = "./" + filePath
					}

					vscode.postMessage({
						type: "openFile",
						text: filePath,
						values,
					})
				}

				return (
					<a {...props} href={href} onClick={handleClick}>
						{children}
					</a>
				)
			},
			pre: ({ children, ..._props }: any) => {
				// The structure from react-markdown v9 is: pre > code > text
				const codeEl = children as React.ReactElement

				if (!codeEl || !codeEl.props) {
					return <pre>{children}</pre>
				}

				const { className = "", children: codeChildren } = codeEl.props

				// Get the actual code text
				let codeString = ""
				if (typeof codeChildren === "string") {
					codeString = codeChildren
				} else if (Array.isArray(codeChildren)) {
					codeString = codeChildren.filter((child) => typeof child === "string").join("")
				}

				// Handle mermaid diagrams
				if (className.includes("language-mermaid")) {
					return (
						<div style={{ margin: "1em 0" }}>
							<Suspense fallback={null}>
								<MermaidBlock code={codeString} />
							</Suspense>
						</div>
					)
				}

				// Handle inline interactive HTML / SVG widgets
				if (
					className.includes("language-widget") ||
					className.includes("language-html-widget") ||
					className.includes("language-svg")
				) {
					const widgetHtml = className.includes("language-svg")
						? `<div style="display:flex;justify-content:center;align-items:center">${codeString}</div>`
						: codeString
					return <HtmlWidgetBlock code={widgetHtml} />
				}

				// Extract language from className
				const match = /language-(\w+)/.exec(className)
				const language = match ? match[1] : "text"
				const canPreviewMarkdown = nestedDepth < 1 && (language === "markdown" || language === "md")

				// Wrap CodeBlock in a div to ensure proper separation
				return (
					<div style={{ margin: "1em 0" }}>
						<CodeBlock
							source={codeString}
							language={language}
							renderPreview={
								canPreviewMarkdown
									? (src) => <MarkdownBlock markdown={src} nestedDepth={nestedDepth + 1} />
									: undefined
							}
							defaultPreview={canPreviewMarkdown && shouldDefaultPreviewMarkdown(codeString)}
							onOpenPreview={
								canPreviewMarkdown
									? (src) => vscode.postMessage({ type: "openMarkdownPreview", text: src })
									: undefined
							}
						/>
					</div>
				)
			},
			img: ({ src, alt, style, ...props }: any) => <MarkdownImage src={src} alt={alt} style={style} {...props} />,
			code: ({ children, className, ...props }: any) => {
				// This handles inline code
				return (
					<code className={className} {...props}>
						{children}
					</code>
				)
			},
			blockquote: ({ children, className, "data-alert-type": alertType, ..._rest }: any) => {
				// The remarkGithubAlerts plugin tags alert blockquotes with a
				// `data-alert-type` attribute and `markdown-alert*` classes.
				// Anything without that attribute is a normal blockquote and
				// must render unchanged.
				const typedAlertType = alertType as AlertType | undefined

				if (!typedAlertType || !(typedAlertType in ALERT_ICONS)) {
					return <blockquote className={className}>{children}</blockquote>
				}

				return (
					<blockquote className={className} data-alert-type={typedAlertType}>
						<div className="markdown-alert-title">
							<span className={`codicon ${ALERT_ICONS[typedAlertType]}`} aria-hidden="true" />
							<span>{t(`chat:markdown.alerts.${typedAlertType}`, ALERT_LABELS[typedAlertType])}</span>
						</div>
						{children}
					</blockquote>
				)
			},
		}),
		[t, nestedDepth],
	)

	return (
		<StyledMarkdown>
			<ReactMarkdown
				remarkPlugins={[
					// singleTilde: false so a single "~" around text (e.g. "1~3", "~10") is not
					// rendered as strikethrough; only "~~text~~" is. Matches VS Code's markdown. (#154)
					[remarkGfm, { singleTilde: false }],
					remarkMath,
					remarkGithubAlerts,
					remarkAgyMarkdown,
					() => {
						return (tree: any) => {
							visit(tree, "code", (node: any) => {
								if (!node.lang) {
									node.lang = "text"
								} else if (node.lang.includes(".")) {
									node.lang = node.lang.split(".").slice(-1)[0]
								}
							})
						}
					},
				]}
				rehypePlugins={[rehypeKatex as any]}
				components={components}>
				{markdown || ""}
			</ReactMarkdown>
		</StyledMarkdown>
	)
})

export default MarkdownBlock
