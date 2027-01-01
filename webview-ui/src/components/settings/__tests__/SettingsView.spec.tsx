// pnpm --filter @roo-code/vscode-webview test src/components/settings/__tests__/SettingsView.spec.tsx

import { renderWithExtensionState, screen, fireEvent, within, waitFor } from "@/utils/test-utils"
import { act } from "@testing-library/react"

import { vscode } from "@/utils/vscode"
import { DEFAULT_CHECKPOINT_TIMEOUT_SECONDS, type ProviderSettings } from "@roo-code/types"
import { experimentDefault } from "@roo/experiments"
import type { ApiOptionsProps } from "../ApiOptions"

import SettingsView from "../SettingsView"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

// SettingsView hands the buffered api configuration to the provider section, so the
// save round trip can be observed without rendering the whole provider tree.
vi.mock("../ApiOptions", () => ({
	__esModule: true,
	default: ({
		apiConfiguration,
		setApiConfigurationField,
	}: Pick<ApiOptionsProps, "apiConfiguration" | "setApiConfigurationField">) => (
		<div data-testid="api-options">
			<span data-testid="received-strict">{String(apiConfiguration?.openAiStrictToolSchemas)}</span>
			<button
				data-testid="set-strict-true"
				onClick={() => setApiConfigurationField("openAiStrictToolSchemas", true)}
			/>
			<button
				data-testid="set-strict-false"
				onClick={() => setApiConfigurationField("openAiStrictToolSchemas", false)}
			/>
			<button
				data-testid="set-other-field"
				onClick={() => setApiConfigurationField("openAiBaseUrl", "https://example.test")}
			/>
			<span data-testid="received-responses">{String(apiConfiguration?.openAiUseResponsesApi)}</span>
			<button
				data-testid="set-responses-true"
				onClick={() => setApiConfigurationField("openAiUseResponsesApi", true)}
			/>
			<button
				data-testid="set-responses-false"
				onClick={() => setApiConfigurationField("openAiUseResponsesApi", false)}
			/>

			<span data-testid="received-ttl">{String(apiConfiguration?.promptCacheTtl)}</span>
			<button data-testid="set-ttl-1h" onClick={() => setApiConfigurationField("promptCacheTtl", "1h")} />
			<button
				data-testid="set-ttl-default"
				onClick={() => setApiConfigurationField("promptCacheTtl", undefined)}
			/>
		</div>
	),
}))
vi.mock("../ApiConfigManager", () => ({
	__esModule: true,
	default: ({ currentApiConfigName }: any) => (
		<div data-testid="api-config-management">
			<span>Current config: {currentApiConfigName}</span>
		</div>
	),
}))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeButton: ({ children, onClick, appearance, "data-testid": dataTestId }: any) =>
		appearance === "icon" ? (
			<button
				onClick={onClick}
				className="codicon codicon-close"
				aria-label="Remove command"
				data-testid={dataTestId}>
				<span className="codicon codicon-close" />
			</button>
		) : (
			<button onClick={onClick} data-appearance={appearance} data-testid={dataTestId}>
				{children}
			</button>
		),
	VSCodeCheckbox: ({ children, onChange, checked, disabled, "data-testid": dataTestId }: any) => (
		<label>
			<input
				type="checkbox"
				disabled={disabled}
				checked={checked}
				onChange={(e) => onChange({ target: { checked: e.target.checked } })}
				aria-label={typeof children === "string" ? children : undefined}
				data-testid={dataTestId}
			/>
			{children}
		</label>
	),
	VSCodeTextField: ({ value, onInput, placeholder, "data-testid": dataTestId }: any) => (
		<input
			type="text"
			value={value}
			onChange={(e) => onInput({ target: { value: e.target.value } })}
			placeholder={placeholder}
			data-testid={dataTestId}
		/>
	),
	VSCodeLink: ({ children, href }: any) => <a href={href || "#"}>{children}</a>,
	VSCodeRadio: ({ value, checked, onChange }: any) => (
		<input type="radio" value={value} checked={checked} onChange={onChange} />
	),
	VSCodeRadioGroup: ({ children, onChange }: any) => <div onChange={onChange}>{children}</div>,
	VSCodeTextArea: ({ value, onChange, rows, className, "data-testid": dataTestId }: any) => (
		<textarea
			value={value}
			onChange={onChange}
			rows={rows}
			className={className}
			data-testid={dataTestId}
			role="textbox"
		/>
	),
}))

vi.mock("../../../components/common/Tab", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../components/common/Tab")>()),
	Tab: ({ children }: any) => <div data-testid="tab-container">{children}</div>,
	TabHeader: ({ children }: any) => <div data-testid="tab-header">{children}</div>,
	TabList: ({ children, value, onValueChange, "data-testid": dataTestId }: any) => {
		// Store onValueChange in a global variable so TabTrigger can access it
		;(window as any).__onValueChange = onValueChange
		return (
			<div data-testid={dataTestId} data-value={value}>
				{children}
			</div>
		)
	},
	TabTrigger: ({ children, value, "data-testid": dataTestId, onClick, isSelected }: any) => {
		// This function simulates clicking on a tab and making its content visible
		const handleClick = () => {
			if (onClick) onClick()
			// Access onValueChange from the global variable
			const onValueChange = (window as any).__onValueChange
			if (onValueChange) onValueChange(value)
			// Make all tab contents invisible
			document.querySelectorAll("[data-tab-content]").forEach((el) => {
				;(el as HTMLElement).style.display = "none"
			})
			// Make this tab's content visible
			const tabContent = document.querySelector(`[data-tab-content="${value}"]`)
			if (tabContent) {
				;(tabContent as HTMLElement).style.display = "block"
			}
		}

		return (
			<button data-testid={dataTestId} data-value={value} data-selected={isSelected} onClick={handleClick}>
				{children}
			</button>
		)
	},
}))

