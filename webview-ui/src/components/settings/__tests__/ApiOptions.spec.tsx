import { useState } from "react"
import { RouterModelsMessageType, retiredProviderIdentifiers, providerIdentifiers } from "@roo-code/types"
// npx vitest src/components/settings/__tests__/ApiOptions.spec.tsx

import { createTestQueryClient, renderWithExtensionState, screen, fireEvent, within } from "@/utils/test-utils"

import { type ModelInfo, type ProviderSettings, openAiModelInfoSaneDefaults } from "@roo-code/types"
import {
	inferDefaultModelId,
	openAiCodexDefaultModelId,
	opencodeGoModels,
	zooPassDefaultModelId,
	zooGatewayDefaultModelId,
} from "@roo-code/types"

import { useSelectedModel } from "@src/components/ui/hooks/useSelectedModel"

import ApiOptions, { ApiOptionsProps } from "../ApiOptions"

// Mock VSCode components
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeTextField: ({ children, value, onBlur }: any) => (
		<div>
			{children}
			<input type="text" value={value} onChange={onBlur} />
		</div>
	),
	VSCodeTextArea: ({ value, onInput, ...props }: any) => (
		<textarea value={value} onChange={(event) => onInput?.(event)} {...props} />
	),
	VSCodeLink: ({ children, href }: any) => <a href={href}>{children}</a>,
	VSCodeRadio: ({ value, checked }: any) => <input type="radio" value={value} checked={checked} />,
	VSCodeRadioGroup: ({ children }: any) => <div>{children}</div>,
	VSCodeButton: ({ children }: any) => <div>{children}</div>,
	VSCodeCheckbox: ({ children, checked, onChange }: any) => (
		<label>
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => onChange && onChange({ target: { checked: e.target.checked } })}
			/>
			{children}
		</label>
	),
	VSCodeDropdown: ({
		children,
		value,
		onChange,
		...props
	}: {
		children?: React.ReactNode
		value?: string
		onChange?: (event: Event) => void
		id?: string
		"aria-label"?: string
		className?: string
	}) => (
		<select value={value} onChange={(e) => onChange?.(e.nativeEvent)} {...props}>
			{children}
		</select>
	),
	VSCodeOption: ({ children, value }: { children?: React.ReactNode; value: string }) => (
		<option value={value}>{children}</option>
	),
}))

// Mock other components
vi.mock("vscrui", () => ({
	Checkbox: ({ children, checked, onChange }: any) => (
		<label data-testid={`checkbox-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
				data-testid={`checkbox-input-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}
			/>
			{children}
		</label>
	),
}))

