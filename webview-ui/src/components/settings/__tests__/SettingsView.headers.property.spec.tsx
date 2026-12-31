import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { act, fireEvent, screen } from "@testing-library/react"
import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from "vitest"

import { renderWithExtensionState } from "@/utils/test-utils"

// Replays the invariants in docs/architecture/tla/ProviderHeaderSettings.tla.
const mockPostMessage = vi.hoisted(() => vi.fn())

vi.mock("@src/utils/vscode", () => ({
	vscode: { postMessage: mockPostMessage },
}))

const { useExtensionState } = vi.hoisted(() => ({ useExtensionState: vi.fn() }))

vi.mock("@src/context/ExtensionStateContext", () => ({
	ExtensionStateContextProvider: ({ children }: React.PropsWithChildren) => children,
	useExtensionState,
}))

const mockTranslate = vi.hoisted(() => (key: string) => key)

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: mockTranslate }),
}))

vi.mock("vscrui", () => ({
	Checkbox: ({
		children,
		checked,
		onChange,
	}: React.PropsWithChildren<Pick<React.ComponentProps<"input">, "checked" | "onChange">>) => (
		<label data-testid={`checkbox-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={onChange}
				data-testid={`checkbox-input-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}
			/>
			{children}
		</label>
	),
}))

type FieldProps<Tag extends "input" | "textarea"> = Omit<React.ComponentPropsWithRef<Tag>, "onInput" | "ref"> & {
	onInput?: React.ChangeEventHandler<Tag extends "input" ? HTMLInputElement : HTMLTextAreaElement>
}

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeLink: ({ children }: React.PropsWithChildren) => <a>{children}</a>,
	VSCodeTextField: ({ children, value, onInput, placeholder, className, ...rest }: FieldProps<"input">) => (
		<div className={className}>
			<input
				type="text"
				value={value ?? ""}
				onChange={(event) => onInput?.(event)}
				placeholder={placeholder}
				{...rest}
			/>
			{children}
		</div>
	),
	VSCodeButton: ({ children, onClick }: React.ComponentProps<"button">) => (
		<button
			onClick={onClick}
			data-testid={`icon-button-${React.isValidElement<{ className?: string }>(children) && children.props.className?.includes("codicon-add") ? "add" : "remove"}`}>
			{children}
		</button>
	),
	VSCodeTextArea: ({ value, onInput, placeholder, ...rest }: FieldProps<"textarea">) => (
		<textarea value={value ?? ""} onChange={(event) => onInput?.(event)} placeholder={placeholder} {...rest} />
	),
}))

vi.mock("@src/components/ui", async (importOriginal) => ({
	...(await importOriginal<typeof import("@src/components/ui")>()),
	SearchableSelect: () => null,
	Collapsible: () => null,
	Button: ({
		children,
		onClick,
		variant,
		disabled,
		...rest
	}: React.ComponentProps<"button"> & { variant?: string }) => (
		<button onClick={onClick} disabled={disabled} data-testid={`button-${variant ?? "default"}`} {...rest}>
			{children}
		</button>
	),
	StandardTooltip: ({ children, content }: React.PropsWithChildren<{ content?: string }>) => (
		<div title={content}>{children}</div>
	),
	AlertDialog: ({ open, children }: React.PropsWithChildren<{ open?: boolean }>) =>
		open ? <div data-testid="alert-dialog">{children}</div> : null,
	AlertDialogContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	AlertDialogTitle: ({ children }: React.PropsWithChildren) => <div data-testid="alert-title">{children}</div>,
	AlertDialogDescription: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	AlertDialogCancel: ({ children, onClick }: React.ComponentProps<"button">) => (
		<button onClick={onClick}>{children}</button>
	),
	AlertDialogAction: ({ children, onClick }: React.ComponentProps<"button">) => (
		<button onClick={onClick}>{children}</button>
	),
	AlertDialogHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	AlertDialogFooter: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	Tooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
	TooltipContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	TooltipProvider: ({ children }: React.PropsWithChildren) => <>{children}</>,
	TooltipTrigger: ({ children }: React.PropsWithChildren) => <>{children}</>,
}))

vi.mock("../ModelPicker", () => ({
	ModelPicker: () => <div data-testid="model-picker" />,
}))

vi.mock("../R1FormatSetting", () => ({
	R1FormatSetting: () => <div data-testid="r1-format-setting" />,
}))