vi.mock("@/components/ui", () => ({
	...vi.importActual("@/components/ui"),
	ToggleSwitch: ({ checked, onChange, "aria-label": ariaLabel, "data-testid": dataTestId }: any) => (
		<button role="switch" aria-checked={checked} aria-label={ariaLabel} data-testid={dataTestId} onClick={onChange}>
			Toggle
		</button>
	),
	Checkbox: ({ checked, onCheckedChange, id, className, ...props }: any) => (
		<input
			type="checkbox"
			checked={checked}
			onChange={(e) => onCheckedChange?.(e.target.checked)}
			id={id}
			className={className}
			{...props}
		/>
	),
	Textarea: ({ value, onChange, placeholder, id, className, ...props }: any) => (
		<textarea
			value={value}
			onChange={onChange}
			placeholder={placeholder}
			id={id}
			className={className}
			{...props}
		/>
	),
	Popover: ({ children }: any) => <div data-testid="popover">{children}</div>,
	PopoverTrigger: ({ children }: any) => <div data-testid="popover-trigger">{children}</div>,
	PopoverContent: ({ children }: any) => <div data-testid="popover-content">{children}</div>,
	Command: ({ children }: any) => <div data-testid="command">{children}</div>,
	CommandInput: ({ value, onValueChange }: any) => (
		<input data-testid="command-input" value={value} onChange={(e) => onValueChange(e.target.value)} />
	),
	CommandGroup: ({ children }: any) => <div data-testid="command-group">{children}</div>,
	CommandItem: ({ children, onSelect }: any) => (
		<div data-testid="command-item" onClick={onSelect}>
			{children}
		</div>
	),
	CommandList: ({ children }: any) => <div data-testid="command-list">{children}</div>,
	CommandEmpty: ({ children }: any) => <div data-testid="command-empty">{children}</div>,
	Slider: ({ value, onValueChange, "data-testid": dataTestId }: any) => (
		<input
			type="range"
			value={value?.[0] ?? 0}
			onChange={(e) => onValueChange?.([parseFloat(e.target.value)])}
			data-testid={dataTestId}
		/>
	),
	Button: ({ children, onClick, variant, className, "data-testid": dataTestId }: any) => (
		<button onClick={onClick} data-variant={variant} className={className} data-testid={dataTestId}>
			{children}
		</button>
	),
	StandardTooltip: ({ children, content }: any) => <div title={content}>{children}</div>,
	Input: ({ value, onChange, onFocus, placeholder, "data-testid": dataTestId }: any) => (
		<input
			type="text"
			value={value}
			onChange={onChange}
			onFocus={onFocus}
			placeholder={placeholder}
			data-testid={dataTestId}
		/>
	),
	Select: ({ children, value, onValueChange }: any) => (
		<div data-testid="select" data-value={value}>
			<button onClick={() => onValueChange && onValueChange("test-change")}>{value}</button>
			{children}
		</div>
	),
	SelectContent: ({ children }: any) => <div data-testid="select-content">{children}</div>,
	SelectGroup: ({ children }: any) => <div data-testid="select-group">{children}</div>,
	SelectItem: ({ children, value }: any) => (
		<div data-testid={`select-item-${value}`} data-value={value}>
			{children}
		</div>
	),
	SelectTrigger: ({ children }: any) => <div data-testid="select-trigger">{children}</div>,
	SelectValue: ({ placeholder }: any) => <div data-testid="select-value">{placeholder}</div>,
	SearchableSelect: ({ value, onValueChange, options, placeholder }: any) => (
		<select value={value} onChange={(e) => onValueChange(e.target.value)} data-testid="searchable-select">
			{placeholder && <option value="">{placeholder}</option>}
			{options?.map((opt: any) => (
				<option key={opt.value} value={opt.value}>
					{opt.label}
				</option>
			))}
		</select>
	),
	AlertDialog: ({ children, open }: any) => (
		<div data-testid="alert-dialog" data-open={open}>
			{children}
		</div>
	),
	AlertDialogContent: ({ children }: any) => <div data-testid="alert-dialog-content">{children}</div>,
	AlertDialogHeader: ({ children }: any) => <div data-testid="alert-dialog-header">{children}</div>,
	AlertDialogTitle: ({ children }: any) => <div data-testid="alert-dialog-title">{children}</div>,
	AlertDialogDescription: ({ children }: any) => <div data-testid="alert-dialog-description">{children}</div>,
	AlertDialogFooter: ({ children }: any) => <div data-testid="alert-dialog-footer">{children}</div>,
	AlertDialogAction: ({ children, onClick }: any) => (
		<button data-testid="alert-dialog-action" onClick={onClick}>
			{children}
		</button>
	),
	AlertDialogCancel: ({ children, onClick }: any) => (
		<button data-testid="alert-dialog-cancel" onClick={onClick}>
			{children}
		</button>
	),
	// Add Collapsible components
	Collapsible: ({ children, open }: any) => (
		<div className="collapsible-mock" data-open={open}>
			{children}
		</div>
	),
	CollapsibleTrigger: ({ children, className, onClick }: any) => (
		<div className={`collapsible-trigger-mock ${className || ""}`} onClick={onClick}>
			{children}
		</div>
	),
	CollapsibleContent: ({ children, className }: any) => (
		<div className={`collapsible-content-mock ${className || ""}`}>{children}</div>
	),
	Dialog: ({ children, ...props }: any) => (
		<div data-testid="dialog" {...props}>
			{children}
		</div>
	),
	DialogContent: ({ children, ...props }: any) => (
		<div data-testid="dialog-content" {...props}>
			{children}
		</div>
	),
	DialogHeader: ({ children, ...props }: any) => (
		<div data-testid="dialog-header" {...props}>
			{children}
		</div>
	),
	DialogTitle: ({ children, ...props }: any) => (
		<div data-testid="dialog-title" {...props}>
			{children}
		</div>
	),
	DialogDescription: ({ children, ...props }: any) => (
		<div data-testid="dialog-description" {...props}>
			{children}
		</div>
	),
	DialogFooter: ({ children, ...props }: any) => (
		<div data-testid="dialog-footer" {...props}>
			{children}
		</div>
	),
}))

// Mock window.postMessage to trigger state hydration
const mockPostMessage = (state: any) => {
	window.postMessage(
		{
			type: "state",
			state: {
				version: "1.0.0",
				clineMessages: [],
				taskHistory: [],
				shouldShowAnnouncement: false,
				allowedCommands: [],
				alwaysAllowExecute: false,
				alwaysDenyUnapprovedCommands: false,
				ttsEnabled: false,
				ttsSpeed: 1,
				soundEnabled: false,
				soundVolume: 0.5,
				...state,
			},
		},
		"*",
	)
}

