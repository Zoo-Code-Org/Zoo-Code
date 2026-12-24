import React from "react"
import { renderWithExtensionState, screen } from "@/utils/test-utils"
import { ChatRowContent } from "../ChatRow"

vi.mock("../../common/MarkdownBlock", () => ({
	default: ({ markdown }: { markdown?: string }) => <div>{markdown}</div>,
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ i18nKey }: { i18nKey: string }) => <span>{i18nKey}</span>,
}))

vi.mock("@src/components/common/CodeBlock", () => ({
	default: ({ source }: { source: string }) => <pre>{source}</pre>,
}))

type ChatRowMessage = React.ComponentProps<typeof ChatRowContent>["message"]

function renderSearch(message: ChatRowMessage) {
	return renderWithExtensionState(
		<ChatRowContent
			message={message}
			isExpanded={true}
			isLast={false}
			isStreaming={false}
			onToggleExpand={() => {}}
			onSuggestionClick={() => {}}
			onBatchFileResponse={() => {}}
			onFollowUpUnmount={() => {}}
			isFollowUpAnswered={false}
		/>,
	)
}

describe("ChatRow search results", () => {
	it.each([
		["listFilesTopLevel", "wantsToViewTopLevel", "didViewTopLevel"],
		["listFilesRecursive", "wantsToViewRecursive", "didViewRecursive"],
		["searchFiles", "wantsToSearch", "didSearch"],
	])("keeps a denied legacy %s approval pending in restored history", (tool, pending, completed) => {
		const message: ChatRowMessage = {
			type: "ask",
			ask: "tool",
			isAnswered: true,
			ts: 1,
			text: JSON.stringify({ tool, path: "src", regex: "needle", content: "" }),
		}
		renderSearch(message)
		expect(screen.getByText(`chat:directoryOperations.${pending}`)).toBeInTheDocument()
		expect(screen.queryByText(`chat:directoryOperations.${completed}`)).not.toBeInTheDocument()
	})

	it.each([
		["listFilesTopLevel", "didViewTopLevel", "wantsToViewTopLevel"],
		["listFilesRecursive", "didViewRecursive", "wantsToViewRecursive"],
		["searchFiles", "didSearch", "wantsToSearch"],
	])("shows a completed label on a merged %s result", (tool, completed, pending) => {
		const message: ChatRowMessage = {
			type: "say",
			say: "tool",
			ts: 1,
			text: JSON.stringify({ tool, path: "src", regex: "needle", content: "src/a.ts: needle" }),
		}
		renderSearch(message)
		expect(screen.getByText(`chat:directoryOperations.${completed}`)).toBeInTheDocument()
		expect(screen.queryByText(`chat:directoryOperations.${pending}`)).not.toBeInTheDocument()
	})

	it.each([false, true])("shows the pending label and then the result (outside: %s)", (isOutsideWorkspace) => {
		const preview = JSON.stringify({
			tool: "searchFiles",
			path: "src",
			regex: "needle",
			isOutsideWorkspace,
		})
		const result = JSON.stringify({
			tool: "searchFiles",
			path: "src",
			filePattern: isOutsideWorkspace ? "*.ts" : undefined,
			regex: "needle",
			content: "src/a.ts: needle",
			isOutsideWorkspace,
		})
		const ask: ChatRowMessage = { type: "ask", ask: "tool", ts: 1, text: preview }
		const say: ChatRowMessage = { type: "say", say: "tool", ts: 2, text: result }

		const approval = renderSearch(ask)
		expect(screen.queryByText("src/a.ts: needle")).not.toBeInTheDocument()
		expect(
			screen.getByText(
				isOutsideWorkspace
					? "chat:directoryOperations.wantsToSearchOutsideWorkspace"
					: "chat:directoryOperations.wantsToSearch",
			),
		).toBeInTheDocument()
		approval.unmount()
		renderSearch(say)
		expect(screen.getByText("src/a.ts: needle")).toBeInTheDocument()
		const expectedPath = isOutsideWorkspace ? "src/(*.ts)" : "src"
		expect(
			screen.getByText((text, element) => element?.tagName === "SPAN" && text.startsWith(expectedPath)),
		).toBeInTheDocument()
		expect(
			screen.getByText(
				isOutsideWorkspace
					? "chat:directoryOperations.didSearchOutsideWorkspace"
					: "chat:directoryOperations.didSearch",
			),
		).toBeInTheDocument()
	})
})
