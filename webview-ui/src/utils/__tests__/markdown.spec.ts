import { describe, expect, it } from "vitest"

import {
	ALERT_TYPES,
	MAX_MARKDOWN_NESTING_DEPTH,
	countMarkdownHeadings,
	hasComplexMarkdown,
	remarkCapNestingDepth,
	remarkGithubAlerts,
} from "../markdown"

// Structural mdast shapes for the builders. Cell children are inline-only,
// so an invalid fixture (a paragraph inside a table cell) fails the type
// check instead of hiding inside `any`.
interface MdastNode {
	type: string
	value?: string
	alt?: string | null
	url?: string
	identifier?: string
	referenceType?: "shortcut" | "collapsed" | "full"
	title?: string | null
	data?: { hProperties?: Record<string, string | undefined> }
	children?: MdastNode[]
}

type TextNode = { type: "text"; value: string }

type InlineNode =
	| TextNode
	| { type: "inlineCode"; value: string }
	| { type: "break" }
	| { type: "image"; url: string; alt: string | null; title?: string | null }
	| {
			type: "imageReference"
			identifier: string
			alt: string | null
			referenceType: "shortcut" | "collapsed" | "full"
			label?: string | null
	  }
	| { type: "link"; url: string; title?: string | null; children: InlineNode[] }
	| {
			type: "linkReference"
			identifier: string
			referenceType: "shortcut" | "collapsed" | "full"
			label?: string | null
			children: InlineNode[]
	  }
	| { type: "footnoteReference"; identifier: string; label?: string | null }
	| { type: "emphasis"; children: InlineNode[] }
	| { type: "strong"; children: InlineNode[] }
	| { type: "delete"; children: InlineNode[] }

type ListItemNode = { type: "listItem"; spread?: boolean; children: BlockNode[] }
type TableRowNode = { type: "tableRow"; children: TableCellNode[] }
type TableCellNode = { type: "tableCell"; children: InlineNode[] }

type BlockNode =
	| { type: "paragraph"; children: InlineNode[] }
	| { type: "blockquote"; children: BlockNode[] }
	| ListItemNode
	| { type: "list"; spread?: boolean; children: ListItemNode[] }
	| { type: "table"; children: TableRowNode[] }
	| TableRowNode
	| TableCellNode
	| { type: "definition"; identifier: string; url: string; title?: string | null }
	| { type: "footnoteDefinition"; identifier: string; children: BlockNode[] }

type RootNode = { type: "root"; children: BlockNode[] }

// Minimal mdast builders so we can exercise the plugins without a full parser.
const text = (value: string): TextNode => ({ type: "text", value })
const paragraph = (...children: InlineNode[]): BlockNode => ({ type: "paragraph", children })
const blockquote = (...children: BlockNode[]): BlockNode => ({ type: "blockquote", children })
const root = (...children: BlockNode[]): RootNode => ({ type: "root", children })

// Typed accessors keep deep assertions narrowable without `any`.
const firstChild = (node?: MdastNode): MdastNode | undefined => node?.children?.[0]
const textValue = (node?: MdastNode): string => (node?.type === "text" ? (node.value ?? "") : "")

// Collect definition and footnoteDefinition nodes in document order
// (iterative, like the plugin).
const definitionsOf = (node: MdastNode): MdastNode[] => {
	const found: MdastNode[] = []
	const stack: MdastNode[] = [node]
	while (stack.length > 0) {
		const current = stack.pop()
		if (!current) continue
		if (current.type === "definition" || current.type === "footnoteDefinition") {
			found.push(current)
			continue
		}
		const children = current.children ?? []
		for (let i = children.length - 1; i >= 0; i--) {
			stack.push(children[i])
		}
	}
	return found
}

const transform = (tree: RootNode) => {
	remarkGithubAlerts()(tree)
	return tree
}

describe("markdown heading helpers", () => {
	it("returns 0 for empty or undefined", () => {
		expect(countMarkdownHeadings(undefined)).toBe(0)
		expect(countMarkdownHeadings("")).toBe(0)
	})

	it("counts single and multiple headings", () => {
		expect(countMarkdownHeadings("# One")).toBe(1)
		expect(countMarkdownHeadings("# One\nContent")).toBe(1)
		expect(countMarkdownHeadings("# One\n## Two")).toBe(2)
		expect(countMarkdownHeadings("# One\n## Two\n### Three")).toBe(3)
	})

	it("handles all heading levels", () => {
		const md = `# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6`
		expect(countMarkdownHeadings(md)).toBe(6)
	})

	it("ignores headings inside code fences", () => {
		const md = "# real\n```\n# not a heading\n```\n## real"
		expect(countMarkdownHeadings(md)).toBe(2)
	})

	it("hasComplexMarkdown requires at least two headings", () => {
		expect(hasComplexMarkdown("# One")).toBe(false)
		expect(hasComplexMarkdown("# One\n## Two")).toBe(true)
	})
})

