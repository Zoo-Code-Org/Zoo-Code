import type { ClineMessage } from "@roo-code/types"

import { renderWithExtensionState, screen } from "@/utils/test-utils"

import { ChatRowContent } from "../ChatRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

const renderRow = (message: ClineMessage, lastModifiedMessage?: ClineMessage) =>
	renderWithExtensionState(
		<ChatRowContent
			message={message}
			lastModifiedMessage={lastModifiedMessage}
			isExpanded={false}
			isLast
			isStreaming={false}
			onToggleExpand={vi.fn()}
			onSuggestionClick={vi.fn()}
			onBatchFileResponse={vi.fn()}
			onFollowUpUnmount={vi.fn()}
			isFollowUpAnswered={false}
		/>,
	)

it("renders repair instructions for a failure before an API request begins", () => {
	const repairInstructions = "Zoo could not save the initial task prompt. Fix the task storage location, then retry."
	renderRow({ type: "ask", ask: "api_req_failed", ts: 1, text: repairInstructions, isProtected: true })
	expect(screen.getByText("chat:error")).toBeInTheDocument()
	expect(screen.getByText(repairInstructions)).toBeInTheDocument()
})

it.each([undefined, false, true])(
	"shows the API error in its request row only for ordinary failures (%s)",
	(isProtected) => {
		const error = "The model provider is unavailable."
		renderRow(
			{ type: "say", say: "api_req_started", ts: 1, text: "{}" },
			{ type: "ask", ask: "api_req_failed", ts: 2, text: error, isProtected },
		)
		if (isProtected) expect(screen.queryByText(error)).not.toBeInTheDocument()
		else expect(screen.getByText(error)).toBeInTheDocument()
	},
)

it("does not invent repair instructions when a stored protected failure has no text", () => {
	const { container } = renderRow({ type: "ask", ask: "api_req_failed", ts: 1, isProtected: true })
	expect(screen.getByText("chat:error")).toBeInTheDocument()
	expect(container).toHaveTextContent(/^chat:error$/)
})
