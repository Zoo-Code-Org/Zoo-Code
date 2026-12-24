import React from "react"
import { renderWithExtensionState } from "@/utils/test-utils"
import { describe, it, expect, beforeEach, vi } from "vitest"
import { ChatRowContent } from "../ChatRow"
// Narrow test: markdown content is not asserted, so MarkdownBlock's heavy
// pipeline (react-markdown, katex, shiki, mermaid) is stubbed with a
// plain-text stand-in. Full rendering tests live in ChatView.spec.tsx.
vi.mock("../../common/MarkdownBlock", () => ({
	default: ({ markdown }: { markdown?: string }) => <div data-testid="stub-markdown">{markdown}</div>,
}))

// Mock i18n
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => {
			const translations: Record<string, string> = {
				"chat:slashCommand.wantsToRun": "Roo wants to run slash command:",
				"chat:slashCommand.didRun": "Roo ran slash command:",
			}
			return translations[key] || key
		},
	}),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey, children }: { i18nKey: string; children?: React.ReactNode }) => {
		return <>{children || i18nKey}</>
	},
}))

// Mock VSCodeBadge
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeBadge: ({ children, ...props }: { children: React.ReactNode }) => <span {...props}>{children}</span>,
}))

const renderChatRowWithProviders = (message: any, isExpanded = false) => {
	return renderWithExtensionState(
		<ChatRowContent
			message={message}
			isExpanded={isExpanded}
			isLast={false}
			isStreaming={false}
			onToggleExpand={mockOnToggleExpand}
			onSuggestionClick={mockOnSuggestionClick}
			onBatchFileResponse={mockOnBatchFileResponse}
			onFollowUpUnmount={mockOnFollowUpUnmount}
			isFollowUpAnswered={false}
		/>,
	)
}

const mockOnToggleExpand = vi.fn()
const mockOnSuggestionClick = vi.fn()
const mockOnBatchFileResponse = vi.fn()
const mockOnFollowUpUnmount = vi.fn()

describe("ChatRow - runSlashCommand tool", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("should display runSlashCommand ask message with command only", () => {
		const message: any = {
			type: "ask",
			ask: "tool",
			ts: Date.now(),
			text: JSON.stringify({
				tool: "runSlashCommand",
				command: "init",
			}),
			partial: false,
		}

		const { getByText } = renderChatRowWithProviders(message)

		expect(getByText("Roo wants to run slash command:")).toBeInTheDocument()
		expect(getByText("/init")).toBeInTheDocument()
	})

	it("should display runSlashCommand ask message with command and args", () => {
		const message: any = {
			type: "ask",
			ask: "tool",
			ts: Date.now(),
			text: JSON.stringify({
				tool: "runSlashCommand",
				command: "test",
				args: "focus on unit tests",
				description: "Run project tests",
				source: "project",
				path: "/workspace/.roo/commands/test.md",
			}),
			partial: false,
		}

		const { getByText } = renderChatRowWithProviders(message, true) // Pass true to expand

		expect(getByText("Roo wants to run slash command:")).toBeInTheDocument()
		expect(getByText("/test")).toBeInTheDocument()
		expect(getByText("chat:arguments")).toBeInTheDocument()
		expect(getByText("focus on unit tests")).toBeInTheDocument()
		expect(getByText("Run project tests")).toBeInTheDocument()
		expect(getByText("project")).toBeInTheDocument()
		expect(getByText("/workspace/.roo/commands/test.md")).toBeInTheDocument()
	})

	it("shows the selected file path while the approval row is collapsed", () => {
		const message: React.ComponentProps<typeof ChatRowContent>["message"] = {
			type: "ask",
			ask: "tool",
			ts: Date.now(),
			text: JSON.stringify({
				tool: "runSlashCommand",
				command: "test",
				path: "/workspace/.roo/commands/test.md",
			}),
			partial: false,
		}

		const { getByText } = renderChatRowWithProviders(message)

		expect(getByText("/workspace/.roo/commands/test.md")).toBeInTheDocument()
	})

	it("should display runSlashCommand say message", () => {
		const message: any = {
			type: "say",
			say: "tool",
			ts: Date.now(),
			text: JSON.stringify({
				tool: "runSlashCommand",
				command: "deploy",
				source: "global",
			}),
			partial: false,
		}

		const { getByText } = renderChatRowWithProviders(message)

		expect(getByText("Roo ran slash command:")).toBeInTheDocument()
		expect(getByText("/deploy")).toBeInTheDocument()
		expect(getByText("global")).toBeInTheDocument()
	})
})
