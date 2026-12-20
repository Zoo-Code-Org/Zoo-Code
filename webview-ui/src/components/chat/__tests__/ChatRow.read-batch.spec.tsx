import React from "react"
import { renderWithExtensionState, screen } from "@/utils/test-utils"
import type { ClineMessage } from "@roo-code/types"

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

describe("ChatRow - answered readFile batch", () => {
	it("renders one common header above the individual file rows", () => {
		renderRow({
			ts: Date.now(),
			type: "ask",
			ask: "tool",
			isAnswered: true,
			text: JSON.stringify({
				tool: "readFile",
				path: "a.ts",
				batchFiles: [
					{ path: "a.ts", lineSnippet: "", content: "", isOutsideWorkspace: false },
					{ path: "b.ts", lineSnippet: "", content: "", isOutsideWorkspace: false },
				],
			}),
		})

		const header = screen.getByText("chat:fileOperations.wantsToReadMultiple")
		const first = screen.getByText("a.ts")
		const second = screen.getByText("b.ts")

		expect(header.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
	})
})
