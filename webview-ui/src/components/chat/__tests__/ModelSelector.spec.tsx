import { render, screen, fireEvent } from "@/utils/test-utils"

import { friendliModels, providerIdentifiers, type ProviderSettings } from "@roo-code/types"

import { ModelSelector } from "../ModelSelector"
import { ModelCapabilityTooltipContent } from "@/components/common/ModelCapabilities"

vi.mock("@/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

const extensionState = vi.hoisted(() => ({
	organizationAllowList: { allowAll: true, providers: {} } as Record<string, unknown>,
	currentApiConfigName: "default",
	listApiConfigMeta: [] as Array<{ id: string; name: string; apiProvider?: string; modelId?: string }>,
	pinnedApiConfigs: {} as Record<string, boolean>,
	pinnedModels: {} as Record<string, boolean>,
	togglePinnedApiConfig: vi.fn(),
	togglePinnedModel: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => extensionState,
}))

vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

vi.mock("@/components/ui/hooks/useRooPortal", () => ({
	useRooPortal: () => document.body,
}))

const routerModelsResult = vi.hoisted(() => ({
	value: { data: undefined, isLoading: false } as { data: unknown; isLoading: boolean },
	calls: [] as unknown[],
}))

vi.mock("@/components/ui/hooks/useRouterModels", () => ({
	useRouterModels: (opts: unknown) => {
		routerModelsResult.calls.push(opts)
		return routerModelsResult.value
	},
}))

const staticModelsOverride = vi.hoisted(() => ({ value: undefined as Record<string, unknown> | undefined }))

vi.mock("@/components/settings/utils/providerModelConfig", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/components/settings/utils/providerModelConfig")>()
	return {
		...actual,
		getStaticModelsForProvider: (...args: Parameters<typeof actual.getStaticModelsForProvider>) =>
			staticModelsOverride.value ?? actual.getStaticModelsForProvider(...args),
	}
})

const selectedModelOverride = vi.hoisted(() => ({
	value: undefined as { id: string; info?: { displayName?: string } } | undefined,
}))

vi.mock("@/components/ui/hooks/useSelectedModel", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/components/ui/hooks/useSelectedModel")>()
	return {
		...actual,
		useSelectedModel: (...args: Parameters<typeof actual.useSelectedModel>) =>
			selectedModelOverride.value ?? actual.useSelectedModel(...args),
	}
})

import { vscode } from "@/utils/vscode"

const base = { contextWindow: 1000, supportsPromptCache: false }

