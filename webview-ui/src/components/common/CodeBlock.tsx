import { memo, useEffect, useRef, useCallback, useState, useMemo } from "react"
import styled from "styled-components"
import { useCopyToClipboard } from "@src/utils/clipboard"
import { getHighlighter, isLanguageLoaded, normalizeLanguage } from "@src/utils/highlighter"
import type { BundledTheme, ShikiTransformer } from "shiki"
import { toJsxRuntime } from "hast-util-to-jsx-runtime"
import { Fragment, jsx, jsxs } from "react/jsx-runtime"
import { ChevronDown, ChevronUp, Copy, Check } from "lucide-react"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { StandardTooltip } from "@/components/ui"

export const CODE_BLOCK_BG_COLOR =
	"var(--vscode-textCodeBlock-background, var(--vscode-editor-background, var(--vscode-sideBar-background, rgb(30 30 30))))"
export const CODE_BLOCK_TOOLBAR_BG_COLOR =
	"color-mix(in srgb, var(--vscode-editor-background, var(--vscode-sideBar-background, rgb(30 30 30))) 90%, transparent)"

const MAX_HIGHLIGHT_CACHE = 120
const highlightCache = new Map<string, React.ReactNode>()

function getHighlightCacheKey(theme: BundledTheme, lang: string, code: string): string {
	return `${theme}::${lang}::${code}`
}

function getCachedHighlight(key: string): React.ReactNode | undefined {
	if (import.meta.env?.MODE === "test") return undefined
	const hit = highlightCache.get(key)
	if (hit !== undefined) {
		highlightCache.delete(key)
		highlightCache.set(key, hit)
	}
	return hit
}

function setCachedHighlight(key: string, node: React.ReactNode): void {
	if (import.meta.env?.MODE === "test") return
	if (highlightCache.has(key)) {
		highlightCache.delete(key)
	} else if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) {
		const oldestKey = highlightCache.keys().next().value
		if (oldestKey !== undefined) {
			highlightCache.delete(oldestKey)
		}
	}
	highlightCache.set(key, node)
}

export function getCodeBlockTheme(bodyClass: string): BundledTheme {
	if (bodyClass.toLowerCase().includes("high-contrast-light")) return "github-light-high-contrast"
	if (bodyClass.toLowerCase().includes("high-contrast")) return "github-dark-high-contrast"
	return bodyClass.toLowerCase().includes("light") ? "github-light-high-contrast" : "github-dark-high-contrast"
}

// Configuration constants
export const WINDOW_SHADE_SETTINGS = {
	transitionDelayS: 0.2,
	collapsedHeight: 500, // Default collapsed height in pixels
}

// Tolerance in pixels for determining when a container is considered "at the bottom"
export const SCROLL_SNAP_TOLERANCE = 20

/*
overflowX: auto + inner div with padding results in an issue where the top/left/bottom padding renders but the right padding inside does not count as overflow as the width of the element is not exceeded. Once the inner div is outside the boundaries of the parent it counts as overflow.
https://stackoverflow.com/questions/60778406/why-is-padding-right-clipped-with-overflowscroll/77292459#77292459
this fixes the issue of right padding clipped off 
“ideal” size in a given axis when given infinite available space--allows the syntax highlighter to grow to largest possible width including its padding
minWidth: "max-content",
*/

interface CodeBlockProps {
	source?: string
	rawSource?: string // Add rawSource prop for copying raw text
	language: string
	preStyle?: React.CSSProperties
	initialWordWrap?: boolean
	collapsedHeight?: number
	initialWindowShade?: boolean
}

const CodeBlockButton = styled.button`
	background: transparent;
	border: none;
	color: var(--vscode-icon-foreground, var(--vscode-foreground));
	cursor: pointer;
	padding: 4px;
	margin: 0 0px;
	display: flex;
	align-items: center;
	justify-content: center;
	opacity: 1;
	border-radius: 3px;
	margin-left: 4px;
	height: 24px;
	width: 24px;

	&:hover {
		background: var(--vscode-toolbar-hoverBackground);
		opacity: 1;
	}

	/* Style for Lucide icons to ensure consistent sizing and positioning */
	svg {
		display: block;
	}
`

