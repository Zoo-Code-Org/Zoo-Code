import { act, fireEvent, render, screen } from "@/utils/test-utils"

import { MarkdownPreviewApp } from "../MarkdownPreviewApp"

const postMessageMock = vi.fn()

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: (...args: unknown[]) => postMessageMock(...args),
	},
}))

vi.mock("@src/i18n/setup", () => ({
	FALLBACK_LANGUAGE: "en",
	loadLanguage: vi.fn().mockResolvedValue(undefined),
	default: {
		language: "en",
		on: vi.fn(),
		off: vi.fn(),
		changeLanguage: vi.fn().mockResolvedValue(undefined),
		getFixedT: () => (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
	},
}))

describe("MarkdownPreviewApp", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("renders markdown content with Copy and Source actions and supports SVG/task-list/images", async () => {
		const markdown = `# Deployment Plan

- [x] Build bundle
- [ ] Run checks

\`\`\`svg
<svg width="20" height="20"><circle cx="10" cy="10" r="8"/></svg>
\`\`\`

![Architecture diagram](https://example.com/diagram.png)
`

		const { container } = render(
			<MarkdownPreviewApp initialData={{ markdown, title: "Deployment Plan", language: "en" }} />,
		)

		expect(screen.getByRole("heading", { name: "Deployment Plan" })).toBeInTheDocument()
		expect(screen.getByText("Build bundle")).toBeInTheDocument()
		expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
		expect(container.querySelector("iframe[sandbox='allow-scripts']")).not.toBeNull()
		expect(screen.getByAltText("Architecture diagram")).toHaveAttribute("src", "https://example.com/diagram.png")

		fireEvent.click(screen.getByTestId("preview-copy-all"))
		expect(postMessageMock).toHaveBeenCalledWith({ type: "copyMarkdownPreview", text: markdown })

		fireEvent.click(screen.getByTestId("preview-open-source"))
		expect(postMessageMock).toHaveBeenCalledWith({
			type: "openMarkdownSource",
			text: markdown,
			values: { title: "Deployment Plan" },
		})

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: { type: "updateMarkdownPreview", markdown: "# Updated Plan", title: "Updated Plan" },
				}),
			)
		})
		expect(screen.getByRole("heading", { name: "Updated Plan" })).toBeInTheDocument()
	})
})
