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

/**
 * Maximum container nesting depth the chat markdown renderer allows.
 * Content below this level is flattened to plain text at the boundary.
 *
 * Real messages nest a handful of levels. The recursive mdast-to-hast walk
 * in react-markdown overflows the JS stack a few thousand levels deep and
 * crashed the whole chat webview (issue #2156), so the cap keeps a wide
 * margin above legitimate content and below the measured crash floor.
 */
export const MAX_MARKDOWN_NESTING_DEPTH = 100

// Parents whose children must stay block nodes. A list is handled apart:
// its children must stay list items.
const BLOCK_PARENTS = new Set(["root", "blockquote", "footnoteDefinition", "listItem"])

// Node types whose children flow inline, so text joins without separators.
const INLINE_PARENTS = new Set([
	"paragraph",
	"heading",
	"emphasis",
	"strong",
	"delete",
	"link",
	"linkReference",
	"image",
	"imageReference",
	"tableCell",
])

function textOf(node: any): string {
	// Iterative on purpose: the subtree under the cap boundary can itself be
	// thousands of levels deep, and a recursive walk would overflow the same
	// stack this cap exists to protect.
	const out: string[] = []
	const stack: any[] = [node]

	while (stack.length > 0) {
		const current = stack.pop()

		if (current === null || current === undefined) {
			continue
		}

		if (typeof current === "string") {
			out.push(current)
			continue
		}

		if (typeof current.value === "string") {
			out.push(current.value)
			continue
		}

		const children = Array.isArray(current.children) ? current.children : []

		if (INLINE_PARENTS.has(current.type)) {
			for (let i = children.length - 1; i >= 0; i--) {
				stack.push(children[i])
			}
			continue
		}

		// Block children join with line breaks.
		for (let i = children.length - 1; i >= 0; i--) {
			stack.push(children[i])
			if (i > 0) {
				stack.push("\n")
			}
		}
	}

	return out.join("")
}

function flattenChild(child: any, parent: any): any {
	const textNode = { type: "text", value: textOf(child) }

	if (parent?.type === "list") {
		// A list keeps list-item children; the flat text rides in one item.
		return { type: "listItem", children: [{ type: "paragraph", children: [textNode] }] }
	}

	if (parent?.type === "table") {
		// A table keeps row children; the flat text rides in one cell.
		return { type: "tableRow", children: [{ type: "tableCell", children: [textNode] }] }
	}

	if (parent?.type === "tableRow") {
		// A row keeps cell children; cells hold inline content.
		return { type: "tableCell", children: [textNode] }
	}

	if (BLOCK_PARENTS.has(parent?.type)) {
		return { type: "paragraph", children: [textNode] }
	}

	return textNode
}

function capTreeDepth(node: any, maxDepth: number, depth = 0): void {
	const children = node?.children

	if (!Array.isArray(children) || children.length === 0) {
		return
	}

	if (depth >= maxDepth) {
		// Keep every parent-child type contract: list items stay list items,
		// block quotes keep block content, inline parents get plain text.
		node.children = children.map((child: any) => flattenChild(child, node))
		return
	}

	for (const child of children) {
		capTreeDepth(child, maxDepth, depth + 1)
	}
}

/**
 * remark plugin that caps the container nesting depth of the markdown AST.
 *
 * react-markdown converts mdast to hast with a recursive walk, so an
 * unbounded chain of nested lists, quotes, or emphasis crashes the webview
 * with "Maximum call stack size exceeded" (issue #2156). Chains deeper than
 * MAX_MARKDOWN_NESTING_DEPTH keep their structure to the cap and their
 * deeper content is flattened to plain text, so the message still renders.
 * Input within the cap passes through untouched.
 *
 * Run this plugin FIRST in remarkPlugins so every later stage - other remark
 * visitors, remark-rehype, React - sees the bounded tree.
 */
export function remarkCapNestingDepth(maxDepth: number = MAX_MARKDOWN_NESTING_DEPTH) {
	return (tree: Parameters<typeof visit>[0]) => {
		capTreeDepth(tree, maxDepth)
	}
}