const renderSettingsView = (initialState: any = {}) => {
	const onDone = vi.fn()

	const result = renderWithExtensionState(<SettingsView onDone={onDone} />)

	// Hydrate initial state.
	act(() => {
		mockPostMessage(initialState)
	})

	// Helper function to activate a tab and ensure its content is visible
	const activateTab = (tabId: string) => {
		// Skip trying to find and click the tab, just directly render with the target section
		// This bypasses the actual tab clicking mechanism but ensures the content is shown
		result.rerender(<SettingsView onDone={onDone} targetSection={tabId} />)
	}

	// Helper to get elements within the settings content (not the indexing container)
	const getSettingsContent = () => screen.getByTestId("settings-content")

	return { onDone, activateTab, getSettingsContent }
}

describe("SettingsView - Sound Settings", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("initializes with tts disabled by default", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		const ttsCheckbox = within(content).getByTestId("tts-enabled-checkbox")
		expect(ttsCheckbox).not.toBeChecked()

		// Speed slider should not be visible when tts is disabled
		expect(within(content).queryByTestId("tts-speed-slider")).not.toBeInTheDocument()
	})

	it("initializes with sound disabled by default", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		const soundCheckbox = within(content).getByTestId("sound-enabled-checkbox")
		expect(soundCheckbox).not.toBeChecked()

		// Volume slider should not be visible when sound is disabled
		expect(within(content).queryByTestId("sound-volume-slider")).not.toBeInTheDocument()
	})

	it("toggles tts setting and sends message to VSCode", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		const ttsCheckbox = within(content).getByTestId("tts-enabled-checkbox")

		// Enable tts
		fireEvent.click(ttsCheckbox)
		expect(ttsCheckbox).toBeChecked()

		// Click Save to save settings
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					ttsEnabled: true,
				}),
			}),
		)
	})

	it("toggles sound setting and sends message to VSCode", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		const soundCheckbox = within(content).getByTestId("sound-enabled-checkbox")

		// Enable sound
		fireEvent.click(soundCheckbox)
		expect(soundCheckbox).toBeChecked()

		// Click Save to save settings
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					soundEnabled: true,
				}),
			}),
		)
	})

	it.each([true, false, undefined])("buffers the output collapse preference (%s) until Save", (savedValue) => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="terminal" />, {
			state: { collapseCommandOutputByDefault: savedValue, terminalShellIntegrationDisabled: true },
		})
		const checkbox = within(screen.getByTestId("settings-content")).getByTestId(
			"terminal-collapse-command-output-checkbox",
		)
		expect(checkbox).toHaveProperty("checked", savedValue ?? false)
		vi.mocked(vscode.postMessage).mockClear()
		fireEvent.click(checkbox)
		expect(checkbox).toHaveProperty("checked", !(savedValue ?? false))
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateSettings" }))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					collapseCommandOutputByDefault: !(savedValue ?? false),
					terminalShellIntegrationDisabled: true,
				}),
			}),
		)
	})

	it("keeps the buffered collapse preference during an unrelated live state refresh", async () => {
		const { getSettingsContent, activateTab } = renderSettingsView({ settingsImportedAt: "initial-collapse-state" })
		activateTab("terminal")
		const checkbox = await within(getSettingsContent()).findByTestId("terminal-collapse-command-output-checkbox")
		fireEvent.click(checkbox)
		act(() =>
			mockPostMessage({ collapseCommandOutputByDefault: false, settingsImportedAt: "initial-collapse-state" }),
		)
		expect(checkbox).toHaveProperty("checked", true)
		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ collapseCommandOutputByDefault: true }),
			}),
		)
	})
	it("saves the selected chat font size and persists null on reset", () => {
		const { activateTab, getSettingsContent } = renderSettingsView()

		activateTab("ui")

		const content = getSettingsContent()
		const slider = within(content).getByTestId("chat-font-size-slider")

		// Pick a size, then Save — the boundary should forward it to the host.
		fireEvent.change(slider, { target: { value: "18" } })
		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ chatFontSize: 18 }),
			}),
		)

		// Reset clears the override; it is persisted as null (not undefined).
		fireEvent.click(within(getSettingsContent()).getByTestId("chat-font-size-reset"))
		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ chatFontSize: null }),
			}),
		)
	})

	describe("time and date settings", () => {
		const savedSettings = () => {
			const save = vi
				.mocked(vscode.postMessage)
				.mock.calls.map((call) => call[0])
				.filter((message) => message.type === "updateSettings")
				.at(-1)
			return save?.updatedSettings as Record<string, unknown>
		}

		it("saves the defaults when nothing was ever set, so an unset value cannot hide a lost one", () => {
			const { activateTab } = renderSettingsView()
			activateTab("language")

			// Make a change elsewhere so Save is available.
			fireEvent.click(screen.getByTestId("time-format-12h"))
			fireEvent.click(screen.getByTestId("time-format-auto"))
			fireEvent.click(screen.getByTestId("save-button"))

			expect(savedSettings()).toMatchObject({ timeFormat: "auto", dateFormat: "auto", showRelativeTimes: true })
		})

		it("saves explicit non-default values, including showRelativeTimes: false", () => {
			const { activateTab } = renderSettingsView()
			activateTab("language")

			fireEvent.click(screen.getByTestId("time-format-24h"))
			fireEvent.click(screen.getByTestId("relative-times-checkbox"))
			fireEvent.click(screen.getByTestId("save-button"))

			expect(savedSettings()).toMatchObject({ timeFormat: "24h", showRelativeTimes: false })
		})

		it("shows English as the display language when none is stored", async () => {
			const { activateTab, getSettingsContent } = renderSettingsView({
				language: undefined,
				settingsImportedAt: "no-stored-language",
			})
			activateTab("language")

			// The select is mocked in this spec: it shows the value it was given in a button before its trigger.
			await waitFor(() =>
				expect(within(getSettingsContent()).getAllByTestId("select-trigger").length).toBeGreaterThan(0),
			)
			const shownValue = within(getSettingsContent()).getAllByTestId("select-trigger")[0].previousElementSibling
			expect(shownValue?.textContent).toBe("en")
		})

		it("shows the values it was given when the tab opens, and keeps edits buffered until Save", async () => {
			const { activateTab } = renderSettingsView({
				timeFormat: "24h",
				dateFormat: "ymd",
				showRelativeTimes: false,
				// Marks the state as imported, which is how a test seeds the buffered (cached) settings.
				settingsImportedAt: "initial-time-settings",
			})
			activateTab("language")

			// The state arrives by message, so wait for it to reach the screen.
			await waitFor(() => expect(screen.getByTestId("time-format-24h")).toHaveAttribute("aria-checked", "true"))
			expect((screen.getByTestId("relative-times-checkbox") as HTMLInputElement).checked).toBe(false)

			// An edit changes the screen but is not sent until Save.
			vi.mocked(vscode.postMessage).mockClear()
			fireEvent.click(screen.getByTestId("time-format-12h"))
			expect(screen.getByTestId("time-format-12h")).toHaveAttribute("aria-checked", "true")
			expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateSettings" }))
		})
	})

	it("saves fallback defaults for checkpoint and terminal settings", async () => {
		const { activateTab, getSettingsContent } = renderSettingsView({
			enableCheckpoints: undefined,
			checkpointTimeout: undefined,
			terminalShellIntegrationTimeout: undefined,
			settingsImportedAt: new Date().toISOString(),
		})

		activateTab("notifications")
		const content = getSettingsContent()
		fireEvent.click(await within(content).findByTestId("sound-enabled-checkbox"))
		fireEvent.click(screen.getByTestId("save-button"))

		await waitFor(() =>
			expect(vscode.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "updateSettings",
					updatedSettings: expect.objectContaining({
						soundEnabled: true,
						enableCheckpoints: false,
						checkpointTimeout: DEFAULT_CHECKPOINT_TIMEOUT_SECONDS,
						terminalShellIntegrationTimeout: 30_000,
					}),
				}),
			),
		)
	})

	it("shows tts slider when sound is enabled", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		// Enable tts
		const ttsCheckbox = within(content).getByTestId("tts-enabled-checkbox")
		fireEvent.click(ttsCheckbox)

		// Speed slider should be visible
		const speedSlider = within(content).getByTestId("tts-speed-slider")
		expect(speedSlider).toBeInTheDocument()
		expect(speedSlider).toHaveValue("1")
	})

	it("shows volume slider when sound is enabled", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		// Enable sound
		const soundCheckbox = within(content).getByTestId("sound-enabled-checkbox")
		fireEvent.click(soundCheckbox)

		// Volume slider should be visible
		const volumeSlider = within(content).getByTestId("sound-volume-slider")
		expect(volumeSlider).toBeInTheDocument()
		expect(volumeSlider).toHaveValue("0.5")
	})

	it("updates speed and sends message to VSCode when slider changes", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		// Enable tts
		const ttsCheckbox = within(content).getByTestId("tts-enabled-checkbox")
		fireEvent.click(ttsCheckbox)

		// Change speed
		const speedSlider = within(content).getByTestId("tts-speed-slider")
		fireEvent.change(speedSlider, { target: { value: "0.75" } })

		// Click Save to save settings
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		// Verify message sent to VSCode
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					ttsSpeed: 0.75,
				}),
			}),
		)
	})

	it("updates volume and sends message to VSCode when slider changes", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the notifications tab
		activateTab("notifications")

		const content = getSettingsContent()
		// Enable sound
		const soundCheckbox = within(content).getByTestId("sound-enabled-checkbox")
		fireEvent.click(soundCheckbox)

		// Change volume
		const volumeSlider = within(content).getByTestId("sound-volume-slider")
		fireEvent.change(volumeSlider, { target: { value: "0.75" } })

		// Click Save to save settings
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		// Verify message sent to VSCode
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					soundVolume: 0.75,
				}),
			}),
		)
	})
})

