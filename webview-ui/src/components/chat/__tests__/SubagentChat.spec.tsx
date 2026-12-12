import { fireEvent, render, screen } from "@testing-library/react"
import { vscode } from "@src/utils/vscode"
import { SubagentCard, SubagentShortcut } from "../SubagentChat"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({ useAppTranslation: () => ({ t: (key: string) => key }) }))

it.each([true, false, undefined])("gates the chat shortcut when enabled is %s", (enabled) => {
	render(<SubagentShortcut enabled={enabled} />)
	const link = screen.queryByRole("button")
	if (!enabled) {
		expect(link).toBeNull()
		return
	}
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledWith({ type: "showSubagents" })
})

it("opens the monitor from a saved approval card", () => {
	vi.clearAllMocks()
	render(<SubagentCard content="Inspect the router" />)
	expect(screen.getByText("Inspect the router")).toBeVisible()
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledWith({ type: "showSubagents" })
})
