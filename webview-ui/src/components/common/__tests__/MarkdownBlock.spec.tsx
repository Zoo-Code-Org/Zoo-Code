import { render, screen } from "@/utils/test-utils"

import { MAX_MARKDOWN_NESTING_DEPTH } from "@/utils/markdown"

import MarkdownBlock from "../MarkdownBlock"

// Deep-nesting helpers for the #2156 crash regression tests.
const nestedQuotes = (depth: number): string => `> ${"> ".repeat(depth - 1)}deep quote`

const nestedListDeep = (depth: number): string =>
	Array.from({ length: depth }, (_, i) => `${" ".repeat(i * 2)}- item ${i}`).join("\n")

function maxNesting(container: HTMLElement, selector: string): number {
	let max = 0
	container.querySelectorAll(selector).forEach((el) => {
		let level = 0
		let current: Element | null = el
		while (current) {
			if (current.matches(selector)) {
				level += 1
			}
			current = current.parentElement
		}
		max = Math.max(max, level)
	})
	return max
}

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		theme: "dark",
	}),
}))

describe("MarkdownBlock", () => {
	it("should correctly handle URLs with trailing punctuation", async () => {
		const markdown = "Check out this link: https://example.com."
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		// Wait for the content to be processed
		await screen.findByText(/Check out this link/, { exact: false })

		// Check for nested links - this should not happen
		const nestedLinks = container.querySelectorAll("a a")
		expect(nestedLinks.length).toBe(0)

		// Should have exactly one link
		const linkElement = screen.getByRole("link")
		expect(linkElement).toHaveAttribute("href", "https://example.com")
		expect(linkElement.textContent).toBe("https://example.com")

		// Check that the period is outside the link
		const paragraph = container.querySelector("p")
		expect(paragraph?.textContent).toBe("Check out this link: https://example.com.")
	}, 10000)

	it("should not strikethrough text wrapped in a single tilde (#154)", async () => {
		const markdown = "1. Lorem ~10 ipsum dolor sit 1~3 amet."
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/Lorem/, { exact: false })

		// Single tildes around numbers must NOT become strikethrough.
		expect(container.querySelectorAll("del").length).toBe(0)
		const listItem = container.querySelector("li")
		expect(listItem?.textContent).toContain("~10")
		expect(listItem?.textContent).toContain("1~3")
	}, 10000)

	it("should still strikethrough text wrapped in double tildes", async () => {
		const markdown = "This is ~~struck~~ text."
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/struck/, { exact: false })

		const del = container.querySelector("del")
		expect(del).not.toBeNull()
		expect(del?.textContent).toBe("struck")
	}, 10000)

	it("should render unordered lists with proper styling", async () => {
		const markdown = `Here are some items:
- First item
- Second item
  - Nested item
  - Another nested item`

		const { container } = render(<MarkdownBlock markdown={markdown} />)

		// Wait for the content to be processed
		await screen.findByText(/Here are some items/, { exact: false })

		// Check that ul elements exist
		const ulElements = container.querySelectorAll("ul")
		expect(ulElements.length).toBeGreaterThan(0)

		// Check that list items exist
		const liElements = container.querySelectorAll("li")
		expect(liElements.length).toBe(4)

		// Verify the text content
		expect(screen.getByText("First item")).toBeInTheDocument()
		expect(screen.getByText("Second item")).toBeInTheDocument()
		expect(screen.getByText("Nested item")).toBeInTheDocument()
		expect(screen.getByText("Another nested item")).toBeInTheDocument()
	})

	it("should render ordered lists with proper styling", async () => {
		const markdown = `And a numbered list:
1. Step one
2. Step two
3. Step three`

		const { container } = render(<MarkdownBlock markdown={markdown} />)

		// Wait for the content to be processed
		await screen.findByText(/And a numbered list/, { exact: false })

		// Check that ol elements exist
		const olElements = container.querySelectorAll("ol")
		expect(olElements.length).toBe(1)

		// Check that list items exist
		const liElements = container.querySelectorAll("li")
		expect(liElements.length).toBe(3)

		// Verify the text content
		expect(screen.getByText("Step one")).toBeInTheDocument()
		expect(screen.getByText("Step two")).toBeInTheDocument()
		expect(screen.getByText("Step three")).toBeInTheDocument()
	})

	it.each([
		["NOTE", "note", "codicon-info"],
		["TIP", "tip", "codicon-lightbulb"],
		["IMPORTANT", "important", "codicon-report"],
		["WARNING", "warning", "codicon-warning"],
		["CAUTION", "caution", "codicon-flame"],
	])(
		"renders a [!%s] GitHub-style alert (#258)",
		async (marker, type, iconClass) => {
			const markdown = `> [!${marker}]\n> Body content here.`
			const { container } = render(<MarkdownBlock markdown={markdown} />)

			await screen.findByText(/Body content here/, { exact: false })

			const alert = container.querySelector(`blockquote[data-alert-type="${type}"]`)
			expect(alert).not.toBeNull()
			expect(alert?.classList.contains("markdown-alert")).toBe(true)
			expect(alert?.classList.contains(`markdown-alert-${type}`)).toBe(true)

			// Distinct icon for the alert type.
			expect(alert?.querySelector(`.${iconClass}`)).not.toBeNull()

			// The raw "[!TYPE]" marker must not leak into the rendered text.
			expect(alert?.textContent).not.toContain(`[!${marker}]`)
			expect(alert?.textContent).toContain("Body content here.")
		},
		10000,
	)

	it("recognizes alert markers case-insensitively", async () => {
		const markdown = `> [!note]\n> lowercase marker`
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/lowercase marker/, { exact: false })

		expect(container.querySelector('blockquote[data-alert-type="note"]')).not.toBeNull()
	}, 10000)

	it("renders alert content with inline markdown (bold, code, links)", async () => {
		const markdown = `> [!WARNING]\n> Be **careful** with \`rm -rf\` and see [docs](https://example.com).`
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/careful/, { exact: false })

		const alert = container.querySelector('blockquote[data-alert-type="warning"]')
		expect(alert).not.toBeNull()
		expect(alert?.querySelector("strong")?.textContent).toBe("careful")
		expect(alert?.querySelector("code")?.textContent).toBe("rm -rf")
		expect(alert?.querySelector("a")).toHaveAttribute("href", "https://example.com")
	}, 10000)

	it("keeps a normal blockquote rendering unchanged", async () => {
		const markdown = `> Just an ordinary quote.\n> Second line.`
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/ordinary quote/, { exact: false })

		const blockquote = container.querySelector("blockquote")
		expect(blockquote).not.toBeNull()
		expect(blockquote?.hasAttribute("data-alert-type")).toBe(false)
		expect(blockquote?.classList.contains("markdown-alert")).toBe(false)
		// No injected alert title/icon for normal blockquotes.
		expect(blockquote?.querySelector(".markdown-alert-title")).toBeNull()
		expect(blockquote?.querySelector(".codicon")).toBeNull()
	}, 10000)

	it("treats an unsupported marker as a normal blockquote", async () => {
		const markdown = `> [!INFO]\n> Not a supported alert type.`
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/Not a supported alert type/, { exact: false })

		const blockquote = container.querySelector("blockquote")
		expect(blockquote?.hasAttribute("data-alert-type")).toBe(false)
		// The raw marker text remains visible since it was not recognized.
		expect(blockquote?.textContent).toContain("[!INFO]")
	}, 10000)

	it("should render nested lists with proper hierarchy", async () => {
		const markdown = `Complex list:
1. First level ordered
   - Second level unordered
   - Another second level
     1. Third level ordered
     2. Another third level
2. Back to first level`

		const { container } = render(<MarkdownBlock markdown={markdown} />)

		// Wait for the content to be processed
		await screen.findByText(/Complex list/, { exact: false })

		// Check nested structure
		const olElements = container.querySelectorAll("ol")
		const ulElements = container.querySelectorAll("ul")

		expect(olElements.length).toBeGreaterThan(0)
		expect(ulElements.length).toBeGreaterThan(0)

		// Verify all text is rendered
		expect(screen.getByText("First level ordered")).toBeInTheDocument()
		expect(screen.getByText("Second level unordered")).toBeInTheDocument()
		expect(screen.getByText("Third level ordered")).toBeInTheDocument()
		expect(screen.getByText("Back to first level")).toBeInTheDocument()
	})

	it("renders a message with extreme blockquote nesting without crashing (#2156)", async () => {
		const markdown = nestedQuotes(5000)
		const { container } = render(<MarkdownBlock markdown={markdown} />)

		await screen.findByText(/deep quote/, { exact: false })

		expect(container.textContent).toContain("deep quote")
	}, 20000)

	it("caps list nesting beyond the render depth limit (#2156)", () => {
		// The crash floor for lists is at or below 1000 levels in node, but a
		// list chain that deep needs a quadratic-size markdown string and takes
		// minutes to parse, so the crash-level regression test uses the cheap
		// blockquote shape above. The cap transform is shape-independent; the
		// unit tests below drive list ASTs past the boundary directly.
		const { container } = render(<MarkdownBlock markdown={nestedListDeep(150)} />)

		expect(container.querySelector("ul")).not.toBeNull()
		expect(maxNesting(container, "ul, ol")).toBeLessThanOrEqual(MAX_MARKDOWN_NESTING_DEPTH + 1)
		expect(container.textContent).toContain("item 149")
	}, 20000)

	it.each([1, 2, 10, 50, 100])("renders blockquote nesting of depth %i unchanged within the cap", (depth) => {
		const { container } = render(<MarkdownBlock markdown={nestedQuotes(depth)} />)
		expect(maxNesting(container, "blockquote")).toBe(depth)
	})

	it.each([101, 150])("caps blockquote nesting at the limit for depth %i input and keeps the tail text", (depth) => {
		const { container } = render(<MarkdownBlock markdown={nestedQuotes(depth)} />)
		const nesting = maxNesting(container, "blockquote")
		expect(nesting).toBeLessThanOrEqual(MAX_MARKDOWN_NESTING_DEPTH + 1)
		expect(nesting).toBeGreaterThanOrEqual(MAX_MARKDOWN_NESTING_DEPTH)
		expect(container.textContent).toContain("deep quote")
	})
})