describe("SettingsView - API Configuration", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("renders ApiConfigManagement with correct props", () => {
		renderSettingsView()

		expect(screen.getByTestId("api-config-management")).toBeInTheDocument()
	})
})

describe("SettingsView - Allowed Commands", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("shows allowed commands section when alwaysAllowExecute is enabled", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)
		// Verify allowed commands section appears
		expect(within(content).getByTestId("allowed-commands-heading")).toBeInTheDocument()
		expect(within(content).getByTestId("command-input")).toBeInTheDocument()
	})

	it("adds new command to the list", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Add a new command
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })

		const addButton = within(content).getByTestId("add-command-button")
		fireEvent.click(addButton)

		// Verify command was added
		expect(within(content).getByText("npm test")).toBeInTheDocument()

		// Adding a command must NOT persist before Save; it only buffers in cachedState.
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ allowedCommands: ["npm test"] }),
			}),
		)
	})

	it("sends the lists displayed at open as the save baseline, unmoved by an in-flight list edit", () => {
		// The save path tells "user deleted this" from "the file gained this" with the
		// baseline. The payload therefore carries what the dialog displayed before this
		// save. It carries neither the submitted list nor the committed value.
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				allowedCommands: ["git"],
				globalAllowedCommands: [],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
			},
		})

		const content = screen.getByTestId("settings-content")
		// An in-flight addition lands in the edit buffer only.
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(within(content).getByTestId("add-command-button"))

		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				commandListBaseline: {
					allowedCommands: ["git"],
					deniedCommands: [],
					workspaceAllowedCommands: ["git"],
					workspaceDeniedCommands: [],
					// The global layer the dialog showed beside those lists.
					globalAllowedCommands: [],
					globalDeniedCommands: [],
				},
				updatedSettings: expect.objectContaining({ allowedCommands: ["git", "npm test"] }),
			}),
		)
	})

	it("sends only the workspace layer's share of the displayed lists, not the global entries", () => {
		// The dialog shows the merged pair plus the global layer it was composed from.
		// A global entry appears in both, so it is not workspace-layer display state.
		// The save needs the difference, and the payload carries it per key.
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				allowedCommands: ["git", "docker"],
				deniedCommands: ["rm -rf"],
				globalAllowedCommands: ["git"],
				globalDeniedCommands: ["rm -rf"],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: true,
			},
		})

		const content = screen.getByTestId("settings-content")
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(within(content).getByTestId("add-command-button"))

		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				commandListBaseline: expect.objectContaining({
					allowedCommands: ["git", "docker"],
					deniedCommands: ["rm -rf"],
					// "git" is the global entry the merged list carries too.
					workspaceAllowedCommands: ["docker"],
					workspaceDeniedCommands: [],
				}),
			}),
		)
	})

	it("carries the gate displayed as on in the save baseline", () => {
		// The save path compares this flag against the gate at write time. With it on,
		// baseline entries are known state, so a gate flip cannot
		// reclassify a shown entry as a new global promotion.
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				allowedCommands: ["git"],
				globalAllowedCommands: [],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: true,
			},
		})

		const content = screen.getByTestId("settings-content")
		// A dirty list edit enables the save button.
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(within(content).getByTestId("add-command-button"))

		fireEvent.click(screen.getByTestId("save-button"))

		// The request id marks the save the host must answer, which is the save whose
		// settle reads the edit tracking. The gate reaches the host through the
		// baseline's third slot alone.
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				requestId: expect.any(String),
				commandListBaseline: {
					allowedCommands: ["git"],
					deniedCommands: [],
					workspaceCommandListsEnabled: true,
					workspaceAllowedCommands: ["git"],
					workspaceDeniedCommands: [],
					globalAllowedCommands: [],
					globalDeniedCommands: [],
				},
				updatedSettings: expect.not.objectContaining({
					workspaceCommandListsEnabled: expect.anything(),
				}),
			}),
		)
	})

	it("keeps the stamped gate paired with held-back lists when the gate flips during a buffered edit", async () => {
		// An external post flips the gate during a list edit. The lists are held back,
		// so the baseline must keep the gate they were displayed under. Posting the
		// flipped gate would reclassify a shown entry as a new global promotion.
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				allowedCommands: ["git"],
				globalAllowedCommands: [],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: true,
			},
		})

		const content = screen.getByTestId("settings-content")
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(within(content).getByTestId("add-command-button"))

		await act(async () => {
			mockPostMessage({
				allowedCommands: ["git", "curl"],
				globalAllowedCommands: [],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: false,
			})
			await new Promise((resolve) => setTimeout(resolve, 0))
		})

		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				commandListBaseline: {
					allowedCommands: ["git"],
					deniedCommands: [],
					workspaceCommandListsEnabled: true,
					workspaceAllowedCommands: ["git"],
					workspaceDeniedCommands: [],
					// The gate flipped during the held-back edit, but the lists and the
					// global layer they were displayed beside are the stamped ones.
					globalAllowedCommands: [],
					globalDeniedCommands: [],
				},
			}),
		)
	})

	it("sends the merged gate with the merged lists when no list edit is in flight", async () => {
		// With no in-flight edit the merge adopts the posted lists and the gate, so
		// the baseline describes the new state.
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				allowedCommands: ["git"],
				globalAllowedCommands: [],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: false,
			},
		})

		await act(async () => {
			mockPostMessage({
				allowedCommands: ["git", "curl"],
				globalAllowedCommands: [],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: true,
			})
			await new Promise((resolve) => setTimeout(resolve, 0))
		})

		// A non-list edit makes the save button live without claiming ownership of the lists.
		const content = screen.getByTestId("settings-content")
		fireEvent.click(within(content).getByTestId("always-allow-execute-toggle"))

		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				commandListBaseline: {
					allowedCommands: ["git", "curl"],
					deniedCommands: [],
					workspaceCommandListsEnabled: true,
					workspaceAllowedCommands: ["git", "curl"],
					workspaceDeniedCommands: [],
					globalAllowedCommands: [],
					globalDeniedCommands: [],
				},
				updatedSettings: expect.objectContaining({ allowedCommands: ["git", "curl"] }),
			}),
		)
	})

	it("carries the gate displayed as off in the save baseline without persisting it", () => {
		// The dialog shows the host's gate but never writes it, so the flag reaches
		// the save path through the baseline only, not the settings payload.
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				allowedCommands: ["git"],
				globalAllowedCommands: ["git"],
				globalDeniedCommands: [],
				alwaysAllowExecute: true,
				workspaceCommandListsEnabled: false,
			},
		})

		const content = screen.getByTestId("settings-content")
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(within(content).getByTestId("add-command-button"))

		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				commandListBaseline: {
					allowedCommands: ["git"],
					deniedCommands: [],
					workspaceCommandListsEnabled: false,
					// With the gate off the workspace layer was not on screen, and the merged
					// list equals the global layer, so the derived share is empty.
					workspaceAllowedCommands: [],
					workspaceDeniedCommands: [],
					// The global layer itself is still posted, and it holds the entry.
					globalAllowedCommands: ["git"],
					globalDeniedCommands: [],
				},
				updatedSettings: expect.not.objectContaining({ workspaceCommandListsEnabled: expect.anything() }),
			}),
		)
	})

	it("removes command from the list", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Add a command
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		const addButton = within(content).getByTestId("add-command-button")
		fireEvent.click(addButton)

		// Remove the command
		const removeButton = within(content).getByTestId("remove-command-0")
		fireEvent.click(removeButton)

		// Verify command was removed
		expect(within(content).queryByText("npm test")).not.toBeInTheDocument()

		// Removing a command must NOT persist before Save; it only buffers in cachedState.
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ allowedCommands: expect.anything() }),
			}),
		)
	})

	describe("SettingsView - Tab Navigation", () => {
		beforeEach(() => {
			vi.clearAllMocks()
		})

		it("renders with providers tab active by default", () => {
			renderSettingsView()

			// Check that the tab list is rendered
			const tabList = screen.getByTestId("settings-tab-list")
			expect(tabList).toBeInTheDocument()

			// Check that providers content is visible
			expect(screen.getByTestId("api-config-management")).toBeInTheDocument()
		})

		it("shows unsaved changes dialog when clicking Done with unsaved changes", () => {
			// Render once and get the activateTab helper
			const { activateTab, getSettingsContent } = renderSettingsView()

			// Activate the notifications tab
			activateTab("notifications")

			const content = getSettingsContent()
			// Make a change to create unsaved changes
			const soundCheckbox = within(content).getByTestId("sound-enabled-checkbox")
			fireEvent.click(soundCheckbox)

			// Click the Done button
			const doneButton = screen.getByText("settings:common.done")
			fireEvent.click(doneButton)

			// Check that unsaved changes dialog is shown
			expect(screen.getByText("settings:unsavedChangesDialog.title")).toBeInTheDocument()
		})
	})
})

