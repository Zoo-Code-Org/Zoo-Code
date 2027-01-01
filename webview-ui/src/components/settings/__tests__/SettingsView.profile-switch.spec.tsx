import type { PropsWithChildren } from "react"
import { providerIdentifiers } from "@roo-code/types"

import { act, fireEvent, renderWithExtensionState, screen, waitFor } from "@/utils/test-utils"
import SettingsView from "../SettingsView"
import { vscode } from "@src/utils/vscode"

vi.mock("../../mcp/McpView", () => ({ default: () => null }))
vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@/utils/TelemetryClient", () => ({ telemetryClient: { capture: vi.fn() } }))
vi.mock("../ApiConfigManager", () => ({
	default: ({ onRenameConfig }: { onRenameConfig: (oldName: string, newName: string) => void }) => (
		<button onClick={() => onRenameConfig("A", "B")}>Rename profile</button>
	),
}))
// Keep the real optional-field hook under the SettingsView-owned ApiOptions key.
vi.mock("../ApiOptions", async () => {
	const { OpenAI } = await import("../providers/OpenAI")
	return { default: OpenAI }
})
vi.mock("vscrui", () => ({
	Checkbox: ({
		children,
		checked,
		onChange,
	}: PropsWithChildren<{
		checked: boolean
		onChange: (checked: boolean) => void
	}>) => (
		<label>
			<input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
			{children}
		</label>
	),
}))

// SwitchSyncs: for every source value and target value, a profile change resets selection.
describe.each([
	["openAiNativeDeploymentName", "openai-native-deployment-name-input"],
	["openAiNativeBaseUrl", "https://api.openai.com/v1"],
] as const)("SettingsView profile switch for %s", (field, inputId) => {
	it.each([
		["", ""],
		["", "saved-b"],
		["saved-a", ""],
		["saved-a", "saved-b"],
	])("syncs selection from %j to %j, including a locally checked empty field", async (source, target) => {
		const state = {
			currentApiConfigName: "A",
			apiConfiguration: {
				apiProvider: providerIdentifiers.openaiNative,
				openAiNativeApiKey: "test",
				[field]: source,
			},
		}
		renderWithExtensionState(<SettingsView onDone={vi.fn()} />, { state })
		const checkbox = () => screen.getAllByRole("checkbox")[field === "openAiNativeBaseUrl" ? 0 : 1]
		await waitFor(() => expect(checkbox()).toBeInTheDocument())
		if (!source) fireEvent.click(checkbox())
		expect(checkbox()).toBeChecked()

		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "state",
						state: {
							...state,
							currentApiConfigName: "B",
							apiConfiguration: { ...state.apiConfiguration, [field]: target },
						},
					},
				}),
			)
		})
		await waitFor(() => {
			if (target) expect(checkbox()).toBeChecked()
			else expect(checkbox()).not.toBeChecked()
		})
		const input =
			field === "openAiNativeBaseUrl" ? screen.queryByPlaceholderText(inputId) : screen.queryByTestId(inputId)
		if (target) expect(input).toHaveValue(target)
		else expect(input).not.toBeInTheDocument()
	})

	it("keeps a checked empty field while editing the API key in the same profile", () => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} />, {
			state: {
				currentApiConfigName: "A",
				apiConfiguration: { apiProvider: providerIdentifiers.openaiNative, openAiNativeApiKey: "test" },
			},
		})
		const checkbox = screen.getAllByRole("checkbox")[field === "openAiNativeBaseUrl" ? 0 : 1]
		fireEvent.click(checkbox)
		const apiKey = document.querySelector('input[type="password"]')
		if (!apiKey) throw new Error("API key input is missing")
		fireEvent.input(apiKey, { target: { value: "edited-key" } })
		expect(apiKey).toHaveValue("edited-key")
		expect(checkbox).toBeChecked()
		const input =
			field === "openAiNativeBaseUrl" ? screen.getByPlaceholderText(inputId) : screen.getByTestId(inputId)
		expect(input).toHaveValue("")
	})
})

it("saves the confirmed name after a profile rename", async () => {
	const state = {
		currentApiConfigName: "A",
		providerCatalogRevision: "before-rename",
		apiConfiguration: { apiProvider: providerIdentifiers.openaiNative, openAiNativeApiKey: "test" },
	}
	renderWithExtensionState(<SettingsView onDone={vi.fn()} />, { state })
	fireEvent.click(await screen.findByTestId("tab-language"))
	fireEvent.click(await screen.findByTestId("relative-times-checkbox"))
	fireEvent.click(await screen.findByTestId("tab-providers"))
	fireEvent.click(await screen.findByRole("button", { name: "Rename profile" }))
	act(() => {
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "state",
					state: { ...state, currentApiConfigName: "B", providerCatalogRevision: "after-rename" },
				},
			}),
		)
	})
	const save = await screen.findByTestId("save-button")
	expect(save).toBeEnabled()
	fireEvent.click(save)
	expect(vscode.postMessage).toHaveBeenCalledWith(
		expect.objectContaining({
			type: "updateSettings",
			updatedSettings: expect.objectContaining({ showRelativeTimes: false }),
		}),
	)
	expect(vscode.postMessage).toHaveBeenCalledWith(
		expect.objectContaining({
			type: "upsertApiConfiguration",
			text: "B",
			catalogRevision: "after-rename",
		}),
	)
})

it.each([false, true])("creates a profile with no selection only after a provider edit (%s)", async (editProvider) => {
	vi.mocked(vscode.postMessage).mockClear()
	renderWithExtensionState(<SettingsView onDone={vi.fn()} />, {
		state: {
			currentApiConfigName: "",
			providerCatalogRevision: "empty-selection",
			apiConfiguration: { apiProvider: providerIdentifiers.openaiNative },
		},
	})
	if (editProvider) {
		const apiKey = document.querySelector('input[type="password"]')
		if (!apiKey) throw new Error("API key input is missing")
		fireEvent.input(apiKey, { target: { value: "edited-key" } })
	} else {
		fireEvent.click(await screen.findByTestId("tab-language"))
		fireEvent.click(await screen.findByTestId("relative-times-checkbox"))
	}
	fireEvent.click(await screen.findByTestId("save-button"))
	const saves = vi
		.mocked(vscode.postMessage)
		.mock.calls.filter(([message]) => message.type === "upsertApiConfiguration")
	expect(saves).toHaveLength(editProvider ? 1 : 0)
	if (editProvider)
		expect(saves[0]?.[0]).toMatchObject({
			text: "",
			catalogRevision: "empty-selection",
			apiConfiguration: { openAiNativeApiKey: "edited-key" },
		})
})
