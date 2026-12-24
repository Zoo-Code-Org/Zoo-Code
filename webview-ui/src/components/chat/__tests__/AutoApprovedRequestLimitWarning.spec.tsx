import { fireEvent, render, screen } from "@testing-library/react"
import type { ClineMessage } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"
import { AutoApprovedRequestLimitWarning } from "../AutoApprovedRequestLimitWarning"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("react-i18next", () => ({ Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey }))

it("sends the displayed ask token with the approval", () => {
	const message: ClineMessage = {
		type: "ask",
		ask: "auto_approval_max_req_reached",
		askToken: "limit-ask-token",
		ts: 1,
		text: JSON.stringify({ count: 3 }),
	}
	render(<AutoApprovedRequestLimitWarning message={message} />)
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledWith({
		type: "askResponse",
		askResponse: "yesButtonClicked",
		askToken: "limit-ask-token",
	})
})