describe("SettingsView - Duplicate Commands", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("prevents duplicate commands", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Add a command twice
		const input = within(content).getByTestId("command-input")
		const addButton = within(content).getByTestId("add-command-button")

		// First addition
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(addButton)

		// Second addition attempt
		fireEvent.change(input, { target: { value: "npm test" } })
		fireEvent.click(addButton)

		// Verify command appears only once in active tab
		const commands = within(content).getAllByText("npm test")
		expect(commands).toHaveLength(1)
	})

	it("saves allowed commands when clicking Save", () => {
		// Render once and get the activateTab helper
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Add a command
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		const addButton = within(content).getByTestId("add-command-button")
		fireEvent.click(addButton)

		// Click Save
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		// Verify VSCode messages were sent
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					allowedCommands: ["npm test"],
				}),
			}),
		)
	})

	it("reverts and does not persist allowed commands when discarding unsaved changes", () => {
		// Render once and get the activateTab helper
		const { onDone, activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Add a command (buffers into cachedState, must not persist yet)
		const input = within(content).getByTestId("command-input")
		fireEvent.change(input, { target: { value: "npm test" } })
		const addButton = within(content).getByTestId("add-command-button")
		fireEvent.click(addButton)

		// Verify the command was buffered and rendered before discarding it
		expect(within(content).getByText("npm test")).toBeInTheDocument()

		// Click Done, which opens the unsaved-changes dialog since a change is detected
		const doneButton = screen.getByText("settings:common.done")
		fireEvent.click(doneButton)

		// Confirm discard
		const discardButton = screen.getByTestId("alert-dialog-action")
		fireEvent.click(discardButton)

		// Discarding must never persist the buffered command edit
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ allowedCommands: ["npm test"] }),
			}),
		)

		// The buffered edit must be reverted before leaving Settings
		expect(within(getSettingsContent()).queryByText("npm test")).not.toBeInTheDocument()
		expect(onDone).toHaveBeenCalledTimes(1)
	})
})

