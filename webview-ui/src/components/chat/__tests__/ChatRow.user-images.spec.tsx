import React from "react"
import { fireEvent, renderWithExtensionState, screen } from "@/utils/test-utils"
import type { ClineMessage } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"
import { ChatRowContent } from "../ChatRow"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
		language: "en",
	}),
}))

vi.mock("react-i18next", () => ({
	Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))

vi.mock("@src/components/ui/hooks/useSelectedModel", () => ({
	useSelectedModel: () => ({ info: { supportsImages: true } }),
}))

function renderRow(message: ClineMessage) {
	return renderWithExtensionState(
		<ChatRowContent
			message={message}
			isExpanded={false}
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

describe("ChatRow - user message images", () => {
	it("renders attached images above the message text", () => {
		const { container } = renderRow({
			ts: Date.now(),
			type: "say",
			say: "user_feedback",
			text: "Screenshot attached",
			images: ["data:image/png;base64,AAAA"],
		})

		const image = container.querySelector("img")
		expect(image).not.toBeNull()
		expect((image as HTMLImageElement).style.width).toBe("64px")

		const text = screen.getByText(/Screenshot attached/)
		expect(image!.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		// The preview sits above the bubble, not inside the gray text bubble.
		expect(image!.closest(".rounded-xl")).toBeNull()
		expect(text.closest(".rounded-xl")).not.toBeNull()
	})

	it("does not show the edit and delete actions next to a user message", () => {
		const { container } = renderRow({
			ts: Date.now(),
			type: "say",
			say: "user_feedback",
			text: "No actions here",
		})

		expect(container.querySelector('[title="common:confirmation.editMessage"]')).toBeNull()
		expect(container.querySelector('[title="common:confirmation.deleteMessage"]')).toBeNull()
		expect(container.querySelector('[title="common:confirmation.revertToMessage"]')).not.toBeNull()
	})

	it("asks for confirmation before reverting agent actions and restoring text", () => {
		const ts = 123456
		const { container } = renderRow({
			ts,
			type: "say",
			say: "user_feedback",
			text: "Rollback test",
		})

		const revertTrigger = container.querySelector('[title="common:confirmation.revertToMessage"]') as HTMLElement
		fireEvent.click(revertTrigger)

		expect(vscode.postMessage).not.toHaveBeenCalledWith({ type: "revertToMessage", value: ts })
		expect(screen.getByText("common:confirmation.revertMessage")).toBeInTheDocument()
		expect(screen.getByText("common:confirmation.revertWarning")).toBeInTheDocument()

		fireEvent.click(screen.getByText("common:confirmation.revertConfirm"))
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "revertToMessage", value: ts })
	})
})
