import { describe, expect, it } from "vitest"

import {
	ALERT_TYPES,
	MAX_MARKDOWN_NESTING_DEPTH,
	countMarkdownHeadings,
	hasComplexMarkdown,
	remarkCapNestingDepth,
	remarkGithubAlerts,
} from "../markdown"

// Minimal mdast builders so we can exercise the plugin without a full parser.
const text = (value: string) => ({ type: "text", value })
const paragraph = (...children: any[]) => ({ type: "paragraph", children })
const blockquote = (...children: any[]) => ({ type: "blockquote", children })
const root = (...children: any[]) => ({ type: "root", children })

const transform = (tree: any) => {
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

		const bq = tree.children[0]
		expect(bq.data.hProperties["data-alert-type"]).toBe(type)
		expect(bq.data.hProperties.className).toBe(`markdown-alert markdown-alert-${type}`)

		// Marker is stripped from the rendered content.
		expect(bq.children[0].children[0].value).toBe("Body text")
	})

	it("recognizes markers case-insensitively", () => {
		const tree = root(blockquote(paragraph(text("[!Note]\nhi"))))

		transform(tree)

		expect(tree.children[0].data.hProperties["data-alert-type"]).toBe("note")
		expect(tree.children[0].children[0].children[0].value).toBe("hi")
	})

	it("removes the marker paragraph when it has no following inline content", () => {
		// `> [!NOTE]` on its own line followed by a separate paragraph.
		const tree = root(blockquote(paragraph(text("[!NOTE]\n")), paragraph(text("Body on next line"))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data.hProperties["data-alert-type"]).toBe("note")
		// The emptied marker paragraph is dropped; body paragraph remains.
		expect(bq.children).toHaveLength(1)
		expect(bq.children[0].children[0].value).toBe("Body on next line")
	})

	it("leaves a normal blockquote untouched", () => {
		const tree = root(blockquote(paragraph(text("Just a quote, not an alert."))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data).toBeUndefined()
		expect(bq.children[0].children[0].value).toBe("Just a quote, not an alert.")
	})

	it("ignores unsupported markers and renders them as normal blockquotes", () => {
		const tree = root(blockquote(paragraph(text("[!INFO]\nNot a real alert type"))))

		transform(tree)

		const bq = tree.children[0]
		expect(bq.data).toBeUndefined()
		expect(bq.children[0].children[0].value).toBe("[!INFO]\nNot a real alert type")
	})

	it("does not treat a marker in the middle of text as an alert", () => {
		const tree = root(blockquote(paragraph(text("Some text [!NOTE] still a quote"))))

		transform(tree)

		expect(tree.children[0].data).toBeUndefined()
	})

	it("annotates nested alert blockquotes", () => {
		const tree = root(blockquote(blockquote(paragraph(text("[!TIP]\nnested")))))

		transform(tree)

		const inner = tree.children[0].children[0]
		expect(inner.data.hProperties["data-alert-type"]).toBe("tip")
	})
})

describe("remarkCapNestingDepth", () => {
	const emphasis = (children: any[]) => ({ type: "emphasis", children })
	const list = (children: any[]) => ({ type: "list", children })
	const listItem = (children: any[]) => ({ type: "listItem", children })
	const table = (children: any[]) => ({ type: "table", children })

	const depthOf = (node: any): number =>
		Array.isArray(node?.children) && node.children.length > 0 ? 1 + Math.max(...node.children.map(depthOf)) : 0

	const deepChain = (depth: number, wrap: (child: any) => any = (child) => blockquote(child)) => {
		let node: any = paragraph(text("deep quote"))
		for (let i = 0; i < depth; i++) {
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

		const listsKeepItems = (node: any): boolean => {
			if (node?.type === "list" && !node.children.every((c: any) => c.type === "listItem")) {
				return false
			}
			return (node?.children ?? []).every((c: any) => listsKeepItems(c))
		}
		expect(listsKeepItems(tree)).toBe(true)
		expect(JSON.stringify(tree)).toContain("deep quote")
	})

	it("flattens through the list branch when the boundary lands on a list", () => {
		// 99 blockquotes wrap a list, so the cap boundary hits the list itself
		// (its listItem child is beyond the cap) and exercises the list branch.
		let node: any = list([listItem([paragraph(text("deep quote"))])])
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: any = tree
		for (let i = 0; i < 100; i++) {
			cur = cur.children[0]
		}
		const boundaryList = cur
		expect(boundaryList.type).toBe("list")
		expect(boundaryList.children[0].type).toBe("listItem")
		expect(boundaryList.children[0].children[0].type).toBe("paragraph")
		expect(boundaryList.children[0].children[0].children[0].value).toBe("deep quote")
	})

	it("keeps table children as rows and cells at the boundary", () => {
		const tableRow = (children: any[]) => ({ type: "tableRow", children })
		const tableCell = (children: any[]) => ({ type: "tableCell", children })
		let node: any = table([tableRow([tableCell([paragraph(text("deep quote"))])])])
		for (let i = 0; i < 99; i++) {
			node = blockquote(node)
		}
		const tree = root(node)

		remarkCapNestingDepth()(tree)

		let cur: any = tree
		for (let i = 0; i < 100; i++) {
			cur = cur.children[0]
		}
		const boundaryTable = cur
		expect(boundaryTable.type).toBe("table")
		expect(boundaryTable.children[0].type).toBe("tableRow")
		expect(boundaryTable.children[0].children[0].type).toBe("tableCell")
		expect(boundaryTable.children[0].children[0].children[0].value).toBe("deep quote")
	})

	it("flattens inline parents to a plain text node at the boundary", () => {
		const tree = deepChain(200, (child) => emphasis([child]))

		remarkCapNestingDepth()(tree)

		// Walk to the deepest node that still holds children: the emphasis at
		// the cap boundary. Its content must be one plain text node.
		let deepest: any = tree.children[0]
		while (Array.isArray(deepest?.children) && deepest.children[0]?.children?.length) {
			deepest = deepest.children[0]
		}
		expect(deepest.type).toBe("emphasis")
		expect(deepest.children[0].type).toBe("text")
		expect(deepest.children[0].value).toBe("deep quote")
	})
})