describe("SettingsView - Experimental Settings", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("includes the dynamic thinking effort toggle in the updateSettings payload on save", () => {
		const { activateTab, getSettingsContent } = renderSettingsView({ experiments: experimentDefault })
		activateTab("experimental")
		const content = getSettingsContent()
		const label = within(content).getByText("settings:experimental.DYNAMIC_THINKING_EFFORT.name").closest("label")!
		const checkbox = within(label).getByRole("checkbox")
		expect(checkbox).not.toBeChecked()
		fireEvent.click(checkbox)
		// The toggle only buffers the edit in cachedState. Nothing may reach the
		// extension host before Save, or a discarded edit would persist.
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateSettings" }))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					experiments: expect.objectContaining({ dynamicThinkingEffort: true }),
				}),
			}),
		)
	})

	it("persists the unset representation of dynamicThinkingEffort as false on save", () => {
		const experiments: Record<string, boolean> = { ...experimentDefault }
		delete experiments.dynamicThinkingEffort
		const { activateTab, getSettingsContent } = renderSettingsView({ experiments })
		activateTab("experimental")
		const content = getSettingsContent()
		const label = within(content).getByText("settings:experimental.DYNAMIC_THINKING_EFFORT.name").closest("label")!
		const checkbox = within(label).getByRole("checkbox")
		expect(checkbox).not.toBeChecked()
		fireEvent.click(checkbox)
		fireEvent.click(checkbox)
		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					experiments: expect.objectContaining({ dynamicThinkingEffort: false }),
				}),
			}),
		)
	})

	// The false case has to survive being loaded, not only being toggled: an
	// explicit hydrated false must come back unchanged in the payload when the
	// edit the user actually made is a different experiment.
	it("keeps a hydrated false dynamicThinkingEffort in the payload when another experiment is edited", () => {
		const { activateTab, getSettingsContent } = renderSettingsView({
			experiments: { ...experimentDefault, dynamicThinkingEffort: false },
		})
		activateTab("experimental")
		const content = getSettingsContent()
		const effortLabel = within(content)
			.getByText("settings:experimental.DYNAMIC_THINKING_EFFORT.name")
			.closest("label")!
		const effortCheckbox = within(effortLabel).getByRole("checkbox")
		expect(effortCheckbox).not.toBeChecked()

		const focusLabel = within(content)
			.getByText("settings:experimental.PREVENT_FOCUS_DISRUPTION.name")
			.closest("label")!
		const focusCheckbox = within(focusLabel).getByRole("checkbox")
		expect(focusCheckbox).not.toBeChecked()
		fireEvent.click(focusCheckbox)
		expect(focusCheckbox).toBeChecked()

		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					experiments: expect.objectContaining({
						dynamicThinkingEffort: false,
						preventFocusDisruption: true,
					}),
				}),
			}),
		)
	})
})

describe("SettingsView - Blanket Auto-Deny", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	// Completes the persisted-setting round trip required by the repo's
	// AGENTS.md "Persisted Setting Checklist" for the blanket auto-deny
	// toggle: UI binding buffers in cachedState, and only Save persists the
	// value to the extension host.
	it("saves the blanket auto-deny toggle when clicking Save", () => {
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute to reveal the execute section
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Enable blanket auto-deny
		const autoDenyCheckbox = within(content).getByTestId("auto-deny-unapproved-checkbox")
		fireEvent.click(autoDenyCheckbox)
		expect(autoDenyCheckbox).toBeChecked()

		// Click Save to save settings
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					alwaysDenyUnapprovedCommands: true,
				}),
			}),
		)
	})

	it("posts blanket auto-deny as false when the setting is unset", () => {
		// The submit path coerces an omitted setting to false
		// (`alwaysDenyUnapprovedCommands ?? false`) rather than omitting the
		// key, so the host always receives an explicit boolean.
		const { activateTab, getSettingsContent } = renderSettingsView({
			alwaysDenyUnapprovedCommands: undefined,
		})

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute to reveal the execute section; the
		// auto-deny toggle stays un-checked.
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)
		expect(within(content).getByTestId("auto-deny-unapproved-checkbox")).not.toBeChecked()

		// Click Save to save settings
		const saveButton = screen.getByTestId("save-button")
		fireEvent.click(saveButton)

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({
					alwaysDenyUnapprovedCommands: false,
				}),
			}),
		)
	})

	it("buffers the blanket auto-deny toggle until Save", () => {
		const { activateTab, getSettingsContent } = renderSettingsView()

		// Activate the autoApprove tab
		activateTab("autoApprove")

		const content = getSettingsContent()
		// Enable always allow execute to reveal the execute section
		const executeCheckbox = within(content).getByTestId("always-allow-execute-toggle")
		fireEvent.click(executeCheckbox)

		// Toggle blanket auto-deny on
		const autoDenyCheckbox = within(content).getByTestId("auto-deny-unapproved-checkbox")
		fireEvent.click(autoDenyCheckbox)
		expect(autoDenyCheckbox).toBeChecked()

		// Toggling must NOT persist before Save; it only buffers in cachedState.
		expect(vscode.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ alwaysDenyUnapprovedCommands: true }),
			}),
		)

		// Save now persists the buffered value.
		fireEvent.click(screen.getByTestId("save-button"))

		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ alwaysDenyUnapprovedCommands: true }),
			}),
		)
	})
})

