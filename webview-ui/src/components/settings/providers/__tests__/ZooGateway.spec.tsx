import {
	RouterModelsMessageType,
	providerIdentifiers,
	pickZooPassDefaultModelId,
	zooGatewayDefaultModelId,
	zooPassDefaultModelId,
} from "@roo-code/types"
import React from "react"
import {
	act,
	createTestQueryClient,
	fireEvent,
	render,
	renderWithExtensionState,
	screen,
	waitFor,
} from "@/utils/test-utils"
import type { ModelInfo, ProviderSettings, RouterModels } from "@roo-code/types"

import { ZooGateway, ZooPass, pickZooGatewayDefaultModelId } from "../ZooGateway"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

const extensionStateMock = {
	apiConfiguration: undefined as ProviderSettings | undefined,
	zooCodeIsAuthenticated: true,
	zooCodeUserEmail: "user@example.com",
	zooCodeUserName: "User",
	zooCodeBaseUrl: "https://www.zoocode.dev",
	uriScheme: "vscode",
	deviceName: "Test Device",
}

vi.mock("@src/context/ExtensionStateContext", () => ({
	useExtensionState: () => extensionStateMock,
	ExtensionStateContextProvider: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock("@src/oauth/urls", () => ({
	getZooCodeAuthUrl: () => "https://www.zoocode.dev/dashboard/connect",
}))

const baseInfo: ModelInfo = {
	maxTokens: 8192,
	contextWindow: 200000,
	supportsImages: false,
	supportsPromptCache: false,
	inputPrice: 1,
	outputPrice: 2,
}

function buildRouterModels(modelIds: string[]): RouterModels {
	const models = Object.fromEntries(modelIds.map((id) => [id, baseInfo]))
	return { "zoo-gateway": models } as unknown as RouterModels
}

describe("pickZooGatewayDefaultModelId", () => {
	it("falls back to the static default when the catalog is empty", () => {
		expect(pickZooGatewayDefaultModelId([])).toBe("anthropic/claude-sonnet-4.5")
	})

	it("prefers an exact anthropic/claude-sonnet-4.5 match", () => {
		const result = pickZooGatewayDefaultModelId([
			"anthropic/claude-sonnet-4",
			"anthropic/claude-sonnet-4.5",
			"openai/gpt-4o",
		])
		expect(result).toBe("anthropic/claude-sonnet-4.5")
	})

	it("matches a Bedrock-style claude-sonnet-4-5 id", () => {
		const result = pickZooGatewayDefaultModelId([
			"anthropic.claude-sonnet-4-20250514-v1:0",
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
		])
		expect(result).toBe("anthropic.claude-sonnet-4-5-20250929-v1:0")
	})

	it("falls back to claude sonnet 4 when 4.5 is not in the catalog", () => {
		const result = pickZooGatewayDefaultModelId(["openai/gpt-4o", "anthropic/claude-sonnet-4"])
		expect(result).toBe("anthropic/claude-sonnet-4")
	})

	it("falls back to the first available id when no claude sonnet is present", () => {
		const result = pickZooGatewayDefaultModelId(["openai/gpt-4o", "google/gemini-2.5-pro"])
		expect(result).toBe("openai/gpt-4o")
	})
})

describe("ZooGateway component", () => {
	const baseProps = {
		organizationAllowList: { allowAll: true, providers: {} },
		setApiConfigurationField: vi.fn(),
	}

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("auto-selects the resolved default model when the profile has no model id", async () => {
		const setApiConfigurationField = vi.fn()
		render(
			<ZooGateway
				apiConfiguration={{ apiProvider: providerIdentifiers.zooGateway } as ProviderSettings}
				setApiConfigurationField={setApiConfigurationField}
				routerModels={buildRouterModels(["anthropic/claude-sonnet-4", "anthropic/claude-sonnet-4.5"])}
				organizationAllowList={baseProps.organizationAllowList}
			/>,
		)

		await waitFor(() => {
			expect(setApiConfigurationField).toHaveBeenCalledWith(
				"zooGatewayModelId",
				"anthropic/claude-sonnet-4.5",
				false,
			)
		})
	})

	it("offers Save when the resolved default differs from the runtime default", async () => {
		const setApiConfigurationField = vi.fn()
		render(
			<ZooGateway
				apiConfiguration={{ apiProvider: providerIdentifiers.zooGateway } as ProviderSettings}
				setApiConfigurationField={setApiConfigurationField}
				routerModels={buildRouterModels(["anthropic/claude-sonnet-5"])}
				organizationAllowList={baseProps.organizationAllowList}
			/>,
		)

		await waitFor(() => {
			expect(setApiConfigurationField).toHaveBeenCalledWith(
				"zooGatewayModelId",
				"anthropic/claude-sonnet-5",
				true,
			)
		})
	})

	it("does not overwrite a model id that is already valid for the catalog", async () => {
		const setApiConfigurationField = vi.fn()
		render(
			<ZooGateway
				apiConfiguration={
					{
						apiProvider: providerIdentifiers.zooGateway,
						zooGatewayModelId: "anthropic/claude-sonnet-4.5",
					} as ProviderSettings
				}
				setApiConfigurationField={setApiConfigurationField}
				routerModels={buildRouterModels(["anthropic/claude-sonnet-4", "anthropic/claude-sonnet-4.5"])}
				organizationAllowList={baseProps.organizationAllowList}
			/>,
		)

		await waitFor(() => {
			expect(setApiConfigurationField).not.toHaveBeenCalled()
		})
	})

	it("does nothing while the catalog is still empty (router models loading)", () => {
		const setApiConfigurationField = vi.fn()
		render(
			<ZooGateway
				apiConfiguration={{ apiProvider: providerIdentifiers.zooGateway } as ProviderSettings}
				setApiConfigurationField={setApiConfigurationField}
				routerModels={undefined}
				organizationAllowList={baseProps.organizationAllowList}
			/>,
		)

		expect(setApiConfigurationField).not.toHaveBeenCalled()
	})

	it("renders the sign-in validation error inline when not authenticated", () => {
		const original = extensionStateMock.zooCodeIsAuthenticated
		extensionStateMock.zooCodeIsAuthenticated = false
		try {
			render(
				<ZooGateway
					apiConfiguration={{ apiProvider: providerIdentifiers.zooGateway } as ProviderSettings}
					setApiConfigurationField={vi.fn()}
					routerModels={buildRouterModels(["anthropic/claude-sonnet-4"])}
					organizationAllowList={baseProps.organizationAllowList}
				/>,
			)

			expect(screen.getByText("settings:validation.zooGatewaySignIn")).toBeInTheDocument()
		} finally {
			extensionStateMock.zooCodeIsAuthenticated = original
		}
	})
})

describe.each([
	["Zoo Gateway", ZooGateway, providerIdentifiers.zooGateway, "zooGatewayModelId", zooGatewayDefaultModelId],
	["Zoo Pass", ZooPass, providerIdentifiers.zooPass, "zooPassModelId", zooPassDefaultModelId],
] as const)("%s configured model", (_name, Settings, provider, modelIdKey, runtimeDefault) => {
	afterEach(() => {
		extensionStateMock.apiConfiguration = undefined
		vi.useRealTimers()
	})

	it.each([
		["is saved, while the catalog loads", true, false],
		["is saved, after the catalog loads", true, true],
		["is selected but not saved, while the catalog loads", false, false],
		["is selected but not saved, after the catalog loads", false, true],
	])("stays selected when the catalog does not list it and it %s", (_case, isSaved, isLoaded) => {
		const setApiConfigurationField = vi.fn()
		const routerModels = {
			[provider]: { "vendor/available": baseInfo, "vendor/other": baseInfo },
		} as unknown as RouterModels
		const apiConfiguration: ProviderSettings = { apiProvider: provider, [modelIdKey]: "vendor/unavailable" }
		extensionStateMock.apiConfiguration = isSaved ? apiConfiguration : undefined
		const queryClient = createTestQueryClient()
		if (isLoaded) {
			queryClient.setQueryData([RouterModelsMessageType.routerModels, provider], routerModels)
		}

		renderWithExtensionState(
			<Settings
				apiConfiguration={apiConfiguration}
				setApiConfigurationField={setApiConfigurationField}
				routerModels={routerModels}
				organizationAllowList={{ allowAll: true, providers: {} }}
			/>,
			{ queryClient },
		)

		expect(screen.getByTestId("model-picker-button").textContent).toBe("vendor/unavailable")
		expect(setApiConfigurationField).not.toHaveBeenCalled()
	})

	it.each([
		["another ID", "vendor/custom"],
		["the runtime default", runtimeDefault],
		["an earlier suggestion", "vendor/suggested"],
	])("stays selected when the user enters %s and the catalog does not list it", (_case, customModelId) => {
		vi.useFakeTimers()
		const catalog = (...ids: string[]) =>
			({ [provider]: Object.fromEntries(ids.map((id) => [id, baseInfo])) }) as unknown as RouterModels
		const queryClient = createTestQueryClient()

		function SettingsHarness() {
			const [draft, setDraft] = React.useState<ProviderSettings>({ apiProvider: provider })
			const [routerModels, setRouterModels] = React.useState(catalog("vendor/suggested", "vendor/available"))
			return (
				<>
					<button onClick={() => setRouterModels(catalog("vendor/available"))}>Update catalog</button>
					<Settings
						apiConfiguration={draft}
						setApiConfigurationField={(field, value) => setDraft((prev) => ({ ...prev, [field]: value }))}
						routerModels={routerModels}
						organizationAllowList={{ allowAll: true, providers: {} }}
					/>
				</>
			)
		}
		renderWithExtensionState(<SettingsHarness />, { queryClient })
		expect(screen.getByTestId("model-picker-button").textContent).toBe("vendor/suggested")
		fireEvent.click(screen.getByTestId("model-picker-button"))
		fireEvent.click(screen.getByTestId("model-option-vendor/available"))
		// The picker clears its search text 100 ms after a selection.
		act(() => vi.advanceTimersByTime(100))
		fireEvent.click(screen.getByText("Update catalog"))
		expect(screen.getByTestId("model-picker-button").textContent).toBe("vendor/available")

		fireEvent.click(screen.getByTestId("model-picker-button"))
		fireEvent.change(screen.getByTestId("model-input"), { target: { value: customModelId } })
		fireEvent.click(screen.getByTestId("use-custom-model"))
		act(() => vi.advanceTimersByTime(100))

		expect(screen.getByTestId("model-picker-button").textContent).toBe(customModelId)
	})
})

describe("pickZooPassDefaultModelId", () => {
	it("prefers the Zoo Pass default when the pass lists it", () => {
		expect(pickZooPassDefaultModelId(["deepseek/deepseek-v4.1-flash-1214", "zai/glm-5.3-flash"])).toBe(
			"zai/glm-5.3-flash",
		)
	})

	it("uses the first listed model otherwise, and the static default when the list is empty", () => {
		expect(pickZooPassDefaultModelId(["deepseek/deepseek-v4.1-flash-1214"])).toBe(
			"deepseek/deepseek-v4.1-flash-1214",
		)
		expect(pickZooPassDefaultModelId([])).toBe("zai/glm-5.3-flash")
	})
})

it("shows only the Pass catalog and distinguishes initialization from selection", () => {
	const setApiConfigurationField = vi.fn()
	render(
		<ZooPass
			apiConfiguration={{ apiProvider: providerIdentifiers.zooPass }}
			setApiConfigurationField={setApiConfigurationField}
			routerModels={{
				...buildRouterModels(["anthropic/claude-sonnet-4"]),
				"zoo-pass": { "zai/glm-5.3-flash": baseInfo, "deepseek/deepseek-v4.1-flash-1214": baseInfo },
			}}
			organizationAllowList={{ allowAll: true, providers: {} }}
		/>,
	)
	fireEvent.click(screen.getByTestId("model-picker-button"))
	expect(screen.queryByTestId("model-option-anthropic/claude-sonnet-4")).not.toBeInTheDocument()
	expect(screen.getByTestId("model-option-zai/glm-5.3-flash")).toBeInTheDocument()
	expect(setApiConfigurationField).toHaveBeenCalledTimes(1)
	expect(setApiConfigurationField).toHaveBeenCalledWith("zooPassModelId", "zai/glm-5.3-flash", false)
	fireEvent.click(screen.getByTestId("model-option-deepseek/deepseek-v4.1-flash-1214"))
	expect(setApiConfigurationField).toHaveBeenLastCalledWith("zooPassModelId", "deepseek/deepseek-v4.1-flash-1214")
})
