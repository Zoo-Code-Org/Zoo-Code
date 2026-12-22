import { visit } from "unist-util-visit"

/**
 * Counts the number of markdown headings in the given text.
 * Matches headings from level 1 to 6 (e.g. #, ##, ###, etc.).
 * Code fences are stripped before matching to avoid false positives.
 */
export function countMarkdownHeadings(text: string | undefined): number {
	if (!text) return 0

	// Remove fenced code blocks to avoid counting headings inside code
	const withoutCodeBlocks = text.replace(/```[\s\S]*?```/g, "")

	// Up to 3 leading spaces are allowed before the hashes per the markdown spec
	const headingRegex = /^\s{0,3}#{1,6}\s+.+$/gm
	const matches = withoutCodeBlocks.match(headingRegex)
	return matches ? matches.length : 0
}

/**
 * Returns true if the markdown contains at least two headings.
 */
export function hasComplexMarkdown(text: string | undefined): boolean {
	return countMarkdownHeadings(text) >= 2
}

/**
 * GitHub-style Markdown alert types, mapped to their lower-cased identifiers.
 * @see https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts
 */
export const ALERT_TYPES = ["note", "tip", "important", "warning", "caution"] as const

export type AlertType = (typeof ALERT_TYPES)[number]

// Matches a leading alert marker like "[!NOTE]" (case-insensitive) optionally
// followed by trailing whitespace/newline on the first line of a blockquote.
const ALERT_MARKER_REGEX = new RegExp(`^\\[!(${ALERT_TYPES.join("|")})\\][^\\S\\r\\n]*\\r?\\n?`, "i")

/**
 * remark plugin that detects GitHub-style alerts inside blockquotes
 * (e.g. `> [!NOTE]`) and annotates the blockquote node so it can be rendered
 * as a distinct alert block.
 *
 * The marker text is stripped from the rendered content and the recognized
 * alert type is exposed via the `data-alert-type` attribute plus matching
 * `markdown-alert*` class names on the emitted `<blockquote>` element.
 *
 * Blockquotes that do not begin with a supported marker are left untouched, so
 * normal blockquotes continue to render exactly as before.
 */
export function remarkGithubAlerts() {
	return (tree: Parameters<typeof visit>[0]) => {
		visit(tree, "blockquote", annotateAlertBlockquote)
	}
}

function annotateAlertBlockquote(node: any): void {
	const firstChild = node.children?.[0]

	// The marker must live in the first paragraph's first text node.
	if (!firstChild || firstChild.type !== "paragraph") {
		return
	}

	const firstText = firstChild.children?.[0]

	if (!firstText || firstText.type !== "text" || typeof firstText.value !== "string") {
		return
	}

	const match = firstText.value.match(ALERT_MARKER_REGEX)

	if (!match) {
		return
	}

	const alertType = match[1].toLowerCase() as AlertType

	// Strip the marker (and the following newline) from the rendered content.
	firstText.value = firstText.value.slice(match[0].length)

	// Drop the now-empty leading text node so the alert body starts cleanly.
	if (firstText.value === "") {
		firstChild.children.shift()
	}

	// If the paragraph became empty (marker was on its own line with no inline
	// content following it), remove it entirely.
	if (firstChild.children.length === 0) {
		node.children.shift()
	}

	node.data = node.data || {}
	const hProperties = (node.data.hProperties = node.data.hProperties || {})
	hProperties.className = `markdown-alert markdown-alert-${alertType}`
	hProperties["data-alert-type"] = alertType
}

const SAFE_IMAGE_SRC_RE = /^(?:https?:\/\/|data:image\/|\.{0,2}\/|\/)/i

function extractHtmlAttribute(rawTag: string, attr: string): string | undefined {
	const match = rawTag.match(new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))
	return match?.[1] ?? match?.[2] ?? match?.[3]
}

function buildImgMdastNode(rawTag: string) {
	const src = extractHtmlAttribute(rawTag, "src")?.trim()
	if (!src || !SAFE_IMAGE_SRC_RE.test(src)) {
		return undefined
	}
	const alt = extractHtmlAttribute(rawTag, "alt") ?? ""
	const widthRaw = extractHtmlAttribute(rawTag, "width")
	const parsedWidth = widthRaw && /^\d{1,4}$/.test(widthRaw) ? Number(widthRaw) : undefined

	return {
		type: "image",
		url: src,
		alt,
		data: parsedWidth ? { hProperties: { style: `max-width: min(100%, ${parsedWidth}px)` } } : undefined,
	}
}

function buildKbdMdastNode(text: string) {
	return {
		type: "kbdNode",
		data: { hName: "kbd", hProperties: { className: "markdown-kbd" } },
		children: [{ type: "text", value: text }],
	}
}