describe("SettingsView - cross-mode subtask override save round trip", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("finds the cross-mode setting in Settings search when Subtasks is off", async () => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} />, { state: { alwaysAllowSubtasks: false } })

		const search = screen.getByTestId("settings-search-input")
		fireEvent.focus(search)
		fireEvent.change(search, { target: { value: "crossMode.label" } })

		fireEvent.click(await screen.findByRole("option", { name: /settings:autoApprove.subtasks/ }))

		const row = screen.getByRole("group", { name: "settings:autoApprove.subtasks.crossMode.label" })
		await waitFor(() => expect(row).toHaveClass("settings-highlight"))
		expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "center", behavior: "smooth" })
		await waitFor(() => expect(row).not.toHaveClass("settings-highlight"), { timeout: 2500 })
	})

	it("focuses the linked setting once when Subtasks is off", async () => {
		renderWithExtensionState(
			<SettingsView
				onDone={vi.fn()}
				targetSection="autoApprove"
				targetSettingId="auto-approve-subtasks-cross-mode"
			/>,
			{ state: { alwaysAllowSubtasks: false } },
		)

		const override = screen.getByTestId("always-allow-cross-mode-subtasks-checkbox")
		const row = screen.getByRole("group", { name: "settings:autoApprove.subtasks.crossMode.label" })
		const focus = vi.fn()
		row.focus = focus
		expect(override).toBeDisabled()
		expect(row).toContainElement(override)
		expect(row).toHaveAttribute("tabindex", "-1")
		await waitFor(() => expect(focus).toHaveBeenCalledWith({ preventScroll: true }))
		const scroll = vi.mocked(Element.prototype.scrollIntoView)
		expect(scroll.mock.contexts).toContain(row)
		scroll.mockClear()

		fireEvent.click(screen.getByRole("button", { name: "settings:sections.notifications" }))
		expect(screen.getByTestId("sound-enabled-checkbox")).toBeVisible()
		fireEvent.click(screen.getByRole("button", { name: "settings:sections.autoApprove" }))
		await act(async () => {
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
		})
		expect(screen.getByTestId("always-allow-cross-mode-subtasks-checkbox")).toBeVisible()
		expect(scroll.mock.contexts).not.toContain(
			screen.getByRole("group", { name: "settings:autoApprove.subtasks.crossMode.label" }),
		)
	})

	it.each([
		{ initial: undefined, toggle: false, saved: false },
		{ initial: undefined, toggle: true, saved: true },
		{ initial: true, toggle: true, saved: false },
	])("saves $saved with initial value $initial and toggle $toggle", ({ initial, toggle, saved }) => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="autoApprove" />, {
			state: {
				alwaysAllowSubtasks: true,
				alwaysAllowCrossModeSubtasks: initial,
			},
		})

		const override = within(screen.getByTestId("settings-content")).getByTestId(
			"always-allow-cross-mode-subtasks-checkbox",
		)
		expect(override).toHaveProperty("checked", initial ?? false)
		if (toggle) {
			fireEvent.click(override)
		}
		expect(override).toHaveProperty("checked", saved)
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateSettings" }))

		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "updateSettings",
				updatedSettings: expect.objectContaining({ alwaysAllowCrossModeSubtasks: saved }),
			}),
		)
	})
})

describe("SettingsView - openAiStrictToolSchemas save round trip", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	const renderWithConfig = (apiConfiguration: ProviderSettings) => {
		const onDone = vi.fn()
		renderWithExtensionState(<SettingsView onDone={onDone} targetSection={"providers"} />, {
			state: { currentApiConfigName: "test-config", apiConfiguration },
		})
	}

	const posted = () =>
		vi
			.mocked(vscode.postMessage)
			.mock.calls.map((call) => call[0])
			.find((message) => message?.type === "upsertApiConfiguration")

	it("restores the control from a loaded API configuration", () => {
		// The control must show the stored value rather than the display default, so
		// a saved false survives a reload.
		renderWithConfig({ openAiStrictToolSchemas: false })
		expect(screen.getByTestId("received-strict").textContent).toBe("false")
	})

	it("buffers the change and persists it only on Save", () => {
		renderWithConfig({ openAiStrictToolSchemas: true })
		fireEvent.click(screen.getByTestId("set-strict-false"))
		// Toggling buffers in cachedState; nothing is persisted before Save.
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "upsertApiConfiguration" }))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(posted()).toEqual(
			expect.objectContaining({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: expect.objectContaining({ openAiStrictToolSchemas: false }),
			}),
		)
	})

	it("persists a toggled-on value as true in the upsert payload", () => {
		// The save path must carry the value the user set, not only the loaded one:
		// toggling on from a stored false and saving has to put true in the payload.
		renderWithConfig({ openAiStrictToolSchemas: false })
		fireEvent.click(screen.getByTestId("set-strict-true"))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(posted()?.apiConfiguration?.openAiStrictToolSchemas).toBe(true)
	})

	it("saves a loaded false back as false when toggled on and off again", () => {
		renderWithConfig({ openAiStrictToolSchemas: false })
		fireEvent.click(screen.getByTestId("set-strict-true"))
		fireEvent.click(screen.getByTestId("set-strict-false"))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(posted()?.apiConfiguration?.openAiStrictToolSchemas).toBe(false)
	})

	it("leaves an unset value unset instead of writing the display default", () => {
		// The control shows the display default, but saving must not materialise it:
		// a config that never stored the setting stays unset.
		renderWithConfig({})
		expect(screen.getByTestId("received-strict").textContent).toBe("undefined")
		// Make a change elsewhere so Save is enabled, then save.
		fireEvent.click(screen.getByTestId("set-other-field"))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(posted()?.apiConfiguration?.openAiBaseUrl).toBe("https://example.test")
		expect(posted()?.apiConfiguration?.openAiStrictToolSchemas).toBeUndefined()
	})
})

