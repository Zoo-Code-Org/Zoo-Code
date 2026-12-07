import { renderWithExtensionState, screen } from "@/utils/test-utils"

import { ChatRowContent } from "../ChatRow"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

it("renders repair instructions for a failure before an API request begins", () => {
	const repairInstructions = "Zoo could not save the initial task prompt. Fix the task storage location, then retry."
	renderWithExtensionState(
		<ChatRowContent
			message={{ type: "ask", ask: "api_req_failed", ts: 1, text: repairInstructions, isProtected: true }}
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
	expect(screen.getByText(repairInstructions)).toBeInTheDocument()
})
