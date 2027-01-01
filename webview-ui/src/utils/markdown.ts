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

// Minimal structural mdast shapes for the flattening helpers. The webview
// bundle does not import remark's type packages, so the cap models the node
// family it touches and stays structurally compatible with the parser AST.
interface MdastNode {
	type: string
	value?: string
	alt?: string | null
	identifier?: string
	url?: string
	title?: string | null
	spread?: boolean
	children?: MdastNode[]
}

type MdastTextNode = { type: "text"; value: string }

// Replacement nodes the boundary may emit; each keeps its parent's content
// contract (list items hold blocks, rows hold cells, cells hold inline).
type MdastReplacementNode =
	| MdastTextNode
	| { type: "paragraph"; children: [MdastTextNode] }
	| { type: "tableCell"; children: [MdastTextNode] }
	// The first flat list item may absorb hoisted definitions, so its
	// children stay a general node list; flattenChild still builds the
	// strict paragraph-only shape.
	| { type: "listItem"; children: MdastNode[]; spread?: boolean }
	| { type: "tableRow"; children: [{ type: "tableCell"; children: [MdastTextNode] }] }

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

// Definitions render nothing inline (footnotes render in the footnote
// section), so they never contribute to - or separate - the flat text.
const TEXTLESS_NODES = new Set(["definition", "footnoteDefinition"])

function textOf(node: MdastNode | undefined): string {
	// Iterative on purpose: the subtree under the cap boundary can itself be
	// thousands of levels deep, and a recursive walk would overflow the same
	// stack this cap exists to protect.
	const out: string[] = []
	const stack: (MdastNode | string | undefined)[] = [node]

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

		// A hard line break carries neither value nor children.
		if (current.type === "break") {
			out.push("\n")
			continue
		}

		// Images carry their text alternative in alt, not in value.
		if ((current.type === "image" || current.type === "imageReference") && typeof current.alt === "string") {
			out.push(current.alt)
			continue
		}

		const children = Array.isArray(current.children) ? current.children : []

		if (INLINE_PARENTS.has(current.type)) {
			for (let i = children.length - 1; i >= 0; i--) {
				const child = children[i]
				if (child && !TEXTLESS_NODES.has(child.type)) {
					stack.push(child)
				}
			}
			continue
		}

		// Block children join with line breaks.
		const renderable = children.filter((child) => child && !TEXTLESS_NODES.has(child.type))
		for (let i = renderable.length - 1; i >= 0; i--) {
			const child = renderable[i]
			if (child) {
				stack.push(child)
			}
			if (i > 0) {
				stack.push("\n")
			}
		}
	}

	return out.join("")
}

function flattenChild(child: MdastNode, parent: MdastNode | undefined): MdastReplacementNode {
	const textNode: MdastTextNode = { type: "text", value: textOf(child) }

	if (parent?.type === "list") {
		// A list keeps list-item children; the flat text rides in one item.
		// The source's loose-ness carries over: the converter treats a list
		// as loose when any item is loose.
		return {
			type: "listItem",
			children: [{ type: "paragraph", children: [textNode] }],
			spread: child.spread === true ? true : undefined,
		}
	}

	if (parent?.type === "table") {
		// A table keeps row children; the flat text rides in one cell.
		return { type: "tableRow", children: [{ type: "tableCell", children: [textNode] }] }
	}

	if (parent?.type === "tableRow") {
		// A row keeps cell children; cells hold inline content.
		return { type: "tableCell", children: [textNode] }
	}

	if (BLOCK_PARENTS.has(parent?.type ?? "")) {
		return { type: "paragraph", children: [textNode] }
	}

	return textNode
}

