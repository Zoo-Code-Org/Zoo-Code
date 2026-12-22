import { render, screen, fireEvent } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { providerIdentifiers } from "@roo-code/types"

import { ReasoningEffortSelector } from "../ReasoningEffortSelector"
import { useSelectedModel } from "@/components/ui/hooks/useSelectedModel"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { vscode } from "@/utils/vscode"

vi.mock("@/components/ui/hooks/useSelectedModel", () => ({ useSelectedModel: vi.fn() }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: vi.fn() }))
vi.mock("@/components/ui/hooks/useRooPortal", () => ({ useRooPortal: vi.fn(() => document.body) }))
vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key.split(".").pop() }),
}))
vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

const apiConfiguration = {
	apiProvider: providerIdentifiers.anthropic,
	reasoningEffort: "high",
} as any

const renderSelector = (overrides: Partial<typeof apiConfiguration> = {}) =>
	render(
		<TooltipProvider>
			<ReasoningEffortSelector apiConfiguration={{ ...apiConfiguration, ...overrides }} title="effort" />
		</TooltipProvider>,
	)

const openSelector = () => {
	fireEvent.click(screen.getByTestId("reasoning-effort-selector-trigger"))
	return screen.getAllByRole("option")
}

describe("ReasoningEffortSelector", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		;(useExtensionState as any).mockReturnValue({ currentApiConfigName: "profile-a" })
	})

	it("renders nothing when the model advertises no reasoning support", () => {
		;(useSelectedModel as any).mockReturnValue({ info: { maxTokens: 100, contextWindow: 1000 } })
		const { container } = render(<ReasoningEffortSelector apiConfiguration={apiConfiguration} title="effort" />)
		expect(container.firstChild).toBeNull()
	})

	it("lists default plus only the advertised levels", () => {
		;(useSelectedModel as any).mockReturnValue({ info: { supportsReasoningEffort: ["low", "high"] } })
		renderSelector()
		const options = openSelector()
		expect(options).toHaveLength(3)
		expect(options[0]).toHaveAttribute("data-testid", "reasoning-effort-option-default")
		expect(options[1]).toHaveAttribute("data-testid", "reasoning-effort-option-low")
		expect(options[2]).toHaveAttribute("data-testid", "reasoning-effort-option-high")
	})

	it("patches the profile when picking another effort", () => {
		;(useSelectedModel as any).mockReturnValue({ info: { supportsReasoningEffort: ["low", "high"] } })
		renderSelector()
		const options = openSelector()
		fireEvent.click(options[1])

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateProfileModel",
			text: "profile-a",
			values: {
				expectedProvider: providerIdentifiers.anthropic,
				patch: { reasoningEffort: "low", enableReasoningEffort: true },
			},
		})
	})

	it("clears the stored effort when choosing default", () => {
		;(useSelectedModel as any).mockReturnValue({ info: { supportsReasoningEffort: ["low", "high"] } })
		renderSelector()
		const options = openSelector()
		fireEvent.click(options[0])

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateProfileModel",
			text: "profile-a",
			values: {
				expectedProvider: providerIdentifiers.anthropic,
				patch: { reasoningEffort: null, enableReasoningEffort: null },
			},
		})
	})

	it("turns reasoning off for boolean-effort models", () => {
		;(useSelectedModel as any).mockReturnValue({ info: { supportsReasoningEffort: true } })
		renderSelector({ reasoningEffort: "disable" })
		fireEvent.click(screen.getByTestId("reasoning-effort-selector-trigger"))
		fireEvent.click(screen.getByTestId("reasoning-effort-option-disable"))

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateProfileModel",
			text: "profile-a",
			values: {
				expectedProvider: providerIdentifiers.anthropic,
				patch: { reasoningEffort: "disable", enableReasoningEffort: false },
			},
		})
	})
})
