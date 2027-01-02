import { fireEvent, render, screen } from "@/utils/test-utils"
import { vscode } from "@src/utils/vscode"

import { AutoApprovedRequestLimitWarning } from "../AutoApprovedRequestLimitWarning"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("react-i18next", async (importOriginal) => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	Trans: ({ i18nKey }: { i18nKey: string }) => <>{i18nKey}</>,
}))

it("names the prompt it answers", () => {
	const text = JSON.stringify({ count: 5 })
	render(
		<AutoApprovedRequestLimitWarning
			message={{ type: "ask", ask: "auto_approval_max_req_reached", ts: 42, text }}
		/>,
	)
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledWith({
		type: "askResponse",
		askResponse: "yesButtonClicked",
		askTs: 42,
	})
})
