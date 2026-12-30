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
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey, children }: { i18nKey: string; children?: React.ReactNode }) => <>{children || i18nKey}</>,
}))

vi.mock("../CommandExecution", () => ({
	CommandExecution: ({ text, title, isDenied }: { text?: string; title?: React.ReactNode; isDenied?: boolean }) => (
		<div data-testid="command-execution" data-denied={isDenied ? "true" : "false"}>
			{title}
			{text}
		</div>
	),
}))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeBadge: ({ children, ...props }: { children: React.ReactNode }) => <span {...props}>{children}</span>,
}))

const renderCommand = (autoApprovalDecision?: "approve" | "deny") => {
	return renderWithExtensionState(
		<ChatRowContent
			message={{
				type: "ask",
				ask: "command",
				ts: 1,
				text: "rm -rf /tmp/example",
				autoApprovalDecision,
			}}
			isExpanded={false}
			isLast={false}
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={vi.fn()}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={vi.fn()}
			isFollowUpAnswered={false}
		/>,
	)
}

describe("ChatRow - denied commands", () => {
	it("shows a denied status for a command rejected by auto-approval", () => {
		renderCommand("deny")

		expect(screen.getByText("chat:commandExecution.denied")).toBeInTheDocument()
		expect(screen.getByTestId("command-execution")).toHaveAttribute("data-denied", "true")
	})

	it("does not show a denied status for an approved command", () => {
		renderCommand("approve")

		expect(screen.queryByText("chat:commandExecution.denied")).not.toBeInTheDocument()
		expect(screen.getByTestId("command-execution")).toHaveAttribute("data-denied", "false")
	})

	it("does not show a denied status while a command awaits a decision", () => {
		renderCommand()

		expect(screen.queryByText("chat:commandExecution.denied")).not.toBeInTheDocument()
		expect(screen.getByTestId("command-execution")).toHaveAttribute("data-denied", "false")
	})
})

it.each(["proposedTodos", "todos", "clear", "missing", "first", "idle"])(
	"renders the %s checklist even after the active task advances",
	(key) => {
		const item = { id: "a", content: "original", status: "pending" as const }
		const proposal = { ...item, content: "replacement", status: key === "todos" ? "completed" : "pending" }
		const tool = "updateTodoList"
		const message = {
			type: "ask" as const,
			ask: "tool" as const,
			ts: 3,
			text: JSON.stringify({
				tool,
				...(key === "missing"
					? {}
					: key === "clear"
						? { proposedTodos: [] }
						: { [key === "first" || key === "idle" ? "todos" : key]: [proposal] }),
			}),
		}
		renderWithExtensionState(
			<ChatRowContent
				message={message}
				isExpanded={false}
				isLast={false}
				isStreaming={false}
				onToggleExpand={vi.fn()}
				onSuggestionClick={vi.fn()}
				onBatchFileResponse={vi.fn()}
				onFollowUpUnmount={vi.fn()}
				isFollowUpAnswered={false}
			/>,
			{
				state: {
					currentTaskTodos: [{ ...item, content: "newer task state" }],
					clineMessages:
						key === "first"
							? [message]
							: [
									{
										type: "say",
										say: "user_edit_todos",
										ts: 1,
										text: JSON.stringify({ tool, todos: [item] }),
									},
									{
										...message,
										ts: 2,
										autoApprovalDecision: "deny",
										text: JSON.stringify({ tool, todos: [] }),
									},
									message,
									{
										type: "say",
										say: "user_edit_todos",
										ts: 4,
										text: JSON.stringify({ tool, todos: [] }),
									},
								],
				},
			},
		)
		expect(screen.queryByText("newer task state")).toBeNull()
		expect(screen.queryByText("original")).toBeNull()
		if (key === "idle" || key === "missing") {
			expect(screen.queryByText("replacement")).toBeNull()
			expect(screen.queryByText(/chat:todo.updated/)).toBeNull()
		} else if (key === "clear") expect(screen.getByText(/\(0\)/)).toBeInTheDocument()
		else expect(screen.getByText("replacement")).toBeInTheDocument()
	},
)

it.each([true, undefined])("only attributes real edits to the user (accepted unchanged: %s)", (acceptedUnchanged) => {
	const { container } = renderWithExtensionState(
		<ChatRowContent
			message={{
				type: "say",
				say: "user_edit_todos",
				ts: 5,
				text: JSON.stringify({ tool: "updateTodoList", todos: [], acceptedUnchanged }),
			}}
			isExpanded={false}
			isLast={false}
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={vi.fn()}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={vi.fn()}
			isFollowUpAnswered={false}
		/>,
	)
	expect(container.textContent?.includes("chat:todo.userEdit")).toBe(!acceptedUnchanged)
})
