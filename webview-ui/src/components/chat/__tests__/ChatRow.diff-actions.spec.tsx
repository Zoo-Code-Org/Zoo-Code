import React from "react"
import { fireEvent, renderWithExtensionState, screen } from "@/utils/test-utils"
import type { ClineMessage } from "@roo-code/types"
import { COMMAND_OUTPUT_STRING } from "@roo/combineCommandSequences"
import { ChatRowContent } from "../ChatRow"
// Narrow test: markdown content is not asserted, so MarkdownBlock's heavy
// pipeline (react-markdown, katex, shiki, mermaid) is stubbed with a
// plain-text stand-in. Full rendering tests live in ChatView.spec.tsx.
vi.mock("../../common/MarkdownBlock", () => ({
	default: ({ markdown }: { markdown?: string }) => <div data-testid="stub-markdown">{markdown}</div>,
}))

const mockPostMessage = vi.fn()

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: (...args: unknown[]) => mockPostMessage(...args),
	},
}))

// Mock i18n
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => {
			const map: Record<string, string> = {
				"chat:fileOperations.wantsToEdit": "Roo wants to edit this file",
				"chat:fileOperations.wantsToEditProtected": "Roo wants to edit a protected file",
				"chat:fileOperations.wantsToEditOutsideWorkspace": "Roo wants to edit outside workspace",
				"chat:fileOperations.wantsToApplyBatchChanges": "Roo wants to apply batch changes",
			}
			return map[key] || key
		},
	}),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))

// Mock CodeBlock (avoid ESM/highlighter costs)
vi.mock("@src/components/common/CodeBlock", () => ({
	default: () => null,
}))

function createToolAskMessage(toolPayload: Record<string, unknown>): ClineMessage {
	return {
		type: "ask",
		ask: "tool",
		ts: Date.now(),
		partial: false,
		text: JSON.stringify(toolPayload),
	}
}

function chatRow(message: ClineMessage, isToolActive?: boolean, lastModifiedMessage?: ClineMessage) {
	return (
		<ChatRowContent
			message={message}
			isExpanded={false}
			isLast={!!lastModifiedMessage}
			lastModifiedMessage={lastModifiedMessage}
			isStreaming={false}
			isToolActive={isToolActive}
			onToggleExpand={() => {}}
			onSuggestionClick={() => {}}
			onBatchFileResponse={() => {}}
			onFollowUpUnmount={() => {}}
			isFollowUpAnswered={false}
		/>
	)
}

function renderChatRow(message: ClineMessage) {
	return renderWithExtensionState(chatRow(message, false))
}