const CodeBlockButtonWrapper = styled.div`
	position: absolute;
	top: 6px;
	right: 6px;
	height: auto;
	z-index: 10;
	background: ${CODE_BLOCK_TOOLBAR_BG_COLOR};
	overflow: visible;
	pointer-events: none;
	opacity: 0;
	padding: 4px 6px;
	border-radius: 6px;
	display: inline-flex;
	align-items: center;
	justify-content: center;

	&:hover {
		background: var(--vscode-editor-background);
		opacity: 1 !important;
	}

	${CodeBlockButton} {
		position: relative;
		top: 0;
		right: 0;
	}
`

const CodeBlockContainer = styled.div`
	position: relative;
	overflow: hidden;
	contain: layout style;
	border-radius: 10px;
	background-color: ${CODE_BLOCK_BG_COLOR};

	${CodeBlockButtonWrapper} {
		opacity: 0;
		pointer-events: none;
		transition: opacity 0.15s;
	}

	&:hover ${CodeBlockButtonWrapper} {
		opacity: 1;
		pointer-events: all;
	}
`

export const StyledPre = styled.div<{
	preStyle?: React.CSSProperties
	wordwrap?: "true" | "false" | undefined
	windowshade?: "true" | "false"
	collapsedHeight?: number
}>`
	background-color: ${CODE_BLOCK_BG_COLOR};
	max-height: ${({ windowshade, collapsedHeight }) =>
		windowshade === "true" ? `${collapsedHeight || WINDOW_SHADE_SETTINGS.collapsedHeight}px` : "none"};
	overflow-y: ${({ windowshade }) => (windowshade === "true" ? "clip" : "visible")};
	overflow-x: ${({ wordwrap }) => (wordwrap === "false" ? "auto" : "hidden")};
	padding: 8px 3px;
	border-radius: 6px;
	${({ preStyle }) => preStyle && { ...preStyle }}

	pre {
		background-color: ${CODE_BLOCK_BG_COLOR};
		border-radius: 5px;
		margin: 0;
		padding: 10px;
		width: 100%;
		box-sizing: border-box;
	}

	pre,
	code {
		/* Undefined wordwrap defaults to true (pre-wrap) behavior. */
		white-space: ${({ wordwrap }) => (wordwrap === "false" ? "pre" : "pre-wrap")};
		word-break: ${({ wordwrap }) => (wordwrap === "false" ? "normal" : "normal")};
		overflow-wrap: ${({ wordwrap }) => (wordwrap === "false" ? "normal" : "break-word")};
		font-size: 0.95em;
		font-family: var(--vscode-editor-font-family);
	}

	pre > code {
		.hljs-deletion {
			background-color: var(--vscode-diffEditor-removedTextBackground);
			display: inline-block;
			width: 100%;
		}
		.hljs-addition {
			background-color: var(--vscode-diffEditor-insertedTextBackground);
			display: inline-block;
			width: 100%;
		}
	}

	.hljs {
		color: var(--vscode-editor-foreground, #fff);
		background-color: ${CODE_BLOCK_BG_COLOR};
	}
`

