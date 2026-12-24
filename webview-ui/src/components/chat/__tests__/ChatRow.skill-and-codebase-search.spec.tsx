import React from "react"
import { renderWithExtensionState, screen } from "@/utils/test-utils"
import { ChatRowContent } from "../ChatRow"
// Narrow test: markdown content is not asserted, so MarkdownBlock's heavy
// pipeline (react-markdown, katex, shiki, mermaid) is stubbed with a
// plain-text stand-in. Full rendering tests live in ChatView.spec.tsx.
vi.mock("../../common/MarkdownBlock", () => ({
	default: ({ markdown }: { markdown?: string }) => <div data-testid="stub-markdown">{markdown}</div>,
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => {
			const translations: Record<string, string> = {
				"chat:skill.wantsToLoad": "Roo wants to load a skill",
				"chat:arguments": "Arguments",
				"chat:codebaseSearch.displayError": "Error displaying search results.",
			}
			return translations[key] ?? key
		},
	}),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeBadge: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}))

vi.mock("@src/components/common/CodeBlock", () => ({
	default: () => null,
}))

vi.mock("../../common/CodeAccordion", () => ({
	default: ({ code }: { code?: string }) => <div>{code}</div>,
}))

type ChatRowMessage = React.ComponentProps<typeof ChatRowContent>["message"]

const renderChatRow = (message: ChatRowMessage, isExpanded = false) =>
	renderWithExtensionState(
		<ChatRowContent
			message={message}
			isExpanded={isExpanded}
			isLast={false}
			isStreaming={false}
			onToggleExpand={() => {}}
			onSuggestionClick={() => {}}
			onBatchFileResponse={() => {}}
			onFollowUpUnmount={() => {}}
			isFollowUpAnswered={false}
		/>,
	)

describe("ChatRow - skill and codebase search", () => {
	it("does not parse plain chat text as tool JSON", () => {
		const parseError = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			renderChatRow({ type: "say", say: "text", ts: Date.now(), text: "hello", partial: false })
			expect(parseError).not.toHaveBeenCalled()
		} finally {
			parseError.mockRestore()
		}
	})

	it("shows an approved listing result to the user", () => {
		const message: ChatRowMessage = {
			type: "say",
			say: "tool",
			ts: Date.now(),
			text: JSON.stringify({ tool: "listFilesRecursive", path: "/workspace", content: "notes.txt" }),
			partial: false,
		}

		renderChatRow(message)

		expect(screen.getByText("notes.txt")).toBeInTheDocument()
	})

	it("shows a linked read destination before approval", () => {
		const message: ChatRowMessage = {
			type: "ask",
			ask: "tool",
			ts: Date.now(),
			text: JSON.stringify({
				tool: "searchFiles",
				path: "linked",
				resolvedPath: "/outside/private",
				regex: "secret",
			}),
			partial: false,
		}

		renderChatRow(message)

		expect(screen.getByText("linked → /outside/private")).toBeInTheDocument()
	})

	it("shows the request label while a listing path is incomplete", () => {
		const message: ChatRowMessage = {
			type: "ask",
			ask: "tool",
			ts: Date.now(),
			text: JSON.stringify({ tool: "listFilesRecursive", path: "src" }),
			partial: true,
		}

		renderChatRow(message)

		expect(screen.getByText("chat:directoryOperations.wantsToViewRecursive")).toBeInTheDocument()
	})

	it("renders the translated arguments label for a skill with args", () => {
		const message: ChatRowMessage = {
			type: "ask",
			ask: "tool",
			ts: Date.now(),
			text: JSON.stringify({
				tool: "skill",
				skill: "my-skill",
				args: "some args",
				description: "A skill",
				source: "project",
			}),
			partial: false,
		}

		renderChatRow(message, true)

		expect(screen.getByText("Arguments")).toBeInTheDocument()
		expect(screen.getByText("some args")).toBeInTheDocument()
	})

	it("renders the translated error label for an invalid codebase search result", () => {
		const message: ChatRowMessage = {
			type: "say",
			say: "codebase_search_result",
			ts: Date.now(),
			text: JSON.stringify({ notContent: true }),
			partial: false,
		}

		renderChatRow(message)

		expect(screen.getByText("Error displaying search results.")).toBeInTheDocument()
	})
})
