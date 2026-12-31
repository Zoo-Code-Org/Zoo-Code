import { fireEvent, render, screen } from "@/utils/test-utils"
import { beforeEach, describe, expect, test, vi } from "vitest"

import { vscode } from "@/utils/vscode"
import { AutoApproveDropdown } from "../AutoApproveDropdown"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

const approvalState = vi.hoisted(() => ({
	autoApprovalEnabled: false,
	alwaysAllowSubtasks: false,
	alwaysAllowCrossModeSubtasks: false,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({
		...approvalState,
		setAutoApprovalEnabled: vi.fn(),
		setAlwaysAllowReadOnly: vi.fn(),
		setAlwaysAllowWrite: vi.fn(),
		setAlwaysAllowExecute: vi.fn(),
		setAlwaysAllowMcp: vi.fn(),
		setAlwaysAllowModeSwitch: vi.fn(),
		setAlwaysAllowSubtasks: vi.fn(),
		setAlwaysAllowFollowupQuestions: vi.fn(),
	}),
}))

vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/hooks/useAutoApprovalToggles", () => ({
	useAutoApprovalToggles: () => ({
		alwaysAllowReadOnly: false,
		alwaysAllowWrite: false,
		alwaysAllowExecute: false,
		alwaysAllowMcp: false,
		alwaysAllowModeSwitch: false,
		alwaysAllowSubtasks: approvalState.alwaysAllowSubtasks,
		alwaysAllowFollowupQuestions: false,
	}),
}))

vi.mock("@/components/ui/hooks/useRooPortal", () => ({
	useRooPortal: () => document.body,
}))

describe("AutoApproveDropdown", () => {
	beforeEach(() => {
		Object.assign(approvalState, {
			autoApprovalEnabled: false,
			alwaysAllowSubtasks: false,
			alwaysAllowCrossModeSubtasks: false,
		})
	})

	test.each([
		[true, true, true, "chat:autoApprove.crossModeApproved"],
		[false, true, true, "chat:autoApprove.crossModeAsk"],
		[true, false, true, "chat:autoApprove.crossModeAsk"],
		[true, true, false, "chat:autoApprove.crossModeAsk"],
	])(
		"shows the cross-mode outcome with Auto-approve %s, Subtasks %s, and override %s",
		(master, subtasks, override, message) => {
			Object.assign(approvalState, {
				autoApprovalEnabled: master,
				alwaysAllowSubtasks: subtasks,
				alwaysAllowCrossModeSubtasks: override,
			})
			render(<AutoApproveDropdown />)

			fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))

			expect(screen.getByRole("status")).toHaveTextContent(message)
		},
	)

	test("opens the cross-mode subtask setting from the chat menu", () => {
		const postMessage = vi.spyOn(window, "postMessage")
		try {
			render(<AutoApproveDropdown />)
			fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))
			fireEvent.click(screen.getByRole("button", { name: "chat:autoApprove.crossModeSettings" }))
			expect(screen.queryByRole("status")).not.toBeInTheDocument()

			expect(postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "action",
					action: "settingsButtonClicked",
					values: { section: "autoApprove", settingId: "auto-approve-subtasks-cross-mode" },
				}),
				"/",
			)
		} finally {
			postMessage.mockRestore()
		}
	})

	test("keeps cross-mode approval separate when enabling all chat categories", () => {
		approvalState.autoApprovalEnabled = true
		vi.mocked(vscode.postMessage).mockClear()
		render(<AutoApproveDropdown />)
		fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))
		fireEvent.click(screen.getByRole("button", { name: "chat:autoApprove.selectAll" }))

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: { alwaysAllowSubtasks: true },
		})
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				updatedSettings: expect.objectContaining({ alwaysAllowCrossModeSubtasks: true }),
			}),
		)
	})

	test("enables the trigger by default", () => {
		render(<AutoApproveDropdown />)

		expect(screen.getByTestId("auto-approve-dropdown-trigger")).toBeEnabled()
	})

	test("disables the trigger when auto-approval controls are unavailable", () => {
		render(<AutoApproveDropdown disabled />)

		expect(screen.getByTestId("auto-approve-dropdown-trigger")).toBeDisabled()
	})

	test("translates the master toggle label and its aria-label", () => {
		render(<AutoApproveDropdown />)

		fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))

		expect(screen.getByText("chat:autoApprove.enabled")).toBeInTheDocument()
		expect(screen.getByRole("switch", { name: "chat:autoApprove.toggleAriaLabel" })).toBeInTheDocument()
	})
})