const CodeBlock = memo(
	({
		source,
		rawSource,
		language,
		preStyle,
		initialWordWrap = true,
		initialWindowShade = true,
		collapsedHeight,
	}: CodeBlockProps) => {
		// Use word wrap from props, default to true
		const wordWrap = initialWordWrap
		const [windowShade, setWindowShade] = useState(initialWindowShade)
		const currentLanguage = normalizeLanguage(language)
		const [codeTheme, setCodeTheme] = useState(() => getCodeBlockTheme(document.body.className))
		const cacheKey = getHighlightCacheKey(codeTheme, currentLanguage, source || "")
		const [highlightedCode, setHighlightedCode] = useState<React.ReactNode>(
			() => getCachedHighlight(cacheKey) ?? null,
		)
		const [showCollapseButton, setShowCollapseButton] = useState(true)
		const codeBlockRef = useRef<HTMLDivElement>(null)
		const preRef = useRef<HTMLDivElement>(null)
		const { showCopyFeedback, copyWithFeedback } = useCopyToClipboard()
		const { t } = useAppTranslation()
		const isMountedRef = useRef(true)

		const plainFallback = useMemo(
			() => (
				<pre style={{ padding: 0, margin: 0 }}>
					<code className={`hljs language-${currentLanguage || "txt"}`}>{source || ""}</code>
				</pre>
			),
			[currentLanguage, source],
		)

		useEffect(() => {
			const updateTheme = () => setCodeTheme(getCodeBlockTheme(document.body.className))
			const observer = new MutationObserver(updateTheme)
			const options: MutationObserverInit = {
				attributes: true,
				attributeFilter: ["class", "data-vscode-theme-id", "data-vscode-theme-kind"],
			}

			observer.observe(document.documentElement, options)
			observer.observe(document.body, options)
			return () => observer.disconnect()
		}, [])

		// Syntax highlighting with cached Shiki instance and mounted state management
		useEffect(() => {
			// Set mounted state at the beginning of this effect
			isMountedRef.current = true

			// Create a safe fallback using React elements instead of HTML string
			const fallback = (
				<pre style={{ padding: 0, margin: 0 }}>
					<code className={`hljs language-${currentLanguage || "txt"}`}>{source || ""}</code>
				</pre>
			)

			const highlight = async () => {
				const cached = getCachedHighlight(cacheKey)
				if (cached !== undefined) {
					if (isMountedRef.current) {
						setHighlightedCode(cached)
					}
					return
				}

				// Show plain text if language needs to be loaded.
				if (currentLanguage && !isLanguageLoaded(currentLanguage)) {
					if (isMountedRef.current) {
						setHighlightedCode(fallback)
					}
				}

				const highlighter = await getHighlighter(currentLanguage)
				if (!isMountedRef.current) return

				const hast = await highlighter.codeToHast(source || "", {
					lang: currentLanguage || "txt",
					theme: codeTheme,
					transformers: [
						{
							pre(node) {
								node.properties.style = `padding: 0; margin: 0; background-color: ${CODE_BLOCK_BG_COLOR}; background-image: none;`
								return node
							},
							code(node) {
								// Add hljs classes for consistent styling
								node.properties.class = `hljs language-${currentLanguage}`
								node.properties.style = "background-color: transparent; background-image: none;"
								return node
							},
							line(node) {
								// Preserve existing line handling
								node.properties.class = node.properties.class || ""
								return node
							},
						},
					] as ShikiTransformer[],
				})
				if (!isMountedRef.current) return

				// Convert HAST to React elements using hast-util-to-jsx-runtime
				// This approach eliminates XSS vulnerabilities by avoiding dangerouslySetInnerHTML
				// while maintaining the exact same visual output and syntax highlighting
				try {
					const reactElement = toJsxRuntime(hast, {
						Fragment,
						jsx,
						jsxs,
						// Don't override components - let them render as-is to maintain exact output
					})

					setCachedHighlight(cacheKey, reactElement)
					if (isMountedRef.current) {
						setHighlightedCode(reactElement)
					}
				} catch (error) {
					console.error("[CodeBlock] Error converting HAST to JSX:", error)
					if (isMountedRef.current) {
						setHighlightedCode(fallback)
					}
				}
			}

			highlight().catch((e) => {
				console.error("[CodeBlock] Syntax highlighting error:", e, "\nStack trace:", e.stack)
				if (isMountedRef.current) {
					setHighlightedCode(fallback)
				}
			})

			// Cleanup function - manage mounted state
			return () => {
				isMountedRef.current = false
			}
		}, [source, currentLanguage, collapsedHeight, codeTheme, cacheKey])

		// Check if content height exceeds collapsed height whenever content changes
		useEffect(() => {
			const el = preRef.current ?? codeBlockRef.current

			if (el) {
				const actualHeight = el.scrollHeight
				setShowCollapseButton(actualHeight >= (collapsedHeight || WINDOW_SHADE_SETTINGS.collapsedHeight))
			}
		}, [highlightedCode, source, collapsedHeight])

		// Track text selection state
		const [isSelecting, setIsSelecting] = useState(false)

		useEffect(() => {
			if (!preRef.current) return

			const handleMouseDown = (e: MouseEvent) => {
				// Only trigger if clicking the pre element directly
				if (e.currentTarget === preRef.current) {
					setIsSelecting(true)
				}
			}

			const handleMouseUp = () => {
				setIsSelecting(false)
			}

			const preElement = preRef.current
			preElement.addEventListener("mousedown", handleMouseDown)
			document.addEventListener("mouseup", handleMouseUp)

			return () => {
				preElement.removeEventListener("mousedown", handleMouseDown)
				document.removeEventListener("mouseup", handleMouseUp)
			}
		}, [])

		const handleCopy = useCallback(
			(e: React.MouseEvent) => {
				e.stopPropagation()

				const textToCopy = rawSource !== undefined ? rawSource : source || ""
				if (textToCopy) {
					copyWithFeedback(textToCopy, e)
				}
			},
			[source, rawSource, copyWithFeedback],
		)

		const toggleWindowShade = useCallback(() => {
			setWindowShade((prev) => !prev)
		}, [])

		if (source?.length === 0) {
			return null
		}

		return (
			<CodeBlockContainer ref={codeBlockRef}>
				<MemoizedStyledPre
					preRef={preRef}
					preStyle={preStyle}
					wordWrap={wordWrap}
					windowShade={windowShade}
					collapsedHeight={collapsedHeight}
					highlightedCode={highlightedCode ?? plainFallback}
				/>
				{showCollapseButton && windowShade && (
					<div
						className="pointer-events-none absolute inset-x-0 bottom-0 flex h-12 items-end justify-center pb-1.5"
						style={{
							background: `linear-gradient(to top, ${CODE_BLOCK_BG_COLOR} 25%, transparent 100%)`,
						}}>
						<button
							type="button"
							onClick={toggleWindowShade}
							aria-label={t("chat:codeblock.tooltips.expand")}
							className="pointer-events-auto inline-flex h-6 items-center gap-1 rounded-full border border-vscode-panel-border bg-vscode-editor-background/95 px-2.5 text-[11px] font-medium text-vscode-foreground shadow-sm hover:bg-vscode-list-hoverBackground cursor-pointer">
							<ChevronDown size={13} aria-hidden="true" />
							<span>{t("chat:codeblock.tooltips.expand")}</span>
						</button>
					</div>
				)}
				{!isSelecting && (
					<CodeBlockButtonWrapper style={{ gap: 0 }}>
						{showCollapseButton && (
							<StandardTooltip
								content={t(`chat:codeblock.tooltips.${windowShade ? "expand" : "collapse"}`)}
								side="top">
								<CodeBlockButton
									aria-label={t(`chat:codeblock.tooltips.${windowShade ? "expand" : "collapse"}`)}
									onClick={toggleWindowShade}>
									{windowShade ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
								</CodeBlockButton>
							</StandardTooltip>
						)}
						<StandardTooltip content={t("chat:codeblock.tooltips.copy_code")} side="top">
							<CodeBlockButton aria-label={t("chat:codeblock.tooltips.copy_code")} onClick={handleCopy}>
								{showCopyFeedback ? <Check size={16} /> : <Copy size={16} />}
							</CodeBlockButton>
						</StandardTooltip>
					</CodeBlockButtonWrapper>
				)}
			</CodeBlockContainer>
		)
	},
)

// Memoized content component to prevent unnecessary re-renders of highlighted code
const MemoizedCodeContent = memo(({ children }: { children: React.ReactNode }) => <>{children}</>)

// Memoized StyledPre component
const MemoizedStyledPre = memo(
	({
		preRef,
		preStyle,
		wordWrap,
		windowShade,
		collapsedHeight,
		highlightedCode,
	}: {
		preRef: React.RefObject<HTMLDivElement>
		preStyle?: React.CSSProperties
		wordWrap: boolean
		windowShade: boolean
		collapsedHeight?: number
		highlightedCode: React.ReactNode
	}) => (
		<StyledPre
			ref={preRef}
			preStyle={preStyle}
			wordwrap={wordWrap ? "true" : "false"}
			windowshade={windowShade ? "true" : "false"}
			collapsedHeight={collapsedHeight}>
			<MemoizedCodeContent>{highlightedCode}</MemoizedCodeContent>
		</StyledPre>
	),
)

export default CodeBlock
