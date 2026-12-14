import { fireEvent, render, screen } from "@/utils/test-utils"
import { beforeEach, describe, expect, test, vi } from "vitest"

import { vscode } from "@/utils/vscode"
import { AutoApproveDropdown } from "../AutoApproveDropdown"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

const extensionStateMock = vi.hoisted(() => ({
	state: {
		autoApprovalEnabled: false,
		cwd: "/workspace/demo",
		alwaysAllowReadOnlyOutsideWorkspace: false,
		alwaysAllowWriteOutsideWorkspace: false,
		alwaysAllowExecuteOutsideWorkspace: false,
		alwaysAllowBrowserOutsideWorkspace: false,
		setAutoApprovalEnabled: vi.fn(),
		setAlwaysAllowReadOnlyOutsideWorkspace: vi.fn(),
		setAlwaysAllowWriteOutsideWorkspace: vi.fn(),
		setAlwaysAllowExecuteOutsideWorkspace: vi.fn(),
		setAlwaysAllowBrowserOutsideWorkspace: vi.fn(),
		setAlwaysAllowReadOnly: vi.fn(),
		setAlwaysAllowWrite: vi.fn(),
		setAlwaysAllowExecute: vi.fn(),
		setAlwaysAllowMcp: vi.fn(),
		setAlwaysAllowModeSwitch: vi.fn(),
		setAlwaysAllowSubtasks: vi.fn(),
		setAlwaysAllowFollowupQuestions: vi.fn(),
		setAlwaysAllowBrowser: vi.fn(),
		allowedCommands: ["git log", "git diff"],
		setAllowedCommands: vi.fn(),
		destructiveCommandGuardEnabled: false,
	},
	toggles: {
		alwaysAllowReadOnly: false,
		alwaysAllowWrite: false,
		alwaysAllowExecute: false,
		alwaysAllowMcp: false,
		alwaysAllowModeSwitch: false,
		alwaysAllowSubtasks: false,
		alwaysAllowFollowupQuestions: false,
		alwaysAllowBrowser: false,
	},
	effectiveAutoApprovalEnabled: false,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => extensionStateMock.state,
}))

vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@/hooks/useAutoApprovalToggles", () => ({
	useAutoApprovalToggles: () => extensionStateMock.toggles,
}))

vi.mock("@/hooks/useAutoApprovalState", () => ({
	useAutoApprovalState: () => ({
		effectiveAutoApprovalEnabled: extensionStateMock.effectiveAutoApprovalEnabled,
	}),
}))

vi.mock("@/components/ui/hooks/useRooPortal", () => ({
	useRooPortal: () => document.body,
}))

