import React from "react"

import { fireEvent, render, screen } from "@/utils/test-utils"
import { EXTERNAL_LINKS } from "@/constants/externalLinks"
import { vscode } from "@/utils/vscode"

import Announcement from "../Announcement"

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

vi.mock("@roo/package", () => ({
	Package: {
		version: "3.104.0",
	},
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey, components }: { i18nKey: string; components?: Record<string, React.ReactElement> }) => {
		if (i18nKey === "chat:announcement.support" && components?.githubLink) {
			return React.cloneElement(components.githubLink, undefined, "GitHub")
		}

		return <span>{i18nKey}</span>
	},
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: { version?: string }) => {
			const translations: Record<string, string> = {
				"chat:announcement.release.heading": "What is new in Zoo Code v3.104.0",
				"chat:announcement.release.highlight0":
					"🤖 New models: Add Gemini Helium on the Gemini and Vertex AI providers, DeepSeek V4.1 Flash 1214, and Claude Mythos 5.2 with Qwen4 Max on OpenCode Go.",
				"chat:announcement.release.highlight0Url": "https://docs.zoocode.dev/",
				"chat:announcement.release.highlight1":
					"🧹 Breaking removals: Zoo Code removes the command-line interface, the custom tools experiment, the built-in debug proxy, automatic settings import at startup, and localhost webview hot reload.",
				"chat:announcement.release.highlight2":
					"🛡️ Security and reliability fixes: Marketplace MCP parameters, Git commit search, and Linux text-to-speech now resist injection. Zoo Code preserves interleaved command and MCP output and keeps Databricks endpoints compatible.",
			}

			if (key === "chat:announcement.title") {
				return `Zoo Code ${options?.version ?? ""} Released`
			}

			return translations[key] ?? key
		},
	}),
}))

describe("Announcement", () => {
	it("renders the announcement title and highlights", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		expect(screen.getByText("Zoo Code 3.104.0 Released")).toBeInTheDocument()
		expect(screen.getByText("What is new in Zoo Code v3.104.0")).toBeInTheDocument()
		const modelsHighlight = screen.getAllByRole("listitem")[0]
		expect(modelsHighlight).toHaveTextContent(
			"🤖 New models: Add Gemini Helium on the Gemini and Vertex AI providers, DeepSeek V4.1 Flash 1214, and Claude Mythos 5.2 with Qwen4 Max on OpenCode Go.",
		)
		expect(modelsHighlight).toHaveTextContent("https://docs.zoocode.dev/")
		expect(
			screen.getByText(
				"🧹 Breaking removals: Zoo Code removes the command-line interface, the custom tools experiment, the built-in debug proxy, automatic settings import at startup, and localhost webview hot reload.",
			),
		).toBeInTheDocument()
		expect(
			screen.getByText(
				"🛡️ Security and reliability fixes: Marketplace MCP parameters, Git commit search, and Linux text-to-speech now resist injection. Zoo Code preserves interleaved command and MCP output and keeps Databricks endpoints compatible.",
			),
		).toBeInTheDocument()
	})

	it("renders three release highlight bullets with models first", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		const highlights = screen.getAllByRole("listitem")
		expect(screen.getByRole("list")).toHaveClass("list-none", "p-0")
		expect(highlights).toHaveLength(3)
		expect(highlights[0]).toHaveTextContent(
			"🤖 New models: Add Gemini Helium on the Gemini and Vertex AI providers, DeepSeek V4.1 Flash 1214, and Claude Mythos 5.2 with Qwen4 Max on OpenCode Go.https://docs.zoocode.dev/",
		)
	})

	it("links support users to the Zoo Code GitHub repository", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		expect(screen.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", EXTERNAL_LINKS.GITHUB_REPO)
	})

	it("posts each announcement link to the extension host exactly once", () => {
		render(<Announcement hideAnnouncement={vi.fn()} />)

		fireEvent.click(screen.getByRole("link", { name: "https://docs.zoocode.dev/" }))
		fireEvent.click(screen.getByRole("link", { name: "GitHub" }))
		fireEvent.click(screen.getByRole("link", { name: "X" }))
		fireEvent.click(screen.getByRole("link", { name: "Discord" }))
		fireEvent.click(screen.getByRole("link", { name: "Reddit" }))

		expect(vscode.postMessage).toHaveBeenCalledTimes(5)
		expect(vscode.postMessage).toHaveBeenNthCalledWith(1, {
			type: "openExternal",
			url: "https://docs.zoocode.dev/",
		})
		expect(vscode.postMessage).toHaveBeenNthCalledWith(2, { type: "openExternal", url: EXTERNAL_LINKS.GITHUB_REPO })
		expect(vscode.postMessage).toHaveBeenNthCalledWith(3, { type: "openExternal", url: "https://x.com/ZooCodeDev" })
		expect(vscode.postMessage).toHaveBeenNthCalledWith(4, {
			type: "openExternal",
			url: "https://discord.gg/VxfP4Vx3gX",
		})
		expect(vscode.postMessage).toHaveBeenNthCalledWith(5, {
			type: "openExternal",
			url: "https://www.reddit.com/r/ZooCode/",
		})
	})

	// VS Code's webview bootstrap intercepts clicks on any anchor with an href
	// at the document level and never checks defaultPrevented, so the
	// announcement links must stop propagation to avoid opening twice.
	it("keeps announcement link clicks from reaching the document level", () => {
		const documentClick = vi.fn()
		document.addEventListener("click", documentClick)

		try {
			render(
				<div>
					<a href="#control">control</a>
					<Announcement hideAnnouncement={vi.fn()} />
				</div>,
			)

			fireEvent.click(screen.getByRole("link", { name: "GitHub" }))
			expect(documentClick).not.toHaveBeenCalled()

			fireEvent.click(screen.getByText("control"))
			expect(documentClick).toHaveBeenCalledTimes(1)
		} finally {
			document.removeEventListener("click", documentClick)
		}
	})

	it("hides the announcement when the dialog closes", () => {
		const hideAnnouncement = vi.fn()
		render(<Announcement hideAnnouncement={hideAnnouncement} />)

		fireEvent.keyDown(document.body, { key: "Escape" })

		expect(hideAnnouncement).toHaveBeenCalledTimes(1)
	})
})