// Definitions may only join a boundary whose content model can hold them.
// List boundaries are handled in the boundary branch itself; inline content
// and tables never hold definitions in a real parse, so those boundaries
// drop nothing that a parser could have produced.
function hoistedDefinitions(definitions: MdastNode[], parentType: string | undefined): MdastNode[] {
	if (definitions.length === 0) {
		return []
	}

	const forbidsDefinitions =
		INLINE_PARENTS.has(parentType ?? "") ||
		parentType === "table" ||
		parentType === "tableRow" ||
		parentType === "tableCell"

	return forbidsDefinitions ? [] : definitions
}

function definitionsOf(node: MdastNode | undefined): MdastNode[] {
	// Definitions apply document-wide, so flattening must not eat them. The
	// walk stays iterative and keeps document order. Footnote definitions
	// come along too, but with their body flattened to one paragraph: the
	// hoisted node must not carry an unbounded subtree back into the tree.
	const found: MdastNode[] = []
	if (!node) {
		return found
	}

	const stack: MdastNode[] = [node]

	while (stack.length > 0) {
		const current = stack.pop()

		if (!current) {
			continue
		}

		if (current.type === "definition") {
			found.push(current)
			continue
		}

		if (current.type === "footnoteDefinition") {
			found.push({
				type: "footnoteDefinition",
				identifier: current.identifier ?? "",
				children: [{ type: "paragraph", children: [{ type: "text", value: textOf(current) }] }],
			})
			const children = Array.isArray(current.children) ? current.children : []
			for (let i = children.length - 1; i >= 0; i--) {
				const child = children[i]
				if (child) {
					stack.push(child)
				}
			}
			continue
		}

		const children = Array.isArray(current.children) ? current.children : []
		for (let i = children.length - 1; i >= 0; i--) {
			const child = children[i]
			if (child) {
				stack.push(child)
			}
		}
	}

	return found
}

function capTreeDepth(node: MdastNode | undefined, maxDepth: number, depth = 0): void {
	const children = node?.children

	if (!node || !Array.isArray(children) || children.length === 0) {
		return
	}

	if (depth >= maxDepth) {
		// Hoist nested definitions before the flatten: the converter
		// collects definitions from the whole tree, and keeping document
		// order preserves first-definition precedence for duplicates.
		const definitions = children.flatMap((child: MdastNode) => definitionsOf(child))
		// Textless children (definitions) are hoisted above, not rendered in
		// place: flattening one would leave an empty paragraph the uncapped
		// tree never rendered.
		const replacements = children
			.filter((child: MdastNode) => !TEXTLESS_NODES.has(child.type))
			.map((child: MdastNode) => flattenChild(child, node))

		if (node.type === "list") {
			// A list boundary absorbs the hoisted definitions into its first
			// replacement item: the converter ignores a definition when
			// rendering but still emits the wrapping li, so a separate item
			// would show an empty bullet.
			const first = replacements[0]
			if (first && first.type === "listItem" && definitions.length > 0) {
				// A flat item whose text is empty (its source held only
				// textless nodes) would render an empty paragraph next to the
				// hoisted definitions; let the definitions carry the item.
				const flat = first.children[0]
				const flatText = flat?.type === "paragraph" ? (flat.children?.[0]?.value ?? "") : undefined
				const flatIsEmpty = first.children.length === 1 && flatText === ""
				replacements[0] = {
					type: "listItem",
					children: flatIsEmpty ? definitions : [...first.children, ...definitions],
					// Paragraph plus definition counts as a loose item; keep
					// the flat item tight unless the source set spread.
					spread: first.spread ?? false,
				}
			}
			node.children = replacements
			return
		}

		// Keep every parent-child type contract: block parents get
		// paragraph > text plus the hoisted definitions, inline parents get
		// plain text.
		const hoisted = hoistedDefinitions(definitions, node.type)
		if (node.type === "listItem" && hoisted.length > 0) {
			// Same looseness rule as the list branch: paragraph plus
			// definition in one item renders loose unless pinned tight. A
			// source-set spread wins.
			node.spread ??= false
		}
		node.children = [...replacements, ...hoisted]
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