vi.mock("../ThinkingBudget", () => ({
	ThinkingBudget: () => <div data-testid="thinking-budget" />,
}))

// The other settings sections stay out of these replays.
vi.mock("../ApiConfigManager", () => ({ default: () => null }))
vi.mock("../AutoApproveSettings", () => ({ AutoApproveSettings: () => null }))
vi.mock("../CheckpointSettings", () => ({ CheckpointSettings: () => null }))
vi.mock("../NotificationSettings", () => ({ NotificationSettings: () => null }))
vi.mock("../ContextManagementSettings", () => ({ ContextManagementSettings: () => null }))
vi.mock("../TerminalSettings", () => ({ TerminalSettings: () => null }))
vi.mock("../ExperimentalSettings", () => ({ ExperimentalSettings: () => null }))
vi.mock("../LanguageSettings", () => ({ LanguageSettings: () => null }))
vi.mock("../About", () => ({ About: () => null }))
vi.mock("../PromptsSettings", () => ({ default: () => null }))
vi.mock("../SlashCommandsSettings", () => ({ SlashCommandsSettings: () => null }))
vi.mock("../SkillsSettings", () => ({ SkillsSettings: () => null }))
vi.mock("../RulesSettings", () => ({ RulesSettings: () => null }))
vi.mock("../UISettings", () => ({ UISettings: () => null }))
vi.mock("../SettingsSearch", () => ({ SettingsSearch: () => null }))
vi.mock("../SectionHeader", () => ({ SectionHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div> }))
vi.mock("../Section", () => ({ Section: ({ children }: React.PropsWithChildren) => <div>{children}</div> }))
vi.mock("../SearchableSetting", () => ({
	SearchableSetting: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))
vi.mock("../useSettingsSearch", () => ({
	SearchIndexProvider: ({ children }: React.PropsWithChildren) => <>{children}</>,
	useSearchIndexRegistry: () => ({ contextValue: { registerSetting: vi.fn() }, index: [] }),
	useSettingsSearch: () => ({
		searchQuery: "",
		setSearchQuery: vi.fn(),
		results: [],
		isOpen: false,
		setIsOpen: vi.fn(),
		clearSearch: vi.fn(),
	}),
}))
vi.mock("@src/components/modes/ModesView", () => ({ default: () => null }))
vi.mock("@src/components/mcp/McpView", () => ({ default: () => null }))
vi.mock("@src/components/worktrees/WorktreesView", () => ({ WorktreesView: () => null }))
vi.mock("../../common/Tab", () => ({
	Tab: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	TabContent: React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<"div">>(
		({ children, ...props }, ref) => (
			<div ref={ref} {...props}>
				{children}
			</div>
		),
	),
	TabHeader: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	TabList: ({
		children,
		value,
		onValueChange,
	}: React.PropsWithChildren<{ value: string; onValueChange: (value: string) => void }>) => (
		<div>
			{React.Children.map(children, (child) => {
				if (!React.isValidElement<{ value: string; isSelected?: boolean; onSelect?: () => void }>(child)) {
					return child
				}

				return React.cloneElement(child, {
					isSelected: child.props.value === value,
					onSelect: () => onValueChange(child.props.value),
				})
			})}
		</div>
	),
	TabTrigger: React.forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<"button">>(
		({ children, onSelect, ...props }, ref) => (
			<button ref={ref} onClick={onSelect} {...props}>
				{children}
			</button>
		),
	),
}))

// Expose the cache while running the real provider picker and editor.
vi.mock("../ApiOptions", async (importOriginal) => {
	const { default: ApiOptions } = await importOriginal<typeof import("../ApiOptions")>()
	return {
		default: (props: React.ComponentProps<typeof ApiOptions>) => (
			<>
				<span data-testid="cached-headers">{JSON.stringify(props.apiConfiguration.openAiHeaders ?? {})}</span>
				<ApiOptions {...props} />
			</>
		),
	}
})

const createExtensionState = (
	overrides: Partial<{
		currentApiConfigName: string
		settingsImportedAt: number
		apiConfiguration: ProviderSettings
	}> = {},
) => ({
	currentApiConfigName: "default",
	listApiConfigMeta: [],
	organizationAllowList: { allowAll: true, providers: {} },
	uriScheme: "vscode",
	settingsImportedAt: undefined,
	apiConfiguration: {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://initial.example/v1",
		openAiHeaders: {},
	} as ProviderSettings,
	allowedCommands: [],
	deniedCommands: [],
	allowedMaxRequests: undefined,
	allowedMaxCost: undefined,
	language: "en",
	alwaysAllowReadOnly: false,
	alwaysAllowWrite: false,
	alwaysAllowExecute: false,
	alwaysAllowMcp: false,
	alwaysAllowModeSwitch: false,
	alwaysAllowSubtasks: false,
	alwaysDenyUnapprovedCommands: false,
	destructiveCommandGuardEnabled: false,
	telemetrySetting: "unset" as const,
	mcpEnabled: false,
	soundEnabled: false,
	ttsEnabled: false,
	ttsSpeed: 1.0,
	soundVolume: 0.5,
	enableCheckpoints: false,
	experiments: {},
	maxOpenTabsContext: 10,
	maxWorkspaceFiles: 200,
	profileThresholds: {},
	customSupportPrompts: {},
	mode: "code",
	...overrides,
})

const nameField = "settings:providers.headerName"
const valueField = "settings:providers.headerValue"
const save = () => screen.getByTestId("save-button")
const cachedHeaders = () => screen.getByTestId("cached-headers").textContent
const rows = () => screen.queryAllByPlaceholderText<HTMLInputElement>(valueField).map((row) => row.value)
const addRow = () => fireEvent.click(screen.getByTestId("icon-button-add"))
const typeRow = (index: number, placeholder: string, value: string) =>
	fireEvent.change(screen.getAllByPlaceholderText(placeholder)[index], { target: { value } })

const modelRequests = () =>
	mockPostMessage.mock.calls.map(([message]) => message).filter((message) => message.type === "requestOpenAiModels")

const profile = (name: string, headers?: Record<string, string>) =>
	createExtensionState({
		currentApiConfigName: name,
		apiConfiguration: {
			apiProvider: providerIdentifiers.openai,
			openAiModelId: "test-model",
			openAiApiKey: "mock-key",
			openAiBaseUrl: `https://${name}.example/v1`,
			openAiHeaders: headers,
		},
	})

function expectSave(name: string, headers: Record<string, string>) {
	expect(save()).toBeEnabled()
	fireEvent.click(save())
	expect(mockPostMessage).toHaveBeenCalledWith({
		type: "upsertApiConfiguration",
		text: name,
		apiConfiguration: expect.objectContaining({ openAiHeaders: headers }),
	})
}

let SettingsView: typeof import("../SettingsView").default

describe("SettingsView headers safety contracts", () => {
	beforeAll(async () => {
		SettingsView = (await import("../SettingsView")).default
	})

	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers()
	})

	afterEach(() => vi.useRealTimers())

	function mount(state: ReturnType<typeof createExtensionState>) {
		useExtensionState.mockReturnValue(state)
		const ref = React.createRef<import("../SettingsView").SettingsViewRef>()
		const view = <SettingsView onDone={vi.fn()} ref={ref} />
		const { rerender } = renderWithExtensionState(view, {
			queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
		})
		return {
			ref,
			load(next: ReturnType<typeof createExtensionState>) {
				useExtensionState.mockReturnValue(next)
				rerender(React.cloneElement(view))
			},
		}
	}

	it("keeps loaded headers in the editor, cache and model request across A to B to A", async () => {
		const { load } = mount(profile("a", { "X-Test": "alpha" }))
		typeRow(0, valueField, "edited-alpha")
		expectSave("a", { "X-Test": "edited-alpha" })

		for (const [name, value] of [
			["b", "beta"],
			["a", "edited-alpha"],
		] as const) {
			mockPostMessage.mockClear()
			load(profile(name, { "X-Test": value }))
			expect(rows()).toEqual([value])
			expect(cachedHeaders()).toBe(JSON.stringify({ "X-Test": value }))
			expect(save()).toBeDisabled()

			await act(async () => vi.advanceTimersByTime(300))
			expect(modelRequests()).toEqual([
				expect.objectContaining({
					values: expect.objectContaining({
						baseUrl: `https://${name}.example/v1`,
						openAiHeaders: { "X-Test": value },
					}),
				}),
			])
		}

		typeRow(0, valueField, "new-alpha")
		expectSave("a", { "X-Test": "new-alpha" })
	})

	it.each([undefined, { "X-Test": "same" }])(
		"drops unfinished rows when switching profiles with equal headers (%j)",
		(headers) => {
			const { load } = mount(profile("a", headers))
			addRow()
			typeRow(rows().length - 1, valueField, "pending-a")
			load(profile("b", headers))
			expect(rows()).toEqual(headers ? ["same"] : [])
			expect(save()).toBeDisabled()
		},
	)

	it("preserves raw typing and an unfinished row when a completed row writes to the cache", () => {
		mount(profile("a", { "X-Test": "alpha" }))
		addRow()
		typeRow(1, valueField, "pending")
		typeRow(0, valueField, "beta ")
		expect(rows()).toEqual(["beta ", "pending"])
		expectSave("a", { "X-Test": "beta" })
	})

	it("enables Save on the first named header after switching to a profile without headers", () => {
		const { load } = mount(profile("a", { "X-Test": "alpha" }))
		load(profile("b"))
		expect(save()).toBeDisabled()
		addRow()
		typeRow(0, nameField, "X-New")
		expectSave("b", { "X-New": "" })
	})

	it("saves a removed header immediately", () => {
		mount(profile("a", { "X-Test": "alpha" }))
		fireEvent.click(screen.getByTestId("icon-button-remove"))
		expectSave("a", {})
	})

	it("resets the editor on import even when the imported headers equal the last edit", () => {
		const { load } = mount(profile("a", { "X-Test": "alpha" }))
		typeRow(0, valueField, "beta ")
		load({ ...profile("a", { "X-Test": "beta" }), settingsImportedAt: 1 })
		expect(rows()).toEqual(["beta"])
		expect(save()).toBeDisabled()
	})

	it("keeps an unnamed row local without enabling Save", () => {
		mount(profile("a"))
		addRow()
		typeRow(0, valueField, "draft")
		expect(rows()).toEqual(["draft"])
		expect(cachedHeaders()).toBe("{}")
		expect(save()).toBeDisabled()
	})

	it.each([
		["import", { settingsImportedAt: 1 }],
		["mode change", { mode: "ask" }],
	] as const)("drops an unfinished row on %s with no saved headers", (_, update) => {
		const state = profile("a")
		const { load } = mount(state)
		addRow()
		typeRow(0, valueField, "draft")
		load({ ...state, ...update })
		expect(rows()).toEqual([])
		expect(save()).toBeDisabled()
	})

	it("drops an unfinished row when discarding an edit to the base URL", () => {
		const { ref } = mount(profile("a"))
		addRow()
		typeRow(0, valueField, "draft")
		fireEvent.change(screen.getByPlaceholderText("settings:placeholders.baseUrl"), {
			target: { value: "https://edited.example/v1" },
		})
		expect(save()).toBeEnabled()
		act(() => ref.current?.checkUnsaveChanges(vi.fn()))
		fireEvent.click(screen.getByText("settings:unsavedChangesDialog.discardButton"))
		expect(rows()).toEqual([])
		expect(save()).toBeDisabled()
	})

	it("requests models again when only the headers change", () => {
		mount(profile("a", { "X-Test": "alpha" }))
		act(() => vi.advanceTimersByTime(250))
		mockPostMessage.mockClear()
		typeRow(0, valueField, "beta")
		act(() => vi.advanceTimersByTime(250))
		expect(modelRequests()).toEqual([
			expect.objectContaining({ values: expect.objectContaining({ openAiHeaders: { "X-Test": "beta" } }) }),
		])
	})

	it("requests models for the remounted editor when a mode change keeps the same empty profile", () => {
		const state = profile("a")
		const { load } = mount(state)
		act(() => vi.advanceTimersByTime(250))
		mockPostMessage.mockClear()
		load({ ...state, mode: "ask" })
		act(() => vi.advanceTimersByTime(250))
		expect(modelRequests()).toEqual([
			expect.objectContaining({
				values: expect.objectContaining({ baseUrl: "https://a.example/v1", openAiHeaders: {} }),
			}),
		])
	})

	it("restores the original headers on discard", () => {
		const { ref } = mount(profile("a", { "X-Test": "alpha" }))
		typeRow(0, valueField, "beta")
		const onDiscard = vi.fn()
		act(() => ref.current?.checkUnsaveChanges(onDiscard))
		fireEvent.click(screen.getByText("settings:unsavedChangesDialog.discardButton"))
		expect(rows()).toEqual(["alpha"])
		expect(save()).toBeDisabled()
		expect(onDiscard).toHaveBeenCalledOnce()
	})
})