describe("ModelSelector", () => {
	const anthropicConfig: ProviderSettings = {
		apiProvider: providerIdentifiers.anthropic,
		apiModelId: "claude-sonnet-4-5",
	}

	beforeEach(() => {
		vi.clearAllMocks()
		staticModelsOverride.value = undefined
		selectedModelOverride.value = undefined
		routerModelsResult.value = { data: undefined, isLoading: false }
		routerModelsResult.calls = []
		extensionState.organizationAllowList = { allowAll: true, providers: {} }
		extensionState.currentApiConfigName = "default"
		extensionState.listApiConfigMeta = []
		extensionState.pinnedApiConfigs = {}
		extensionState.pinnedModels = {}
		extensionState.togglePinnedApiConfig = vi.fn()
		extensionState.togglePinnedModel = vi.fn()
	})

	test("shows the currently selected model on the trigger for a static-model provider", () => {
		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)

		expect(screen.getByTestId("model-selector-trigger")).toHaveTextContent("claude-sonnet-4-5")
	})

	test("disables the trigger when disabled", () => {
		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" disabled />)

		expect(screen.getByTestId("model-selector-trigger")).toBeDisabled()
	})

	test.each([
		["google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", "gemini"],
		["claude-sonnet-4-6", undefined, "claude"],
		["openai/o3-mini", undefined, "openai"],
		["gateway/deepseek/deepseek-v4-flash", undefined, "deepseek"],
		["qwen3.5-coder", undefined, "qwen"],
		["custom/123", "MiniMax M2.7", "minimax"],
		["other/my-gemini-wrapper", "Private model", providerIdentifiers.commandCode],
	])("uses the right icon for %s through Command Code", (modelId, displayName, icon) => {
		routerModelsResult.value = {
			data: { [providerIdentifiers.commandCode]: { [modelId]: { ...base, displayName } } },
			isLoading: false,
		}
		render(
			<ModelSelector
				apiConfiguration={{ apiProvider: providerIdentifiers.commandCode, commandCodeModelId: modelId }}
				title="Select model"
			/>,
		)
		const trigger = screen.getByTestId("model-selector-trigger")
		const iconSelector = `[data-model-icon="${icon}"] svg`
		expect(trigger.querySelector(iconSelector)).toBeInTheDocument()
		fireEvent.click(trigger)
		expect(screen.getByTestId("model-selector-item").querySelector(iconSelector)).toBeInTheDocument()
	})

	test("opens the Command Code catalog and patches only its own model field", () => {
		const current = "deepseek/custom"
		const next = "google/next"
		routerModelsResult.value = { data: undefined, isLoading: true }
		const config: ProviderSettings = { apiProvider: providerIdentifiers.commandCode, commandCodeModelId: current }
		const { rerender } = render(<ModelSelector apiConfiguration={config} title="Select model" />)
		const trigger = screen.getByTestId("model-selector-trigger")
		expect(trigger).toHaveTextContent(current)
		fireEvent.click(trigger)
		expect(screen.getByRole("status")).toBeInTheDocument()

		routerModelsResult.value = {
			data: {
				[providerIdentifiers.commandCode]: {
					[current]: { ...base, supportsReasoningEffort: ["disable", "high"] },
					[next]: { ...base, displayName: "Next model" },
				},
				[providerIdentifiers.openrouter]: { "unrelated-model": base },
			},
			isLoading: false,
		}
		rerender(<ModelSelector apiConfiguration={config} title="Select model" />)
		expect(screen.getAllByTestId("model-selector-name").map((item) => item.textContent)).toEqual([
			current,
			"Next model",
		])
		fireEvent.click(screen.getByRole("button", { name: /Next model/ }))
		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateProfileModel",
			text: "default",
			values: {
				expectedProvider: providerIdentifiers.commandCode,
				patch: expect.objectContaining({
					commandCodeModelId: next,
					reasoningEffort: null,
					enableReasoningEffort: null,
				}),
			},
		})
	})

	test("shows a search bar since anthropic has more than 6 models and filters the list", () => {
		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)

		fireEvent.click(screen.getByTestId("model-selector-trigger"))

		expect(screen.getByTestId("model-search-input")).toBeInTheDocument()
		const allItems = screen.getAllByTestId("model-selector-item")
		expect(allItems.length).toBeGreaterThan(6)

		fireEvent.change(screen.getByTestId("model-search-input"), { target: { value: "claude-opus-4-6" } })

		const filteredItems = screen.getAllByTestId("model-selector-item")
		expect(filteredItems.length).toBeLessThan(allItems.length)
	})

	test("shows the description instead of a search bar when there are 6 or fewer models", () => {
		staticModelsOverride.value = { "model-a": base, "model-b": base }

		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)
		fireEvent.click(screen.getByTestId("model-selector-trigger"))

		expect(screen.queryByTestId("model-search-input")).not.toBeInTheDocument()
		expect(screen.getByText("chat:modelSelector.description")).toBeInTheDocument()
		expect(screen.getAllByTestId("model-selector-item")).toHaveLength(2)
	})

	test("selecting a model patches the latest profile via updateProfileModel and closes the popover", () => {
		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)

		fireEvent.click(screen.getByTestId("model-selector-trigger"))
		fireEvent.change(screen.getByTestId("model-search-input"), { target: { value: "claude-opus-4-6" } })

		fireEvent.click(screen.getAllByTestId("model-selector-item")[0])

		expect(vscode.postMessage).toHaveBeenCalledWith({
			type: "updateProfileModel",
			text: "default",
			values: {
				expectedProvider: providerIdentifiers.anthropic,
				patch: expect.objectContaining({
					apiModelId: "claude-opus-4-6",
					reasoningEffort: null,
					modelMaxTokens: null,
					modelMaxThinkingTokens: null,
				}),
			},
		})
		expect(screen.queryByTestId("model-search-input")).not.toBeInTheDocument()
	})

	test("selecting a Bedrock model clears the ARN fields with null, never an empty string", () => {
		staticModelsOverride.value = { "model-a": base, "model-b": base }
		const bedrockConfig: ProviderSettings = {
			apiProvider: providerIdentifiers.bedrock,
			apiModelId: "model-a",
			awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/old",
		}
		render(<ModelSelector apiConfiguration={bedrockConfig} title="Select model" />)

		fireEvent.click(screen.getByTestId("model-selector-trigger"))
		fireEvent.click(screen.getAllByTestId("model-selector-item")[1])

		const [message] = vi.mocked(vscode.postMessage).mock.calls[0]
		const patch: Record<string, unknown> = message.values?.patch ?? {}
		expect(patch).toMatchObject({
			apiModelId: "model-b",
			awsCustomArn: null,
			awsCustomArnBaseModelId: null,
			awsModelContextWindow: null,
		})
		expect(Object.values(patch)).not.toContain("")
	})

	describe("display names", () => {
		const named = {
			"model-a": { ...base, displayName: "Alpha Fast" },
			"model-b": { ...base, displayName: "Beta Deep" },
		}

		test("shows the selected model's display name instead of its id on the trigger", () => {
			selectedModelOverride.value = { id: "model-a", info: { displayName: "Alpha Fast" } }

			render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)

			const trigger = screen.getByTestId("model-selector-trigger")
			expect(trigger).toHaveTextContent("Alpha Fast")
			expect(trigger).not.toHaveTextContent("model-a")
		})

		test("lists display names and finds a model by searching its display name", () => {
			staticModelsOverride.value = {
				...named,
				"model-c": { ...base, displayName: "Gamma" },
				"model-d": { ...base, displayName: "Delta" },
				"model-e": { ...base, displayName: "Epsilon" },
				"model-f": { ...base, displayName: "Zeta" },
				"model-g": { ...base, displayName: "Eta" },
			}

			render(
				<ModelSelector apiConfiguration={{ ...anthropicConfig, apiModelId: "model-a" }} title="Select model" />,
			)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))
			expect(screen.getByText("Beta Deep")).toBeInTheDocument()

			fireEvent.change(screen.getByTestId("model-search-input"), { target: { value: "Beta Deep" } })

			const items = screen.getAllByTestId("model-selector-item")
			expect(items).toHaveLength(1)
			expect(items[0]).toHaveTextContent("Beta Deep")

			fireEvent.click(items[0])
			expect(vi.mocked(vscode.postMessage).mock.calls[0][0].values?.patch).toMatchObject({
				apiModelId: "model-b",
			})
		})
	})

	test("hides the Bedrock custom-arn pseudo-model unless it is already selected", () => {
		staticModelsOverride.value = { "model-a": base, "custom-arn": base }
		const bedrockConfig: ProviderSettings = { apiProvider: providerIdentifiers.bedrock, apiModelId: "model-a" }
		const { unmount } = render(<ModelSelector apiConfiguration={bedrockConfig} title="Select model" />)

		fireEvent.click(screen.getByTestId("model-selector-trigger"))
		expect(screen.getAllByTestId("model-selector-item")).toHaveLength(1)
		expect(screen.queryByText("custom-arn")).not.toBeInTheDocument()
		unmount()

		render(
			<ModelSelector
				apiConfiguration={{
					...bedrockConfig,
					apiModelId: "custom-arn",
					awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/x",
				}}
				title="Select model"
			/>,
		)
		fireEvent.click(screen.getByTestId("model-selector-trigger"))
		expect(screen.getAllByTestId("model-selector-item")).toHaveLength(2)
	})

	test("model items are real buttons so keyboard users can select them", () => {
		staticModelsOverride.value = { "model-a": base, "model-b": base }

		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)
		fireEvent.click(screen.getByTestId("model-selector-trigger"))

		for (const item of screen.getAllByTestId("model-selector-item")) {
			expect(item.tagName).toBe("BUTTON")
		}
	})

	test("re-selecting the active model does not post a config update", () => {
		render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)

		fireEvent.click(screen.getByTestId("model-selector-trigger"))
		fireEvent.change(screen.getByTestId("model-search-input"), { target: { value: "claude-sonnet-4-5" } })
		const items = screen.getAllByTestId("model-selector-item")
		const active = items.find((el) => el.querySelector(".lucide-check"))!
		fireEvent.click(active)

		expect(vscode.postMessage).not.toHaveBeenCalled()
		expect(screen.queryByTestId("model-search-input")).not.toBeInTheDocument()
	})

	test("hides deprecated models except the currently selected one", () => {
		staticModelsOverride.value = {
			"model-active": { ...base, deprecated: true },
			"model-old": { ...base, deprecated: true },
			"model-new": base,
		}

		render(
			<ModelSelector
				apiConfiguration={{ apiProvider: providerIdentifiers.anthropic, apiModelId: "model-active" }}
				title="Select model"
			/>,
		)

		fireEvent.click(screen.getByTestId("model-selector-trigger"))

		const labels = screen
			.getAllByTestId("model-selector-item")
			.map((el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent)
		expect(labels).toEqual(["model-active", "model-new"])
	})

	test("hides models excluded by the organization allow-list", () => {
		staticModelsOverride.value = { "model-a": base, "model-b": base, "model-c": base }
		extensionState.organizationAllowList = {
			allowAll: false,
			providers: { [providerIdentifiers.anthropic]: { allowAll: false, models: ["model-a", "model-c"] } },
		}

		render(
			<ModelSelector
				apiConfiguration={{ apiProvider: providerIdentifiers.anthropic, apiModelId: "model-a" }}
				title="Select model"
			/>,
		)
		fireEvent.click(screen.getByTestId("model-selector-trigger"))

		const labels = screen
			.getAllByTestId("model-selector-item")
			.map((el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent)
		expect(labels).toEqual(["model-a", "model-c"])
	})

	describe("dynamic-model providers", () => {
		const openRouterConfig: ProviderSettings = {
			apiProvider: providerIdentifiers.openrouter,
			openRouterModelId: "vendor/model-one",
		}

		test("lists router models and selects through openRouterModelId", () => {
			routerModelsResult.value = {
				isLoading: false,
				data: { openrouter: { "vendor/model-one": base, "vendor/model-two": base } },
			}

			render(<ModelSelector apiConfiguration={openRouterConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			const items = screen.getAllByTestId("model-selector-item")
			expect(items.map((el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent)).toEqual([
				"vendor/model-one",
				"vendor/model-two",
			])

			fireEvent.click(items[1])

			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "updateProfileModel",
				text: "default",
				values: {
					expectedProvider: providerIdentifiers.openrouter,
					patch: expect.objectContaining({ openRouterModelId: "vendor/model-two" }),
				},
			})
		})

		test("shows a loading state, not 'no results', while router models load", () => {
			routerModelsResult.value = { data: undefined, isLoading: true }

			render(<ModelSelector apiConfiguration={openRouterConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			expect(screen.getByText("chat:modelSelector.loading")).toBeInTheDocument()
			expect(screen.queryByText("common:ui.no_results")).not.toBeInTheDocument()
		})

		test("shows 'no results' when the router returns no models", () => {
			routerModelsResult.value = { data: { openrouter: {} }, isLoading: false }

			render(<ModelSelector apiConfiguration={openRouterConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			expect(screen.getByText("common:ui.no_results")).toBeInTheDocument()
			expect(screen.queryByText("chat:modelSelector.loading")).not.toBeInTheDocument()
		})

		test("shows 'no results' when the router request failed", () => {
			routerModelsResult.value = { data: undefined, isLoading: false }

			render(<ModelSelector apiConfiguration={openRouterConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			expect(screen.getByText("common:ui.no_results")).toBeInTheDocument()
		})

		test("does not request router models for providers without a model field", () => {
			render(
				<ModelSelector apiConfiguration={{ apiProvider: providerIdentifiers.fakeAi }} title="Select model" />,
			)

			expect(routerModelsResult.calls.length).toBeGreaterThan(0)
			expect(routerModelsResult.calls.every((opts) => (opts as { enabled: boolean }).enabled === false)).toBe(
				true,
			)
			expect(screen.getByTestId("model-selector-unsupported-trigger")).toBeInTheDocument()
		})
	})

	describe("Friendli (fetched catalog with a static fallback)", () => {
		const friendliConfig: ProviderSettings = {
			apiProvider: providerIdentifiers.friendli,
			apiModelId: "zai-org/GLM-5.2",
		}
		const staticIds = Object.keys(friendliModels).sort((a, b) => a.localeCompare(b))

		const openPicker = () => {
			render(<ModelSelector apiConfiguration={friendliConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))
			return screen
				.getAllByTestId("model-selector-item")
				.map((el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent)
		}

		test("requests the Friendli catalog", () => {
			openPicker()

			// useSelectedModel also calls useRouterModels, so require every Friendli call (incl. the picker's) to be enabled.
			const friendliCalls = routerModelsResult.calls.filter(
				(opts) => (opts as { provider?: string }).provider === providerIdentifiers.friendli,
			)
			expect(friendliCalls.length).toBeGreaterThan(0)
			expect(friendliCalls.every((opts) => (opts as { enabled: boolean }).enabled)).toBe(true)
		})

		test("lists the fetched catalog, including models missing from the static list", () => {
			routerModelsResult.value = {
				isLoading: false,
				data: { friendli: { "zai-org/GLM-5.2": base, "zai-org/GLM-5.3": base } },
			}

			expect(openPicker()).toEqual(["zai-org/GLM-5.2", "zai-org/GLM-5.3"])
		})

		test.each([
			["while loading", { data: undefined, isLoading: true }],
			["after a failed request", { data: undefined, isLoading: false }],
			["when the catalog is empty", { data: { friendli: {} }, isLoading: false }],
		])("falls back to the static list %s", (_label, result) => {
			routerModelsResult.value = result

			expect(openPicker()).toEqual(staticIds)
			expect(screen.queryByText("chat:modelSelector.loading")).not.toBeInTheDocument()
		})

		test("replaces the static list with the fetched catalog in the same mounted picker", () => {
			const listed = () =>
				screen
					.getAllByTestId("model-selector-item")
					.map((el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent)
			const { rerender } = render(<ModelSelector apiConfiguration={friendliConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))
			expect(listed()).toEqual(staticIds)

			routerModelsResult.value = {
				isLoading: false,
				data: { friendli: { "zai-org/GLM-5.3": base, "vendor/fetched-only": base } },
			}
			rerender(<ModelSelector apiConfiguration={friendliConfig} title="Select model" />)

			expect(listed()).toEqual(["vendor/fetched-only", "zai-org/GLM-5.3"])
		})
	})

	test("falls back to a degraded trigger for providers without a simple model list, and jumps to Settings on click", () => {
		render(
			<ModelSelector
				apiConfiguration={{ apiProvider: providerIdentifiers.openai, openAiModelId: "custom-model" }}
				title="Select model"
			/>,
		)

		expect(screen.queryByTestId("model-selector-trigger")).not.toBeInTheDocument()
		const unsupportedTrigger = screen.getByTestId("model-selector-unsupported-trigger")
		expect(unsupportedTrigger).toBeInTheDocument()

		fireEvent.click(unsupportedTrigger)

		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "switchTab", tab: "settings" })
	})

	describe("model capability indicators and hover tooltip content", () => {
		test("renders inline capability badges for vision, reasoning, cache, and disabled tools", () => {
			routerModelsResult.value = {
				data: {
					[providerIdentifiers.commandCode]: {
						"full-model": {
							contextWindow: 1_000_000,
							maxTokens: 32_768,
							supportsImages: true,
							supportsPromptCache: true,
							supportsReasoningEffort: ["disable", "low", "high"],
							supportsToolCalling: true,
						},
						"no-tools-model": {
							contextWindow: 64_000,
							supportsImages: false,
							supportsPromptCache: false,
							supportsToolCalling: false,
						},
					},
				},
				isLoading: false,
			}

			render(
				<ModelSelector
					apiConfiguration={{
						apiProvider: providerIdentifiers.commandCode,
						commandCodeModelId: "full-model",
					}}
					title="Select model"
				/>,
			)

			fireEvent.click(screen.getByTestId("model-selector-trigger"))
			const items = screen.getAllByTestId("model-selector-item")
			expect(items).toHaveLength(2)

			const fullItem = items[0]
			expect(fullItem.querySelector('[data-testid="model-cap-images"]')).toBeInTheDocument()
			expect(fullItem.querySelector('[data-testid="model-cap-reasoning"]')).toBeInTheDocument()
			expect(fullItem.querySelector('[data-testid="model-cap-cache"]')).toBeInTheDocument()
			expect(fullItem.querySelector('[data-testid="model-cap-no-tools"]')).not.toBeInTheDocument()

			const noToolsItem = items[1]
			expect(noToolsItem.querySelector('[data-testid="model-cap-images"]')).not.toBeInTheDocument()
			expect(noToolsItem.querySelector('[data-testid="model-cap-no-tools"]')).toBeInTheDocument()
		})

		test("renders detailed capability summary for hover tooltip", () => {
			render(
				<ModelCapabilityTooltipContent
					modelId="deepseek/deepseek-v4.1-flash"
					modelInfo={{
						displayName: "DeepSeek V4.1 Flash",
						contextWindow: 1_000_000,
						maxTokens: 32_768,
						supportsImages: false,
						supportsPromptCache: false,
						supportsReasoningEffort: ["disable", "low", "high", "max"],
						supportsToolCalling: true,
					}}
				/>,
			)

			const tooltip = screen.getByTestId("model-capability-tooltip")
			expect(tooltip).toHaveTextContent("DeepSeek V4.1 Flash")
			expect(tooltip).toHaveTextContent("deepseek/deepseek-v4.1-flash")
			expect(tooltip).toHaveTextContent("chat:modelSelector.imagesNotSupported")
			expect(tooltip).toHaveTextContent("chat:modelSelector.reasoningSupported (low, high, max)")
			expect(tooltip).toHaveTextContent("chat:modelSelector.cacheNotSupported")
			expect(tooltip).toHaveTextContent("chat:modelSelector.toolsSupported")
		})
	})

	describe("pinned provider profiles", () => {
		test("shows only pinned profiles below search and switches profile on click", () => {
			extensionState.currentApiConfigName = "Command"
			extensionState.listApiConfigMeta = [
				{
					id: "cfg-1",
					name: "Command",
					apiProvider: providerIdentifiers.commandCode,
					modelId: "deepseek/deepseek-v4-flash",
				},
				{
					id: "cfg-2",
					name: "Anthropic Work",
					apiProvider: providerIdentifiers.anthropic,
					modelId: "claude-sonnet-4-6",
				},
				{
					id: "cfg-3",
					name: "Unpinned",
					apiProvider: providerIdentifiers.openaiNative,
					modelId: "gpt-5.4",
				},
			]
			extensionState.pinnedApiConfigs = { "cfg-1": true, "cfg-2": true }

			render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			const pinnedSection = screen.getByTestId("model-selector-pinned-profiles")
			expect(pinnedSection).toHaveTextContent("chat:modelSelector.pinnedProfiles")

			const pinnedButtons = screen.getAllByTestId("model-selector-pinned-profile")
			expect(pinnedButtons).toHaveLength(2)
			expect(pinnedButtons[0]).toHaveTextContent("Command")
			expect(pinnedButtons[0]).toHaveAttribute("aria-pressed", "true")
			expect(pinnedButtons[1]).toHaveTextContent("Anthropic Work")
			expect(pinnedButtons[1]).toHaveAttribute("aria-pressed", "false")

			fireEvent.click(pinnedButtons[1])
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "loadApiConfigurationById",
				text: "cfg-2",
			})
		})

		test("allows pinning and unpinning provider profiles inline via manage-profiles toggle", () => {
			extensionState.listApiConfigMeta = [
				{
					id: "cfg-1",
					name: "Command",
					apiProvider: providerIdentifiers.commandCode,
					modelId: "deepseek/deepseek-v4-flash",
				},
				{
					id: "cfg-2",
					name: "Anthropic Work",
					apiProvider: providerIdentifiers.anthropic,
					modelId: "claude-sonnet-4-6",
				},
			]
			extensionState.pinnedApiConfigs = { "cfg-1": true }

			render(<ModelSelector apiConfiguration={anthropicConfig} title="Select model" />)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			fireEvent.click(screen.getByTestId("model-selector-manage-profiles"))
			const pinProfile2 = screen.getByTestId("model-selector-pin-profile-cfg-2")
			expect(pinProfile2).toHaveAttribute("aria-pressed", "false")

			fireEvent.click(pinProfile2)
			expect(extensionState.togglePinnedApiConfig).toHaveBeenCalledWith("cfg-2")
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "toggleApiConfigPin",
				text: "cfg-2",
			})
		})

		test("pins and unpins models per provider and renders pinned models first", () => {
			staticModelsOverride.value = {
				"model-alpha": { ...base, supportsImages: true },
				"model-beta": { ...base },
			}
			extensionState.pinnedModels = {
				[`${providerIdentifiers.anthropic}:model-beta`]: true,
			}

			render(
				<ModelSelector
					apiConfiguration={{ apiProvider: providerIdentifiers.anthropic, apiModelId: "model-alpha" }}
					title="Select model"
				/>,
			)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			expect(screen.getByText("chat:modelSelector.pinnedModels")).toBeInTheDocument()
			expect(screen.getByText("chat:modelSelector.allModels")).toBeInTheDocument()

			const names = screen.getAllByTestId("model-selector-name").map((el) => el.textContent)
			expect(names).toEqual(["model-beta", "model-alpha"])

			const pinButtons = screen.getAllByTestId("model-selector-pin-model")
			expect(pinButtons[0]).toHaveAttribute("aria-pressed", "true")
			expect(pinButtons[1]).toHaveAttribute("aria-pressed", "false")

			fireEvent.click(pinButtons[1])
			expect(extensionState.togglePinnedModel).toHaveBeenCalledWith(
				`${providerIdentifiers.anthropic}:model-alpha`,
			)
			expect(vscode.postMessage).toHaveBeenCalledWith({
				type: "toggleModelPin",
				text: `${providerIdentifiers.anthropic}:model-alpha`,
			})
		})

		test("attaches capability tooltip trigger only to capability icons (with info fallback)", () => {
			staticModelsOverride.value = {
				"model-rich": { ...base, supportsImages: true },
				"model-plain": { ...base },
			}

			render(
				<ModelSelector
					apiConfiguration={{ apiProvider: providerIdentifiers.anthropic, apiModelId: "model-rich" }}
					title="Select model"
				/>,
			)
			fireEvent.click(screen.getByTestId("model-selector-trigger"))

			const items = screen.getAllByTestId("model-selector-item")
			const triggers = screen.getAllByTestId("model-selector-caps-trigger")
			expect(triggers).toHaveLength(2)

			const richItem = items.find(
				(el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent === "model-rich",
			)
			const plainItem = items.find(
				(el) => el.querySelector('[data-testid="model-selector-name"]')?.textContent === "model-plain",
			)
			expect(richItem).toBeDefined()
			expect(plainItem).toBeDefined()

			const richTrigger = richItem!.querySelector('[data-testid="model-selector-caps-trigger"]')
			const plainTrigger = plainItem!.querySelector('[data-testid="model-selector-caps-trigger"]')
			expect(richTrigger).toBeInTheDocument()
			expect(plainTrigger).toBeInTheDocument()
			expect(richTrigger!.querySelector('[data-testid="model-cap-images"]')).toBeInTheDocument()
			expect(plainTrigger!.querySelector('[data-testid="model-cap-info"]')).toBeInTheDocument()
		})
	})
})