function transformInlineHtmlNodes(children: any[]): any[] {
	if (!Array.isArray(children) || children.length === 0) return children
	const next: any[] = []
	for (let i = 0; i < children.length; i++) {
		const child = children[i]
		if (child?.type === "html" && typeof child.value === "string") {
			const trimmed = child.value.trim()
			if (/^<img\b/i.test(trimmed)) {
				const imgNode = buildImgMdastNode(trimmed)
				if (imgNode) {
					next.push(imgNode)
					continue
				}
			}
			const fullKbd = trimmed.match(/^<kbd>([\s\S]*?)<\/kbd>$/i)
			if (fullKbd) {
				next.push(buildKbdMdastNode(fullKbd[1]))
				continue
			}
			if (
				/^<kbd>$/i.test(trimmed) &&
				children[i + 1]?.type === "text" &&
				children[i + 2]?.type === "html" &&
				/^<\/kbd>$/i.test(String(children[i + 2].value).trim())
			) {
				next.push(buildKbdMdastNode(String(children[i + 1].value)))
				i += 2
				continue
			}
		}
		if (Array.isArray(child?.children)) {
			child.children = transformInlineHtmlNodes(child.children)
		}
		next.push(child)
	}
	return next
}

function buildDetailsNode(summaryText: string, innerChildren: any[], defaultOpen: boolean) {
	return {
		type: "detailsBlock",
		data: {
			hName: "details",
			hProperties: {
				className: "markdown-details",
				...(defaultOpen ? { open: true } : {}),
			},
		},
		children: [
			{
				type: "summaryBlock",
				data: {
					hName: "summary",
					hProperties: { className: "markdown-details-summary" },
				},
				children: [{ type: "text", value: summaryText || "Details" }],
			},
			{
				type: "detailsBody",
				data: {
					hName: "div",
					hProperties: { className: "markdown-details-body" },
				},
				children: innerChildren,
			},
		],
	}
}

function transformContainerChildren(children: any[]): any[] {
	if (!Array.isArray(children) || children.length === 0) return children
	const next: any[] = []

	for (let i = 0; i < children.length; i++) {
		const node = children[i]

		// Standalone HTML <img ...> block -> clean Markdown image node
		if (node?.type === "html" && typeof node.value === "string") {
			const trimmed = node.value.trim()
			if (/^<img\b/i.test(trimmed) && !/^<details\b/i.test(trimmed)) {
				const imgNode = buildImgMdastNode(trimmed)
				if (imgNode) {
					next.push({ type: "paragraph", children: [imgNode] })
					continue
				}
			}

			// <details>...</details> block (either single HTML node or spanning multiple MDAST siblings)
			if (/^<details\b/i.test(trimmed)) {
				const openMatch = /\bopen\b/i.test(trimmed.split(">")[0] ?? "")
				const singleMatch = trimmed.match(/^<details\b[^>]*>([\s\S]*?)<\/details>$/i)
				if (singleMatch) {
					const innerHtml = singleMatch[1]
					const sumMatch = innerHtml.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)
					const summaryText = sumMatch ? sumMatch[1].replace(/<[^>]+>/g, "").trim() : "Details"
					const rest = (sumMatch ? innerHtml.replace(sumMatch[0], "") : innerHtml).trim()
					const bodyNodes: any[] = []
					const imgOnly = rest.match(/<img\b[^>]*>/gi)
					if (imgOnly && rest.replace(/<img\b[^>]*>/gi, "").trim() === "") {
						for (const tag of imgOnly) {
							const imgNode = buildImgMdastNode(tag)
							if (imgNode) bodyNodes.push({ type: "paragraph", children: [imgNode] })
						}
					} else if (rest) {
						bodyNodes.push({
							type: "paragraph",
							children: [{ type: "text", value: rest.replace(/<[^>]+>/g, "") }],
						})
					}
					next.push(buildDetailsNode(summaryText, bodyNodes, openMatch))
					continue
				}

				// Multi-node details block separated by blank lines
				let closeIdx = -1
				for (let j = i + 1; j < children.length; j++) {
					if (children[j]?.type === "html" && /<\/details>\s*$/i.test(String(children[j].value))) {
						closeIdx = j
						break
					}
				}
				if (closeIdx !== -1) {
					let summaryText = "Details"
					const openSummary = trimmed.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)
					let bodyStart = i + 1
					if (openSummary) {
						summaryText = openSummary[1].replace(/<[^>]+>/g, "").trim() || "Details"
					} else if (
						children[bodyStart]?.type === "html" &&
						/<summary[^>]*>([\s\S]*?)<\/summary>/i.test(String(children[bodyStart].value))
					) {
						const m = String(children[bodyStart].value).match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)
						summaryText = m?.[1]?.replace(/<[^>]+>/g, "").trim() || "Details"
						bodyStart++
					}
					const bodySlice = transformContainerChildren(children.slice(bodyStart, closeIdx))
					next.push(buildDetailsNode(summaryText, bodySlice, openMatch))
					i = closeIdx
					continue
				}
			}
		}

		if (Array.isArray(node?.children)) {
			if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
				node.children = transformInlineHtmlNodes(node.children)
			} else {
				node.children = transformContainerChildren(node.children)
			}
		}
		next.push(node)
	}

	return next
}

/**
 * remark plugin converting safe `<details><summary>`, `<img ...>`, and `<kbd>`
 * HTML tags directly into MDAST/HAST nodes without enabling arbitrary raw HTML.
 */
export function remarkAgyMarkdown() {
	return (tree: any) => {
		if (Array.isArray(tree?.children)) {
			tree.children = transformContainerChildren(tree.children)
		}
	}
}