describe("remarkGithubAlerts", () => {
	it.each(ALERT_TYPES)("annotates a [!%s] alert blockquote", (type) => {
		const upper = type.toUpperCase()
		const tree = root(blockquote(paragraph(text(`[!${upper}]\nBody text`))))

		transform(tree)

		const bq = firstChild(tree)
		expect(bq?.data?.hProperties?.["data-alert-type"]).toBe(type)
		expect(bq?.data?.hProperties?.className).toBe(`markdown-alert markdown-alert-${type}`)

		// Marker is stripped from the rendered content.
		expect(textValue(firstChild(firstChild(bq)))).toBe("Body text")
	})

	it("recognizes markers case-insensitively", () => {
		const tree = root(blockquote(paragraph(text("[!Note]\nhi"))))

		transform(tree)

		const bq = firstChild(tree)
		expect(bq?.data?.hProperties?.["data-alert-type"]).toBe("note")
		expect(textValue(firstChild(firstChild(bq)))).toBe("hi")
	})

	it("removes the marker paragraph when it has no following inline content", () => {
		// `> [!NOTE]` on its own line followed by a separate paragraph.
		const tree = root(blockquote(paragraph(text("[!NOTE]\n")), paragraph(text("Body on next line"))))

		transform(tree)

		const bq = firstChild(tree)
		expect(bq?.data?.hProperties?.["data-alert-type"]).toBe("note")
		// The emptied marker paragraph is dropped; body paragraph remains.
		expect(bq?.children).toHaveLength(1)
		expect(textValue(firstChild(firstChild(bq)))).toBe("Body on next line")
	})

	it("leaves a normal blockquote untouched", () => {
		const tree = root(blockquote(paragraph(text("Just a quote, not an alert."))))

		transform(tree)

		const bq = firstChild(tree)
		expect(bq?.data).toBeUndefined()
		expect(textValue(firstChild(firstChild(bq)))).toBe("Just a quote, not an alert.")
	})

	it("ignores unsupported markers and renders them as normal blockquotes", () => {
		const tree = root(blockquote(paragraph(text("[!INFO]\nNot a real alert type"))))

		transform(tree)

		const bq = firstChild(tree)
		expect(bq?.data).toBeUndefined()
		expect(textValue(firstChild(firstChild(bq)))).toBe("[!INFO]\nNot a real alert type")
	})

	it("does not treat a marker in the middle of text as an alert", () => {
		const tree = root(blockquote(paragraph(text("Some text [!NOTE] still a quote"))))

		transform(tree)

		expect(firstChild(tree)?.data).toBeUndefined()
	})

	it("annotates nested alert blockquotes", () => {
		const tree = root(blockquote(blockquote(paragraph(text("[!TIP]\nnested")))))

		transform(tree)

		const inner = firstChild(firstChild(tree))
		expect(inner?.data?.hProperties?.["data-alert-type"]).toBe("tip")
	})
})