describe("SettingsView - promptCacheTtl save round trip", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	const renderWithConfig = (apiConfiguration: ProviderSettings) => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection={"providers"} />, {
			state: { currentApiConfigName: "test-config", apiConfiguration },
		})
	}

	const posted = () =>
		vi
			.mocked(vscode.postMessage)
			.mock.calls.map((call) => call[0])
			.find((message) => message?.type === "upsertApiConfiguration")

	it("restores a saved 1h from a loaded API configuration", () => {
		// The saved value must survive a reload rather than reverting to the display
		// default, which is what the "control reverts visually" regression looks like.
		renderWithConfig({ promptCacheTtl: "1h" })

		expect(screen.getByTestId("received-ttl").textContent).toBe("1h")
	})

	it("shows an unset knob as unset, not as a stored 5m", () => {
		renderWithConfig({})

		expect(screen.getByTestId("received-ttl").textContent).toBe("undefined")
	})

	it("buffers the change and persists 1h only on Save", () => {
		renderWithConfig({})
		fireEvent.click(screen.getByTestId("set-ttl-1h"))

		// Toggling buffers in cachedState; nothing is persisted before Save.
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "upsertApiConfiguration" }))

		fireEvent.click(screen.getByTestId("save-button"))

		expect(posted()).toEqual(
			expect.objectContaining({
				type: "upsertApiConfiguration",
				text: "test-config",
				apiConfiguration: expect.objectContaining({ promptCacheTtl: "1h" }),
			}),
		)
	})

	it("persists a return to the default as absence, not as an explicit 5m", () => {
		renderWithConfig({ promptCacheTtl: "1h" })
		fireEvent.click(screen.getByTestId("set-ttl-default"))
		fireEvent.click(screen.getByTestId("save-button"))

		// Consumers apply the vendor default, so the payload must not carry "5m".
		expect(posted()?.apiConfiguration?.promptCacheTtl).toBeUndefined()
	})

	it("preserves an explicitly stored 5m rather than collapsing it to unset", () => {
		// "5m" and unset are different stored states even though both emit no ttl
		// key, so the save path must not rewrite one into the other.
		renderWithConfig({ promptCacheTtl: "5m" })

		expect(screen.getByTestId("received-ttl").textContent).toBe("5m")

		fireEvent.click(screen.getByTestId("set-ttl-1h"))
		fireEvent.click(screen.getByTestId("save-button"))

		expect(posted()?.apiConfiguration?.promptCacheTtl).toBe("1h")
	})
})

describe("SettingsView - Inline Terminal shell save round trip", () => {
	beforeEach(() => vi.clearAllMocks())

	// The Inline Terminal shell field renders only while the Inline Terminal is enabled.
	const renderTerminalSection = (state: Record<string, unknown> = {}) =>
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="terminal" />, {
			state: { terminalShellIntegrationDisabled: true, ...state },
		})

	const savedSettings = () => {
		const save = vi
			.mocked(vscode.postMessage)
			.mock.calls.map((call) => call[0])
			.filter((message) => message.type === "updateSettings")
			.at(-1)
		return save?.updatedSettings as Record<string, unknown>
	}

	const shellInput = () =>
		within(screen.getByTestId("settings-content")).getByTestId("terminal-execa-shell-path-input")

	it("saves an empty string when the field was never set, so JSON.stringify cannot drop it", () => {
		renderTerminalSection()

		// Toggle an unrelated setting so the Save button becomes available.
		fireEvent.click(
			within(screen.getByTestId("settings-content")).getByTestId("terminal-collapse-command-output-checkbox"),
		)
		fireEvent.click(screen.getByTestId("save-button"))

		// An omitted key keeps the path already stored in the host, so the payload must carry "".
		expect(savedSettings()).toHaveProperty("execaShellPath", "")
	})

	it("saves a typed path, then clears the saved path with an empty string", () => {
		renderTerminalSection({ execaShellPath: "/bin/bash" })
		expect(shellInput()).toHaveValue("/bin/bash")

		fireEvent.change(shellInput(), { target: { value: "/usr/bin/zsh" } })
		fireEvent.click(screen.getByTestId("save-button"))
		expect(savedSettings()).toHaveProperty("execaShellPath", "/usr/bin/zsh")

		// Clearing the field must persist "", not omit the key.
		fireEvent.change(shellInput(), { target: { value: "" } })
		fireEvent.click(screen.getByTestId("save-button"))
		expect(savedSettings()).toHaveProperty("execaShellPath", "")
	})
})

describe("SettingsView - Responses API save round trip", () => {
	beforeEach(() => vi.clearAllMocks())

	it.each([true, false, undefined])("loads the saved Responses setting %s", (value) => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="providers" />, {
			state: { currentApiConfigName: "test-config", apiConfiguration: { openAiUseResponsesApi: value } },
		})
		expect(screen.getByTestId("received-responses")).toHaveTextContent(String(value))
	})

	it.each([true, false])("buffers Responses=%s until Save", (value) => {
		renderWithExtensionState(<SettingsView onDone={vi.fn()} targetSection="providers" />, {
			state: { currentApiConfigName: "test-config", apiConfiguration: { openAiUseResponsesApi: !value } },
		})
		fireEvent.click(screen.getByTestId(`set-responses-${value}`))
		expect(screen.getByTestId("received-responses")).toHaveTextContent(String(value))
		expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "upsertApiConfiguration" }))
		fireEvent.click(screen.getByTestId("save-button"))
		expect(vscode.postMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "upsertApiConfiguration",
				apiConfiguration: expect.objectContaining({ openAiUseResponsesApi: value }),
			}),
		)
	})
})