describe("ChatRow - inline diff stats and actions", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mockPostMessage.mockClear()
	})

	it.each([
		{ tool: "appliedDiff", icon: ".codicon-diff" },
		{ tool: "readFile", icon: ".lucide-file-code-2" },
		{
			tool: "readFile",
			icon: ".lucide-eye",
			batchFiles: [
				{ path: "a.ts", key: "a" },
				{ path: "b.ts", key: "b" },
			],
		},
		{ tool: "insertContent", icon: ".codicon-lock", isProtected: true },
		{ tool: "generateImage", icon: ".codicon-lock", isProtected: true },
		{ tool: "listFilesTopLevel", icon: ".lucide-list-tree" },
		{ tool: "listFilesRecursive", icon: ".lucide-folder-tree" },
		{ tool: "switchMode", icon: ".lucide-pocket-knife", mode: "code" },
		{ tool: "updateTodoList", icon: ".lucide-list-checks", todos: [{ content: "Run tests", status: "pending" }] },
	])("restores $icon after $tool finishes", ({ icon, ...payload }) => {
		const message = createToolAskMessage({ path: "src/file.ts", ...payload })
		const { container, rerender } = renderWithExtensionState(chatRow(message, true))
		expect(screen.getByRole("progressbar", { hidden: true })).toBeVisible()
		expect(screen.queryByRole("progressbar")).toBeNull()
		expect(container.querySelector(icon)).toBeNull()

		rerender(chatRow(message, false))
		expect(screen.queryByRole("progressbar", { hidden: true })).toBeNull()
		expect(container.querySelector(icon)).toBeInTheDocument()
	})

	it.each(["appliedDiff", "insertContent"])("shows progress only in the row header for partial %s", (tool) => {
		const message = { ...createToolAskMessage({ tool, path: "src/file.ts" }), partial: true }
		const { rerender } = renderWithExtensionState(chatRow(message, true))

		expect(screen.getByText(/src\/file\.ts/)).toBeVisible()
		expect(screen.getByRole("progressbar", { hidden: true })).toBeVisible()
		expect(screen.queryByRole("progressbar")).toBeNull()

		rerender(chatRow(message, false))
		expect(screen.queryByRole("progressbar", { hidden: true })).toBeNull()
	})

	it.each([
		{ ask: "command", text: "echo hi", icon: ".lucide-square-terminal" },
		{
			ask: "use_mcp_server",
			text: JSON.stringify({ type: "use_mcp_tool", serverName: "docs", toolName: "search" }),
			icon: ".codicon-server",
		},
	] as const)("uses $ask activity from messages only when explicit activity is absent", ({ ask, text, icon }) => {
		const message: ClineMessage = { type: "ask", ask, ts: 1, text }
		const latest: ClineMessage =
			ask === "command"
				? { ...message, text: text + COMMAND_OUTPUT_STRING + "hi" }
				: { type: "say", say: "mcp_server_request_started", ts: 2 }
		const { container, rerender } = renderWithExtensionState(chatRow(message, undefined, latest))
		expect(screen.getByRole("progressbar", { hidden: true })).toBeVisible()

		rerender(chatRow(message, false, latest))
		expect(screen.queryByRole("progressbar", { hidden: true })).toBeNull()
		expect(container.querySelector(icon)).toBeInTheDocument()

		rerender(chatRow(message, true))
		expect(screen.getByRole("progressbar", { hidden: true })).toBeVisible()
		expect(container.querySelector(icon)).toBeNull()
	})

	it("uses appliedDiff edit treatment (header/icon/diff stats)", () => {
		const diff = "@@ -1,1 +1,1 @@\n-old\n+new\n"
		const message = createToolAskMessage({
			tool: "appliedDiff",
			path: "src/file.ts",
			diff,
			diffStats: { added: 1, removed: 1 },
		})

		const { container } = renderChatRow(message)

		expect(screen.getByText("Roo wants to edit this file")).toBeInTheDocument()
		expect(container.querySelector(".codicon-diff")).toBeInTheDocument()
		expect(screen.getByText("+1")).toBeInTheDocument()
		expect(screen.getByText("-1")).toBeInTheDocument()
	})

	it("uses same edit treatment for editedExistingFile", () => {
		const diff = "@@ -1,1 +1,1 @@\n-old\n+new\n"
		const message = createToolAskMessage({
			tool: "editedExistingFile",
			path: "src/file.ts",
			diff,
			diffStats: { added: 1, removed: 1 },
		})

		const { container } = renderChatRow(message)

		expect(screen.getByText("Roo wants to edit this file")).toBeInTheDocument()
		expect(container.querySelector(".codicon-diff")).toBeInTheDocument()
		expect(screen.getByText("+1")).toBeInTheDocument()
		expect(screen.getByText("-1")).toBeInTheDocument()
	})

	it("uses same edit treatment for searchAndReplace", () => {
		const diff = "-a\n-b\n+c\n"
		const message = createToolAskMessage({
			tool: "searchAndReplace",
			path: "src/file.ts",
			diff,
			diffStats: { added: 1, removed: 2 },
		})

		const { container } = renderChatRow(message)

		expect(screen.getByText("Roo wants to edit this file")).toBeInTheDocument()
		expect(container.querySelector(".codicon-diff")).toBeInTheDocument()
		expect(screen.getByText("+1")).toBeInTheDocument()
		expect(screen.getByText("-2")).toBeInTheDocument()
	})

	it("uses same edit treatment for newFileCreated", () => {
		const content = "a\nb\nc"
		const message = createToolAskMessage({
			tool: "newFileCreated",
			path: "src/new-file.ts",
			content,
			diffStats: { added: 3, removed: 0 },
		})

		const { container } = renderChatRow(message)

		expect(screen.getByText("Roo wants to edit this file")).toBeInTheDocument()
		expect(container.querySelector(".codicon-diff")).toBeInTheDocument()
		expect(screen.getByText("+3")).toBeInTheDocument()
		expect(screen.getByText("-0")).toBeInTheDocument()
	})

	it("preserves jump-to-file affordance for newFileCreated", () => {
		const message = createToolAskMessage({
			tool: "newFileCreated",
			path: "src/new-file.ts",
			content: "+new file",
			diffStats: { added: 1, removed: 0 },
		})

		const { container } = renderChatRow(message)
		const openFileIcon = container.querySelector(".codicon-link-external") as HTMLElement | null

		expect(openFileIcon).toBeInTheDocument()
		if (!openFileIcon) {
			throw new Error("Expected external link icon for newFileCreated")
		}

		fireEvent.click(openFileIcon)

		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "openFile",
			text: "./src/new-file.ts",
		})
	})

	it("preserves protected and outside-workspace messaging in unified branch", () => {
		const outsideWorkspaceMessage = createToolAskMessage({
			tool: "searchAndReplace",
			path: "../outside/file.ts",
			diff: "-a\n+b\n",
			isOutsideWorkspace: true,
			diffStats: { added: 1, removed: 1 },
		})
		renderChatRow(outsideWorkspaceMessage)
		expect(screen.getByText("Roo wants to edit outside workspace")).toBeInTheDocument()

		const protectedMessage = createToolAskMessage({
			tool: "appliedDiff",
			path: "src/protected.ts",
			diff: "-a\n+b\n",
			isProtected: true,
			diffStats: { added: 1, removed: 1 },
		})
		const { container } = renderChatRow(protectedMessage)
		expect(screen.getByText("Roo wants to edit a protected file")).toBeInTheDocument()
		expect(container.querySelector(".codicon-lock")).toBeInTheDocument()
	})

	it("keeps batch diff handling for unified edit tools", () => {
		const message = createToolAskMessage({
			tool: "searchAndReplace",
			batchDiffs: [
				{
					path: "src/a.ts",
					changeCount: 1,
					key: "a",
					content: "@@ -1,1 +1,1 @@\n-a\n+b\n",
					diffStats: { added: 1, removed: 1 },
				},
			],
		})

		renderChatRow(message)

		expect(screen.getByText("Roo wants to apply batch changes")).toBeInTheDocument()
		expect(screen.getByText((text) => text.includes("src/a.ts"))).toBeInTheDocument()
	})
})