describe("AutoApproveDropdown", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		extensionStateMock.state.autoApprovalEnabled = false
		extensionStateMock.state.cwd = "/workspace/demo"
		extensionStateMock.state.alwaysAllowReadOnlyOutsideWorkspace = false
		extensionStateMock.state.alwaysAllowWriteOutsideWorkspace = false
		extensionStateMock.state.alwaysAllowExecuteOutsideWorkspace = false
		extensionStateMock.state.alwaysAllowBrowserOutsideWorkspace = false
		extensionStateMock.state.allowedCommands = ["git log", "git diff"]
		extensionStateMock.state.destructiveCommandGuardEnabled = false
		extensionStateMock.toggles.alwaysAllowReadOnly = false
		extensionStateMock.toggles.alwaysAllowWrite = false
		extensionStateMock.toggles.alwaysAllowExecute = false
		extensionStateMock.toggles.alwaysAllowBrowser = false
		extensionStateMock.effectiveAutoApprovalEnabled = false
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

	test("shows command scope bar and adds wildcard '*' in one updateSettings call when All (*) is clicked", () => {
		extensionStateMock.state.autoApprovalEnabled = true
		extensionStateMock.toggles.alwaysAllowExecute = true
		extensionStateMock.effectiveAutoApprovalEnabled = true

		render(<AutoApproveDropdown />)

		fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))

		const allowAllButton = screen.getByTestId("auto-approve-execute-allow-all")
		expect(allowAllButton).toHaveAttribute("aria-pressed", "false")

		fireEvent.click(allowAllButton)

		expect(extensionStateMock.state.setAllowedCommands).toHaveBeenCalledWith(["git log", "git diff", "*"])
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: { allowedCommands: ["git log", "git diff", "*"] },
		})
	})

	test("shows no-project warning and toggles all outside-workspace permissions with one button", () => {
		extensionStateMock.state.autoApprovalEnabled = true
		extensionStateMock.state.cwd = ""
		extensionStateMock.toggles.alwaysAllowReadOnly = true
		extensionStateMock.toggles.alwaysAllowWrite = true
		extensionStateMock.toggles.alwaysAllowExecute = true
		extensionStateMock.toggles.alwaysAllowBrowser = true
		extensionStateMock.effectiveAutoApprovalEnabled = true

		render(<AutoApproveDropdown />)
		fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))

		expect(screen.getByText("chat:autoApprove.outsideScopeNoProject")).toBeInTheDocument()

		const outsideBtn = screen.getByTestId("auto-approve-outside-workspace")
		expect(outsideBtn).toHaveAttribute("aria-pressed", "false")
		expect(outsideBtn).toHaveTextContent("chat:autoApprove.outsideWorkspaceAllow")

		fireEvent.click(outsideBtn)

		expect(extensionStateMock.state.setAlwaysAllowReadOnlyOutsideWorkspace).toHaveBeenCalledWith(true)
		expect(extensionStateMock.state.setAlwaysAllowWriteOutsideWorkspace).toHaveBeenCalledWith(true)
		expect(extensionStateMock.state.setAlwaysAllowExecuteOutsideWorkspace).toHaveBeenCalledWith(true)
		expect(extensionStateMock.state.setAlwaysAllowBrowserOutsideWorkspace).toHaveBeenCalledWith(true)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				alwaysAllowReadOnlyOutsideWorkspace: true,
				alwaysAllowWriteOutsideWorkspace: true,
				alwaysAllowExecuteOutsideWorkspace: true,
				alwaysAllowBrowserOutsideWorkspace: true,
			},
		})
	})

	test("shows risky label when outside-workspace access is enabled", () => {
		extensionStateMock.state.autoApprovalEnabled = true
		extensionStateMock.state.alwaysAllowExecuteOutsideWorkspace = true
		extensionStateMock.toggles.alwaysAllowExecute = true
		extensionStateMock.effectiveAutoApprovalEnabled = true

		render(<AutoApproveDropdown />)
		fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))

		expect(screen.getByText("chat:autoApprove.outsideScopeRisky")).toBeInTheDocument()
		const outsideBtn = screen.getByTestId("auto-approve-outside-workspace")
		expect(outsideBtn).toHaveAttribute("aria-pressed", "true")
		expect(outsideBtn).toHaveTextContent("chat:autoApprove.outsideWorkspaceAllowed")
	})

	test("batches Select All into a single updateSettings message", () => {
		extensionStateMock.state.autoApprovalEnabled = true
		extensionStateMock.effectiveAutoApprovalEnabled = true

		render(<AutoApproveDropdown />)
		fireEvent.click(screen.getByTestId("auto-approve-dropdown-trigger"))
		fireEvent.click(screen.getByRole("button", { name: "chat:autoApprove.selectAll" }))

		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: {
				alwaysAllowReadOnly: true,
				alwaysAllowWrite: true,
				alwaysAllowMcp: true,
				alwaysAllowModeSwitch: true,
				alwaysAllowSubtasks: true,
				alwaysAllowExecute: true,
				alwaysAllowFollowupQuestions: true,
				alwaysAllowBrowser: true,
			},
		})
	})
})