// Mock @shadcn/ui components
vi.mock("@/components/ui", () => ({
	Select: ({ children, value, onValueChange }: any) => (
		<div className="select-mock">
			<select value={value} onChange={(e) => onValueChange && onValueChange(e.target.value)}>
				{children}
			</select>
		</div>
	),
	SelectTrigger: ({ children }: any) => <div className="select-trigger-mock">{children}</div>,
	SelectValue: ({ children }: any) => <div className="select-value-mock">{children}</div>,
	SelectContent: ({ children }: any) => <div className="select-content-mock">{children}</div>,
	SelectItem: ({ children, value }: any) => (
		<option value={value} className="select-item-mock">
			{children}
		</option>
	),
	SelectSeparator: ({ children }: any) => <div className="select-separator-mock">{children}</div>,
	Button: ({ children, onClick, _variant, role, className }: any) => (
		<button onClick={onClick} className={`button-mock ${className || ""}`} role={role}>
			{children}
		</button>
	),
	StandardTooltip: ({ children, content }: any) => <div title={content}>{children}</div>,
	// Add missing components used by ModelPicker
	Command: ({ children }: any) => <div className="command-mock">{children}</div>,
	CommandEmpty: ({ children }: any) => <div className="command-empty-mock">{children}</div>,
	CommandGroup: ({ children }: any) => <div className="command-group-mock">{children}</div>,
	CommandInput: ({ value, onValueChange, placeholder, className, _ref }: any) => (
		<input
			value={value}
			onChange={(e) => onValueChange && onValueChange(e.target.value)}
			placeholder={placeholder}
			className={className}
		/>
	),
	CommandItem: ({ children, value, onSelect }: any) => (
		<div className="command-item-mock" onClick={() => onSelect && onSelect(value)}>
			{children}
		</div>
	),
	CommandList: ({ children }: any) => <div className="command-list-mock">{children}</div>,
	Popover: ({ children, _open, _onOpenChange }: any) => <div className="popover-mock">{children}</div>,
	PopoverContent: ({ children, _className }: any) => <div className="popover-content-mock">{children}</div>,
	PopoverTrigger: ({ children, _asChild }: any) => <div className="popover-trigger-mock">{children}</div>,
	Slider: ({ value, onChange }: any) => (
		<div data-testid="slider">
			<input type="range" value={value || 0} onChange={(e) => onChange(parseFloat(e.target.value))} />
		</div>
	),
	SearchableSelect: ({ value, onValueChange, options, placeholder, "data-testid": dataTestId }: any) => (
		<div className="searchable-select-mock" data-testid={dataTestId || "provider-popover-trigger"}>
			<select value={value} onChange={(e) => onValueChange && onValueChange(e.target.value)}>
				<option value="">{placeholder || "Select..."}</option>
				{options?.map((option: any) => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
			</select>
		</div>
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
}))

vi.mock("../TemperatureControl", () => ({
	TemperatureControl: ({ value, onChange }: any) => (
		<div data-testid="temperature-control">
			<input
				type="range"
				value={value || 0}
				onChange={(e) => onChange(parseFloat(e.target.value))}
				min={0}
				max={2}
				step={0.1}
			/>
		</div>
	),
}))

vi.mock("../RateLimitSecondsControl", () => ({
	RateLimitSecondsControl: ({ value, onChange }: any) => (
		<div data-testid="rate-limit-seconds-control">
			<input
				type="range"
				value={value || 0}
				onChange={(e) => onChange(parseFloat(e.target.value))}
				min={0}
				max={60}
				step={1}
			/>
		</div>
	),
}))

// Mock TodoListSettingsControl for tests
vi.mock("../TodoListSettingsControl", () => ({
	TodoListSettingsControl: ({ todoListEnabled, onChange }: any) => (
		<div data-testid="todo-list-settings-control">
			<label>
				Enable todo list tool
				<input
					type="checkbox"
					checked={todoListEnabled}
					onChange={(e) => onChange("todoListEnabled", e.target.checked)}
				/>
			</label>
		</div>
	),
}))

// Mock ThinkingBudget component
vi.mock("../ThinkingBudget", () => ({
	ThinkingBudget: ({ modelInfo, apiConfiguration, setApiConfigurationField }: any) => {
		// Only render if model supports reasoning budget (thinking models)
		if (modelInfo?.supportsReasoningBudget || modelInfo?.requiredReasoningBudget) {
			return (
				<div data-testid="reasoning-budget">
					<div>Max Thinking Tokens</div>
					<input type="range" min={1024} max={100000} step={1024} />
				</div>
			)
		}

		if (modelInfo?.supportsReasoningEffort) {
			return (
				<div data-testid="reasoning-effort">
					<select
						value={apiConfiguration?.reasoningEffort || ""}
						onChange={(e) => setApiConfigurationField("reasoningEffort", e.target.value)}>
						<option value="">Select...</option>
						{(Array.isArray(modelInfo.supportsReasoningEffort)
							? modelInfo.supportsReasoningEffort
							: ["low", "medium", "high"]
						).map((effort: string) => (
							<option key={effort} value={effort}>
								{effort}
							</option>
						))}
					</select>
				</div>
			)
		}

		return null
	},
}))

// Mock LiteLLM provider for tests
vi.mock("../providers/LiteLLM", () => ({
	LiteLLM: ({ apiConfiguration, setApiConfigurationField }: any) => (
		<div data-testid="litellm-provider">
			<input
				data-testid="litellm-base-url"
				type="text"
				value={apiConfiguration.litellmBaseUrl || ""}
				onChange={(e) => setApiConfigurationField("litellmBaseUrl", e.target.value)}
				placeholder="Base URL"
			/>
			<input
				data-testid="litellm-api-key"
				type="password"
				value={apiConfiguration.litellmApiKey || ""}
				onChange={(e) => setApiConfigurationField("litellmApiKey", e.target.value)}
				placeholder="API Key"
			/>
			<button data-testid="litellm-refresh-models">Refresh Models</button>
		</div>
	),
}))

// Mock Kenari provider for tests
vi.mock("../providers/Kenari", () => ({
	Kenari: ({ apiConfiguration, setApiConfigurationField }: any) => (
		<div data-testid="kenari-provider">
			<input
				data-testid="kenari-api-key"
				type="password"
				value={apiConfiguration.kenariApiKey || ""}
				onChange={(e) => setApiConfigurationField("kenariApiKey", e.target.value)}
				placeholder="API Key"
			/>
		</div>
	),
}))

// Mock Friendli provider for tests
vi.mock("../providers/Friendli", () => ({
	Friendli: ({ apiConfiguration }: any) => (
		<div data-testid="friendli-provider" data-key={apiConfiguration?.friendliApiKey || ""} />
	),
}))

vi.mock("@src/components/ui/hooks/useSelectedModel", () => ({
	useSelectedModel: vi.fn((apiConfiguration: ProviderSettings) => {
		if (apiConfiguration.apiModelId?.includes("thinking")) {
			const info: ModelInfo = {
				contextWindow: 4000,
				maxTokens: 128000,
				supportsPromptCache: true,
				requiredReasoningBudget: true,
				supportsReasoningBudget: true,
			}

			return {
				provider: apiConfiguration.apiProvider,
				info,
			}
		} else {
			const info: ModelInfo = { contextWindow: 4000, supportsPromptCache: true }

			return {
				provider: apiConfiguration.apiProvider,
				info,
			}
		}
	}),
}))

const renderApiOptions = (props: Partial<ApiOptionsProps> = {}) => {
	renderWithExtensionState(
		<ApiOptions
			errorMessage={undefined}
			setErrorMessage={() => {}}
			uriScheme={undefined}
			apiConfiguration={{}}
			setApiConfigurationField={() => {}}
			{...props}
		/>,
	)
}

const switchToZooProvider = async ({
	provider,
	modelIdKey,
	savedModelId,
	modelIds,
	laterCatalog,
	fromWelcomeView,
}: {
	provider: typeof providerIdentifiers.zooGateway | typeof providerIdentifiers.zooPass
	modelIdKey: "zooGatewayModelId" | "zooPassModelId"
	savedModelId?: string
	modelIds: string[]
	laterCatalog?: { modelIdBefore: string; modelIds: string[] }
	fromWelcomeView?: boolean
}) => {
	const saved: ProviderSettings = { apiProvider: providerIdentifiers.anthropic, [modelIdKey]: savedModelId }

	function SettingsHarness() {
		const [draft, setDraft] = useState(saved)

		return (
			<>
				<ApiOptions
					uriScheme={undefined}
					errorMessage={undefined}
					setErrorMessage={() => {}}
					apiConfiguration={draft}
					setApiConfigurationField={(field, value) =>
						setDraft((previous) => ({ ...previous, [field]: value }))
					}
					fromWelcomeView={fromWelcomeView}
				/>
				<output data-testid="draft-model">{draft[modelIdKey]}</output>
			</>
		)
	}

	const queryClient = createTestQueryClient()
	const setCatalog = (ids: string[]) =>
		queryClient.setQueryData([RouterModelsMessageType.routerModels, provider], {
			[provider]: Object.fromEntries(ids.map((id) => [id, openAiModelInfoSaneDefaults])),
		})
	setCatalog(modelIds)
	const actual = await vi.importActual<typeof import("@src/components/ui/hooks/useSelectedModel")>(
		"@src/components/ui/hooks/useSelectedModel",
	)

	await vi.mocked(useSelectedModel).withImplementation(actual.useSelectedModel, async () => {
		renderWithExtensionState(<SettingsHarness />, { queryClient, state: { apiConfiguration: saved } })
		fireEvent.change(within(screen.getByTestId("provider-select")).getByRole("combobox"), {
			target: { value: provider },
		})

		if (laterCatalog) {
			expect(screen.getByTestId("draft-model").textContent).toBe(laterCatalog.modelIdBefore)
			setCatalog(laterCatalog.modelIds)
			// The picker lists the new models only after the settings screen receives the catalog.
			expect(await screen.findAllByText(laterCatalog.modelIds[0])).not.toHaveLength(0)
		}
	})
}

describe("ApiOptions", () => {
	it.each([
		{ line: "international_api", expected: "glm-5.3-flashx" },
		{ line: "international_coding", expected: "glm-4.7" },
		{ line: "china_api", expected: "glm-4.7" },
		{ line: "china_coding", expected: "glm-4.7" },
		{ line: undefined, expected: "glm-4.7" },
	] as const)("validates FlashX against $line after a provider round trip", ({ line, expected }) => {
		function SettingsHarness() {
			const [cachedConfiguration, setCachedConfiguration] = useState<ProviderSettings>({
				apiProvider: providerIdentifiers.zai,
				apiModelId: "glm-5.3-flashx",
				zaiApiLine: line,
			})

			return (
				<>
					<ApiOptions
						uriScheme={undefined}
						errorMessage={undefined}
						setErrorMessage={() => {}}
						apiConfiguration={cachedConfiguration}
						setApiConfigurationField={(field, value) =>
							setCachedConfiguration((previous) => ({ ...previous, [field]: value }))
						}
					/>
					<output data-testid="cached-model">{cachedConfiguration.apiModelId}</output>
					<output data-testid="cached-provider">{cachedConfiguration.apiProvider}</output>
				</>
			)
		}

		vi.mocked(useSelectedModel).withImplementation(
			(configuration) => ({
				provider: configuration.apiProvider ?? providerIdentifiers.zai,
				id: configuration.apiProvider === providerIdentifiers.zai ? (configuration.apiModelId ?? "") : "",
				info: openAiModelInfoSaneDefaults,
				isLoading: false,
				isError: false,
			}),
			() => {
				renderWithExtensionState(<SettingsHarness />)
				fireEvent.change(within(screen.getByTestId("provider-select")).getByRole("combobox"), {
					target: { value: providerIdentifiers.openai },
				})
				expect(screen.getByTestId("cached-provider")).toHaveTextContent(providerIdentifiers.openai)
				expect(screen.getByTestId("cached-model")).toHaveTextContent("glm-5.3-flashx")

				fireEvent.change(within(screen.getByTestId("provider-select")).getByRole("combobox"), {
					target: { value: providerIdentifiers.zai },
				})
				expect(screen.getByTestId("cached-provider")).toHaveTextContent(providerIdentifiers.zai)
				expect(screen.getByTestId("cached-model")).toHaveTextContent(expected)
			},
		)
	})

	it("resets model to provider default when switching to openai-codex with an invalid prior apiModelId", () => {
		const mockSetApiConfigurationField = vi.fn()

		renderApiOptions({
			apiConfiguration: {
				apiProvider: providerIdentifiers.anthropic,
				// Simulate a previously-selected model ID from another provider.
				// When switching to OpenAI - ChatGPT Plus/Pro, this is invalid and should be reset.
				apiModelId: "claude-3-5-sonnet-20241022",
			},
			setApiConfigurationField: mockSetApiConfigurationField,
		})

		const providerSelectContainer = screen.getByTestId("provider-select")
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		expect(providerSelect).toBeInTheDocument()

		fireEvent.change(providerSelect, { target: { value: "openai-codex" } })

		// Provider is updated
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiProvider", "openai-codex")
		// Model is reset to the provider default since the previous value is invalid for this provider
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiModelId", openAiCodexDefaultModelId, false)
	})

	it("initializes zooGatewayModelId to its default when switching provider to zoo-gateway", () => {
		// Regression: zoo-gateway was previously missing from PROVIDER_MODEL_CONFIG, so switching
		// providers never seeded zooGatewayModelId. Configs were left without a model id, which
		// blocked completion flows that require a dynamic-provider model id.
		const mockSetApiConfigurationField = vi.fn()

		renderApiOptions({
			apiConfiguration: {
				apiProvider: providerIdentifiers.anthropic,
				// No prior zooGatewayModelId.
			},
			setApiConfigurationField: mockSetApiConfigurationField,
		})

		const providerSelectContainer = screen.getByTestId("provider-select")
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		fireEvent.change(providerSelect, { target: { value: "zoo-gateway" } })

		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiProvider", "zoo-gateway")
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("zooGatewayModelId", zooGatewayDefaultModelId, false)
	})

	describe.each([
		["Zoo Gateway", providerIdentifiers.zooGateway, "zooGatewayModelId", zooGatewayDefaultModelId],
		["Zoo Pass", providerIdentifiers.zooPass, "zooPassModelId", zooPassDefaultModelId],
	] as const)("%s model", (_name, provider, modelIdKey, defaultModelId) => {
		it.each([
			["replaces an unsaved default", undefined, ["vendor/available"], "vendor/available"],
			[
				"keeps an unsaved default that is available",
				undefined,
				["vendor/available", defaultModelId],
				defaultModelId,
			],
			["keeps an unsaved default while the catalog is empty", undefined, [], defaultModelId],
			["keeps a saved model", "vendor/saved", ["vendor/available"], "vendor/saved"],
			["keeps a saved default", defaultModelId, ["vendor/available"], defaultModelId],
		])("%s after a provider switch", async (_case, savedModelId, modelIds, expected) => {
			await switchToZooProvider({ provider, modelIdKey, savedModelId, modelIds })

			expect(screen.getByTestId("draft-model").textContent).toBe(expected)
		})

		it.each([
			["replaces an unsaved default when the catalog loads", undefined, [], defaultModelId, "vendor/available"],
			["keeps a saved default when the catalog loads", defaultModelId, [], defaultModelId, defaultModelId],
			[
				"replaces an unsaved suggestion when the catalog changes",
				undefined,
				["vendor/first"],
				"vendor/first",
				"vendor/available",
			],
		])("%s after a provider switch", async (_case, savedModelId, modelIds, modelIdBefore, expected) => {
			await switchToZooProvider({
				provider,
				modelIdKey,
				savedModelId,
				modelIds,
				laterCatalog: { modelIdBefore, modelIds: ["vendor/available"] },
			})

			expect(screen.getByTestId("draft-model").textContent).toBe(expected)
		})

		it("replaces an unavailable default in the welcome view, which has no saved profile", async () => {
			await switchToZooProvider({
				provider,
				modelIdKey,
				savedModelId: defaultModelId,
				modelIds: ["vendor/available"],
				fromWelcomeView: true,
			})

			expect(screen.getByTestId("draft-model").textContent).toBe("vendor/available")
		})
	})

	it("initializes zooPassModelId to its default when switching provider to zoo-pass", () => {
		const mockSetApiConfigurationField = vi.fn()

		renderApiOptions({
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
			setApiConfigurationField: mockSetApiConfigurationField,
		})

		const providerSelectContainer = screen.getByTestId("provider-select")
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		fireEvent.change(providerSelect, { target: { value: providerIdentifiers.zooPass } })

		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiProvider", providerIdentifiers.zooPass)
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("zooPassModelId", zooPassDefaultModelId, false)
	})

	it.each([
		{ stored: undefined, expected: inferDefaultModelId },
		{ stored: "infer/claude-opus-5-5:official", expected: undefined },
	])("stores the default Infer route on switch only when none is stored ($stored)", ({ stored, expected }) => {
		const mockSetApiConfigurationField = vi.fn()

		renderApiOptions({
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic, inferApiKey: "key", inferModelId: stored },
			setApiConfigurationField: mockSetApiConfigurationField,
		})

		const providerSelect = screen.getByTestId("provider-select").querySelector("select") as HTMLSelectElement
		fireEvent.change(providerSelect, { target: { value: providerIdentifiers.infer } })

		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("apiProvider", providerIdentifiers.infer)
		const modelIdWrites = mockSetApiConfigurationField.mock.calls.filter(([field]) => field === "inferModelId")
		expect(modelIdWrites).toEqual(expected === undefined ? [] : [["inferModelId", expected, false]])
	})

	it("renders the Friendli provider form when friendli is selected", () => {
		renderApiOptions({
			apiConfiguration: {
				apiProvider: providerIdentifiers.friendli,
				friendliApiKey: "k",
			},
		})

		expect(screen.getByTestId("friendli-provider")).toBeInTheDocument()
		expect(screen.getByTestId("friendli-provider")).toHaveAttribute("data-key", "k")
	})

	it("shows temperature and rate limit controls by default", () => {
		renderApiOptions({
			apiConfiguration: {},
		})
		expect(screen.getByTestId("temperature-control")).toBeInTheDocument()
		expect(screen.getByTestId("rate-limit-seconds-control")).toBeInTheDocument()
	})

	it("hides all controls when fromWelcomeView is true", () => {
		renderApiOptions({ fromWelcomeView: true })
		expect(screen.queryByTestId("temperature-control")).not.toBeInTheDocument()
		expect(screen.queryByTestId("rate-limit-seconds-control")).not.toBeInTheDocument()
	})

	describe("OpenCode Go Responses temperature (Zoo-Code-Org/Zoo-Code#2055)", () => {
		const selectOpencodeGoModel = (modelId: string) => {
			vi.mocked(useSelectedModel).mockImplementation(() => ({
				provider: providerIdentifiers.opencodeGo,
				id: modelId,
				info: opencodeGoModels[modelId],
				isLoading: false,
				isError: false,
			}))
		}

		const opencodeGoConfig = (modelId: string, settings: ProviderSettings = {}): ProviderSettings => ({
			apiProvider: providerIdentifiers.opencodeGo,
			opencodeGoModelId: modelId,
			modelTemperature: 0.42,
			...settings,
		})

		afterEach(() => {
			vi.mocked(useSelectedModel).mockReset()
		})

		it("shows the control for a model that always supports temperature", () => {
			selectOpencodeGoModel("grok-4.6")
			renderApiOptions({ apiConfiguration: opencodeGoConfig("grok-4.6") })

			expect(screen.getByTestId("temperature-control")).toBeInTheDocument()
		})

		it("hides the control for a GPT Luna model on its default reasoning effort", () => {
			selectOpencodeGoModel("gpt-6-luna")
			renderApiOptions({ apiConfiguration: opencodeGoConfig("gpt-6-luna") })

			expect(screen.queryByTestId("temperature-control")).not.toBeInTheDocument()
		})

		it("updates visibility when the reasoning effort changes without clearing the saved value", () => {
			const setApiConfigurationField = vi.fn()
			selectOpencodeGoModel("gpt-5.6-luna")
			const renderWithEffort = (reasoningEffort: ProviderSettings["reasoningEffort"]) => (
				<ApiOptions
					errorMessage={undefined}
					setErrorMessage={() => {}}
					uriScheme={undefined}
					apiConfiguration={opencodeGoConfig("gpt-5.6-luna", { reasoningEffort })}
					setApiConfigurationField={setApiConfigurationField}
				/>
			)
			const view = renderWithExtensionState(renderWithEffort("none"))
			expect(screen.getByTestId("temperature-control")).toBeInTheDocument()

			view.rerender(renderWithEffort("high"))
			expect(screen.queryByTestId("temperature-control")).not.toBeInTheDocument()

			// Returning to "none" shows the control again with the saved value.
			view.rerender(renderWithEffort("none"))
			expect(within(screen.getByTestId("temperature-control")).getByRole("slider")).toHaveValue("0.42")

			const temperatureWrites = setApiConfigurationField.mock.calls.filter(
				([field]) => field === "modelTemperature",
			)
			expect(temperatureWrites).toEqual([])
		})
	})

	describe("thinking functionality", () => {
		it("should show ThinkingBudget for Anthropic models that support thinking", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-3-7-sonnet-20250219:thinking",
				},
			})

			expect(screen.getByTestId("reasoning-budget")).toBeInTheDocument()
		})

		it("should show ThinkingBudget for Vertex models that support thinking", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.vertex,
					apiModelId: "claude-3-7-sonnet@20250219:thinking",
				},
			})

			expect(screen.getByTestId("reasoning-budget")).toBeInTheDocument()
		})

		it("should not show ThinkingBudget for models that don't support thinking", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
					apiModelId: "claude-3-opus-20240229",
				},
			})

			expect(screen.queryByTestId("reasoning-budget")).not.toBeInTheDocument()
		})

		// Note: We don't need to test the actual ThinkingBudget component functionality here
		// since we have separate tests for that component. We just need to verify that
		// it's included in the ApiOptions component when appropriate.
	})
	it("filters providers by search input and shows no match message when appropriate", () => {
		renderApiOptions({
			apiConfiguration: {},
			setApiConfigurationField: () => {},
		})

		// The SearchableSelect mock renders inside a div with the test id
		const providerSelectContainer = screen.getByTestId("provider-select")
		expect(providerSelectContainer).toBeInTheDocument()

		// Get the actual select element inside the container
		const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
		expect(providerSelect).toBeInTheDocument()

		// Check that we have options
		const options = providerSelect.querySelectorAll("option")
		expect(options.length).toBeGreaterThan(1) // Should have placeholder + actual options

		// Check that OpenAI option exists
		const optionTexts = Array.from(options).map((opt) => opt.textContent)
		expect(optionTexts).toContain("OpenAI")
		expect(optionTexts).toContain("Anthropic")
		expect(optionTexts).toContain("NanoGPT")
		expect(optionTexts).toContain("Infer")

		// Note: The mock doesn't implement search functionality, so we're just verifying
		// that the select element is rendered with the expected options
	})

	describe("OpenAI provider tests", () => {
		it("removes reasoningEffort from openAiCustomModelInfo when unchecked", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: providerIdentifiers.openai,
				enableReasoningEffort: true,
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults, // Start with defaults
					reasoningEffort: "low" as const, // Set an initial value
				},
				// Add other necessary default fields for openai provider if needed
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			// Find the checkbox by its test ID instead of label text
			// This is more reliable than using the label text which might be affected by translations
			const checkbox =
				screen.getByTestId("checkbox-input-settings:providers.setreasoninglevel") ||
				screen.getByTestId("checkbox-input-set-reasoning-level")

			// Simulate unchecking the checkbox
			fireEvent.click(checkbox)

			// 1. Check if enableReasoningEffort was set to false
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("enableReasoningEffort", false)

			// 2. Check if openAiCustomModelInfo was updated
			const updateCall = mockSetApiConfigurationField.mock.calls.find(
				(call) => call[0] === "openAiCustomModelInfo",
			)
			expect(updateCall).toBeDefined()

			// 3. Check if reasoningEffort property is absent in the updated info
			const updatedInfo = updateCall![1]
			expect(updatedInfo).not.toHaveProperty("reasoningEffort")

			// Optional: Check if other properties were preserved (example)
			expect(updatedInfo).toHaveProperty("contextWindow", openAiModelInfoSaneDefaults.contextWindow)
		})

		it("does not render ReasoningEffort component when initially disabled", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: providerIdentifiers.openai,
				enableReasoningEffort: false, // Initially disabled
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults,
				},
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			// Check that the ReasoningEffort select component is not rendered.
			expect(screen.queryByTestId("reasoning-effort")).not.toBeInTheDocument()
		})

		it("renders ReasoningEffort component and sets flag when checkbox is checked", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: providerIdentifiers.openai,
				enableReasoningEffort: false, // Initially disabled
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults,
				},
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			const checkbox = screen.getByTestId("checkbox-input-settings:providers.setreasoninglevel")

			// Simulate checking the checkbox
			fireEvent.click(checkbox)

			// 1. Check if enableReasoningEffort was set to true
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("enableReasoningEffort", true)

			// We can't directly test the rendering of the ReasoningEffort component after the state change
			// without a more complex setup involving state management mocks or re-rendering.
			// However, we've tested the state update call.
		})

		it("selects max in custom model info even when a top-level low effort remains", () => {
			const mockSetApiConfigurationField = vi.fn()
			const initialConfig = {
				apiProvider: providerIdentifiers.openai,
				enableReasoningEffort: true, // Initially enabled
				reasoningEffort: "low" as const,
				openAiCustomModelInfo: {
					...openAiModelInfoSaneDefaults,
					reasoningEffort: "low" as const,
				},
			}

			renderApiOptions({
				apiConfiguration: initialConfig,
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			const selectContainer = screen.getByTestId("reasoning-effort")
			expect(selectContainer).toBeInTheDocument()

			const reasoningSelect = within(selectContainer).getByRole("combobox")
			expect(reasoningSelect).toHaveValue("low")

			fireEvent.change(reasoningSelect, { target: { value: "max" } })

			// Check if setApiConfigurationField was called correctly for openAiCustomModelInfo
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
				"openAiCustomModelInfo",
				expect.objectContaining({ reasoningEffort: "max" }),
			)

			// Check that other properties were preserved
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
				"openAiCustomModelInfo",
				expect.objectContaining({
					contextWindow: openAiModelInfoSaneDefaults.contextWindow,
				}),
			)
		})
	})

	describe("LiteLLM provider tests", () => {
		it("renders LiteLLM component when provider is selected", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.litellm,
					litellmBaseUrl: "http://localhost:4000",
					litellmApiKey: "test-key",
				},
			})

			expect(screen.getByTestId("litellm-provider")).toBeInTheDocument()
			expect(screen.getByTestId("litellm-base-url")).toHaveValue("http://localhost:4000")
			expect(screen.getByTestId("litellm-api-key")).toHaveValue("test-key")
		})

		it("calls setApiConfigurationField when LiteLLM inputs change", () => {
			const mockSetApiConfigurationField = vi.fn()
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.litellm,
				},
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			const baseUrlInput = screen.getByTestId("litellm-base-url")
			const apiKeyInput = screen.getByTestId("litellm-api-key")

			fireEvent.change(baseUrlInput, { target: { value: "http://new-url:8000" } })
			fireEvent.change(apiKeyInput, { target: { value: "new-api-key" } })

			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("litellmBaseUrl", "http://new-url:8000")
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("litellmApiKey", "new-api-key")
		})

		it("shows refresh models button for LiteLLM", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.litellm,
					litellmBaseUrl: "http://localhost:4000",
					litellmApiKey: "test-key",
				},
			})

			expect(screen.getByTestId("litellm-refresh-models")).toBeInTheDocument()
		})

		it("defaults reasoning preservation to Auto in advanced settings", () => {
			renderApiOptions({ apiConfiguration: { apiProvider: providerIdentifiers.litellm } })

			const dropdown = screen.getByRole("combobox", {
				name: "settings:providers.litellmPreserveReasoning.label",
			})
			expect(dropdown.closest(".collapsible-content-mock")).not.toBeNull()
			expect(dropdown).toHaveValue("auto")
		})

		it("displays saved reasoning preservation and updates it when changed", () => {
			const mockSetApiConfigurationField = vi.fn()
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.litellm,
					litellmPreserveReasoning: "off",
				},
				setApiConfigurationField: mockSetApiConfigurationField,
			})

			const dropdown = screen.getByRole("combobox", {
				name: "settings:providers.litellmPreserveReasoning.label",
			})
			expect(dropdown).toHaveValue("off")
			fireEvent.change(dropdown, { target: { value: "on" } })
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("litellmPreserveReasoning", "on")
		})

		it("does not render LiteLLM component when other provider is selected", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
				},
			})

			expect(screen.queryByTestId("litellm-provider")).not.toBeInTheDocument()
			expect(
				screen.queryByRole("combobox", { name: "settings:providers.litellmPreserveReasoning.label" }),
			).not.toBeInTheDocument()
		})
	})

	describe("Kenari provider tests", () => {
		it("renders Kenari component when provider is selected", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.kenari,
					kenariApiKey: "kn-test-key",
				},
			})

			expect(screen.getByTestId("kenari-provider")).toBeInTheDocument()
			expect(screen.getByTestId("kenari-api-key")).toHaveValue("kn-test-key")
		})

		it("does not render Kenari component when other provider is selected", () => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
				},
			})

			expect(screen.queryByTestId("kenari-provider")).not.toBeInTheDocument()
		})
	})

	it.each([retiredProviderIdentifiers.groq, retiredProviderIdentifiers.geminiCli])(
		"renders the retirement message for %s and hides provider-specific forms",
		(apiProvider) => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider,
				},
			})

			expect(screen.getByTestId("retired-provider-message")).toHaveTextContent(
				"settings:providers.retiredProviderMessage",
			)
			expect(screen.queryByTestId("litellm-provider")).not.toBeInTheDocument()
		},
	)

	it.each([retiredProviderIdentifiers.groq, retiredProviderIdentifiers.geminiCli])(
		"does not reintroduce retired provider %s into active provider options",
		(apiProvider) => {
			renderApiOptions({
				apiConfiguration: {
					apiProvider,
				},
			})

			const providerSelectContainer = screen.getByTestId("provider-select")
			const providerSelect = providerSelectContainer.querySelector("select") as HTMLSelectElement
			const providerOptions = Array.from(providerSelect.querySelectorAll("option")).map((option) => option.value)

			expect(providerOptions).not.toContain(apiProvider)
		},
	)
})