describe("remarkCapNestingDepth", () => {
	const emphasis = (children: InlineNode[]): InlineNode => ({ type: "emphasis", children })
	const strong = (children: InlineNode[]): InlineNode => ({ type: "strong", children })
	const list = (children: ListItemNode[]): BlockNode => ({ type: "list", children })
	const listItem = (children: BlockNode[]): ListItemNode => ({ type: "listItem", children })
	const table = (children: TableRowNode[]): BlockNode => ({ type: "table", children })
	const tableRow = (children: TableCellNode[]): TableRowNode => ({ type: "tableRow", children })
	const tableCell = (...children: InlineNode[]): TableCellNode => ({ type: "tableCell", children })
	const image = (alt: string, url: string): InlineNode => ({ type: "image", url, alt })
	const imageReference = (alt: string, identifier: string): InlineNode => ({
		type: "imageReference",
		identifier,
		alt,
		referenceType: "full",
	})
	const linkReference = (identifier: string, label: string): InlineNode => ({
		type: "linkReference",
		identifier,
		referenceType: "full",
		children: [text(label)],
	})
	const definition = (identifier: string, url: string): BlockNode => ({ type: "definition", identifier, url })

	const depthOf = (node: MdastNode): number =>
		Array.isArray(node.children) && node.children.length > 0 ? 1 + Math.max(...node.children.map(depthOf)) : 0

	const deepChain = (
		wraps: number,
		wrap: (child: BlockNode) => BlockNode = (child) => blockquote(child),
		leaf: BlockNode = paragraph(text("deep quote")),
	): RootNode => {
		let node: BlockNode = leaf
		for (let i = 0; i < wraps; i++) {
			node = wrap(node)
		}
		return root(node)
	}

	it("keeps a chain within the cap unchanged", () => {
		const tree = deepChain(MAX_MARKDOWN_NESTING_DEPTH)
		const before = structuredClone(tree)

		remarkCapNestingDepth()(tree)

		// Structural identity, not just depth identity.
		expect(tree).toStrictEqual(before)
		expect(depthOf(tree)).toBe(depthOf(before))
	})

	it("flattens a chain beyond the cap and keeps the tail text", () => {
		const tree = deepChain(300)
		const before = depthOf(tree)

		remarkCapNestingDepth()(tree)

		expect(depthOf(tree)).toBeLessThan(before)
		expect(depthOf(tree)).toBeLessThanOrEqual(MAX_MARKDOWN_NESTING_DEPTH + 2)
		expect(JSON.stringify(tree)).toContain("deep quote")
	})

	it("keeps list children as list items at the boundary", () => {
		const tree = deepChain(150, (child) => list([listItem([child])]))

		remarkCapNestingDepth()(tree)

		const listsKeepItems = (node: MdastNode): boolean => {
			if (node.type === "list" && !node.children?.every((c) => c.type === "listItem")) {
				return false
			}
			return (node.children ?? []).every((c) => listsKeepItems(c))
		}
		expect(listsKeepItems(tree)).toBe(true)
		expect(JSON.stringify(tree)).toContain("deep quote")
	})

	it("flattens through the list branch when the boundary lands on a list", () => {
		// 99 blockquotes wrap a list, so the cap boundary hits the list itself
		// (its listItem child is beyond the cap) and exercises the list branch.
		const tree = deepChain(99, (child) => blockquote(child), list([listItem([paragraph(text("deep quote"))])]))

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryList = cur
		expect(boundaryList?.type).toBe("list")
		const item = firstChild(boundaryList)
		expect(item?.type).toBe("listItem")
		const inner = firstChild(item)
		expect(inner?.type).toBe("paragraph")
		expect(textValue(firstChild(inner))).toBe("deep quote")
		// The boundary list retains its wrappers: listItem -> paragraph -> text
		// reaches real AST depth 103 (Cap + 3), the modeled sink budget.
		expect(depthOf(tree)).toBe(103)
	})

	it("keeps table children as rows and cells at the boundary", () => {
		let node: BlockNode = table([tableRow([tableCell(text("deep quote"))])])
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryTable = cur
		expect(boundaryTable?.type).toBe("table")
		const row = firstChild(boundaryTable)
		expect(row?.type).toBe("tableRow")
		const cell = firstChild(row)
		expect(cell?.type).toBe("tableCell")
		expect(textValue(firstChild(cell))).toBe("deep quote")
	})

	it("flattens inline parents to a plain text node at the boundary", () => {
		// Inline content with text before and after a nested formatting node:
		// the exact flatten joins inline children without added newlines, so
		// removing INLINE_PARENTS (block-style joins) fails this assertion.
		const leaf = emphasis([text("before"), strong([text("mid")]), text("after")])
		let node: InlineNode = leaf
		for (let i = 0; i < 199; i++) {
			node = emphasis([node])
		}
		const tree = root(paragraph(node))

		remarkCapNestingDepth()(tree)

		// Walk to the deepest node that still holds children: the emphasis at
		// the cap boundary. Its content must be one plain text node.
		let deepest: MdastNode | undefined = firstChild(tree)
		while (firstChild(deepest)?.children?.length) {
			deepest = firstChild(deepest)
		}
		expect(deepest?.type).toBe("emphasis")
		const flat = firstChild(deepest)
		expect(flat?.type).toBe("text")
		expect(textValue(flat)).toBe("beforemidafter")
	})

	it("keeps hard line breaks in the flattened tail", () => {
		// 100 blockquotes wrap a paragraph whose text is split by a hard
		// break; the flattened text must keep the break, not drop it.
		const tree = deepChain(
			100,
			(child) => blockquote(child),
			paragraph(text("foo"), { type: "break" }, text("bar")),
		)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundary = cur
		expect(boundary?.type).toBe("blockquote")
		const inner = firstChild(boundary)
		expect(inner?.type).toBe("paragraph")
		expect(textValue(firstChild(inner))).toBe("foo\nbar")
	})

	it.each([
		["image", (alt: string) => image(alt, "image.png")],
		["imageReference", (alt: string) => imageReference(alt, "diagram")],
	] as const)("keeps %s alt text in the flattened tail", (_type, makeNode) => {
		const tree = deepChain(100, (child) => blockquote(child), paragraph(makeNode("diagram description")))

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundary = cur
		expect(boundary?.type).toBe("blockquote")
		const inner = firstChild(boundary)
		expect(inner?.type).toBe("paragraph")
		expect(textValue(firstChild(inner))).toBe("diagram description")
	})

	it("keeps link definitions that the flattened subtree owns", () => {
		// The root-level reference resolves through a definition that sits
		// 100 quotes deep; flattening must hoist the definition, not eat it.
		let node: BlockNode = definition("ref", "/guide")
		for (let i = 0; i < 100; i++) {
			node = blockquote(node)
		}
		const tree = root(paragraph(linkReference("ref", "guide")), node)

		remarkCapNestingDepth()(tree)

		const urls = definitionsOf(tree).map((d) => d.url)
		expect(urls).toStrictEqual(["/guide"])
	})

	it("keeps list children as list items when hoisting definitions at a list boundary", () => {
		// A definition inside a list boundary must ride INSIDE the existing
		// flat list item: a separate item-only definition would render an
		// empty bullet. 99 quotes put the list itself at the cap boundary.
		let node: BlockNode = list([listItem([paragraph(text("deep quote")), definition("ref", "/guide")])])
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryList = cur
		expect(boundaryList?.type).toBe("list")
		// Exactly ONE list item: no extra bullet for the definition.
		expect(boundaryList?.children).toHaveLength(1)
		const item = firstChild(boundaryList)
		expect(item?.type).toBe("listItem")
		expect(item?.children?.map((c) => c.type)).toStrictEqual(["paragraph", "definition"])
		expect((item as { spread?: boolean }).spread).toBe(false)
		const listsKeepItems = (n: MdastNode): boolean => {
			if (n.type === "list" && !n.children?.every((c) => c.type === "listItem")) {
				return false
			}
			return (n.children ?? []).every((c) => listsKeepItems(c))
		}
		expect(listsKeepItems(tree)).toBe(true)
		expect(definitionsOf(tree).map((d) => d.url)).toStrictEqual(["/guide"])
		expect(textValue(firstChild(firstChild(item)))).toBe("deep quote")
	})

	it("leaves no empty paragraph where a boundary child was a definition", () => {
		// A definition as a direct boundary child is hoisted, not flattened
		// in place: the boundary keeps only the hoisted node, matching what
		// the uncapped converter renders (nothing).
		let node: BlockNode = definition("ref", "/guide")
		for (let i = 0; i < 100; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		expect(cur?.children?.map((c) => c.type)).toStrictEqual(["definition"])
		expect(definitionsOf(tree).map((d) => d.url)).toStrictEqual(["/guide"])
	})

	it("keeps a source-set spread on an absorbed boundary list item", () => {
		// A loose source item (two paragraphs split by a blank line plus a
		// definition) stays loose: the absorbed definition must not flip a
		// source-set spread to false, which would tighten the whole list.
		const itemA = {
			type: "listItem",
			spread: true,
			children: [paragraph(text("first"), { type: "break" }, text("second")), definition("ref", "/guide")],
		} as ListItemNode
		let node: BlockNode = { type: "list", spread: true, children: [itemA, listItem([paragraph(text("sibling"))])] }
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryList = cur
		expect(boundaryList?.type).toBe("list")
		// The list keeps its two items: no extra bullet for the definition.
		expect(boundaryList?.children).toHaveLength(2)
		// The source item stays spread and the list stays loose.
		expect((boundaryList as { spread?: boolean }).spread).toBe(true)
		const first = firstChild(boundaryList)
		expect((first as { spread?: boolean }).spread).toBe(true)
		expect(first?.children?.map((c) => c.type)).toStrictEqual(["paragraph", "definition"])
	})

	it("pins a listItem at the cap boundary loose when the source set spread", () => {
		// The listItem itself at depth 100 keeps its source-set spread even
		// after a definition joins its children.
		let node: BlockNode = {
			type: "listItem",
			spread: true,
			children: [paragraph(text("first"), { type: "break" }, text("second")), definition("ref", "/guide")],
		}
		// 99 quotes put the listItem itself at the cap boundary (depth 100).
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryItem = cur
		expect(boundaryItem?.type).toBe("listItem")
		expect((boundaryItem as { spread?: boolean }).spread).toBe(true)
		expect(boundaryItem?.children?.map((c) => c.type)).toStrictEqual(["paragraph", "definition"])
	})

	it("flattens through the row branch when the boundary lands on a table row", () => {
		// 98 quotes + table put the table row itself at the cap boundary
		// (depth 100): its cell flattens through the row branch and stays a
		// cell holding the flat text.
		let node: BlockNode = table([tableRow([tableCell(text("deep quote"))])])
		for (let i = 0; i < 98; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryRow = cur
		expect(boundaryRow?.type).toBe("tableRow")
		const cell = firstChild(boundaryRow)
		expect(cell?.type).toBe("tableCell")
		expect(textValue(firstChild(cell))).toBe("deep quote")
	})

	it("pins a boundary list item holding an absorbed footnote definition tight", () => {
		// 98 quotes + list + listItem put the listItem itself at the cap
		// boundary (depth 100); the hoisted footnote rides inside it and the
		// item must stay tight so the layout does not shift.
		let node: BlockNode = list([
			listItem([
				paragraph(text("deep quote")),
				{ type: "footnoteDefinition", identifier: "n", children: [paragraph(text("note body"))] },
			]),
		])
		for (let i = 0; i < 98; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		const boundaryItem = cur
		expect(boundaryItem?.type).toBe("listItem")
		expect(boundaryItem?.children?.map((c) => c.type)).toStrictEqual(["paragraph", "footnoteDefinition"])
		expect((boundaryItem as { spread?: boolean }).spread).toBe(false)
		const footnotes = definitionsOf(tree).filter((d) => d.type === "footnoteDefinition")
		expect(footnotes.map((f) => f.identifier)).toStrictEqual(["n"])
	})

	it("absorbs a footnote definition into a boundary list item at real depth 104", () => {
		// list(100) -> listItem(101) -> footnoteDefinition(102) ->
		// paragraph(103) -> text(104): the modeled Cap + 4 sink budget.
		let node: BlockNode = list([
			listItem([{ type: "footnoteDefinition", identifier: "n", children: [paragraph(text("note body"))] }]),
		])
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: MdastNode | undefined = tree
		for (let i = 0; i < 100; i++) {
			cur = firstChild(cur)
		}
		expect(cur?.type).toBe("list")
		expect(cur?.children).toHaveLength(1)
		const absorbedItem = firstChild(cur)
		// The absorbed footnote's source item held only textless content, so
		// no empty paragraph rides next to it: the item carries just the
		// footnote definition.
		expect(absorbedItem?.children?.map((c) => c.type)).toStrictEqual(["footnoteDefinition"])
		expect(depthOf(tree)).toBe(104)
	})

	it("keeps footnote definitions from the flattened subtree with a bounded body", () => {
		// A root-level footnote reference must keep its footer entry even
		// when the definition sits 100 quotes deep; the hoisted entry's body
		// is flattened to one paragraph so the cap still holds.
		const footnoteReference = (identifier: string): InlineNode => ({ type: "footnoteReference", identifier })
		let node: BlockNode = { type: "footnoteDefinition", identifier: "n", children: [paragraph(text("note body"))] }
		for (let i = 0; i < 100; i++) {
			node = blockquote(node)
		}
		const tree = root(paragraph(text("call"), footnoteReference("n")), node)

		remarkCapNestingDepth()(tree)

		const footnotes = definitionsOf(tree).filter((d) => d.type === "footnoteDefinition")
		expect(footnotes.map((f) => f.identifier)).toStrictEqual(["n"])
		// The body is bounded: one paragraph holding the flat text.
		expect(footnotes[0]?.children?.map((c) => c.type)).toStrictEqual(["paragraph"])
		expect(textValue(firstChild(firstChild(footnotes[0])))).toBe("note body")
	})

	it("keeps first-definition precedence across the flattened subtree", () => {
		let deep: BlockNode = definition("ref", "/deep-first")
		for (let i = 0; i < 100; i++) {
			deep = blockquote(deep)
		}
		const tree = root(deep, paragraph(linkReference("ref", "guide")), definition("ref", "/shallow-second"))

		remarkCapNestingDepth()(tree)

		// Both definitions survive, in document order, so the converter's
		// first-definition precedence still picks the deep one.
		const urls = definitionsOf(tree).map((d) => d.url)
		expect(urls).toStrictEqual(["/deep-first", "/shallow-second"])
	})
})
