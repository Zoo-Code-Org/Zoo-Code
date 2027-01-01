import { render, screen, fireEvent } from "@testing-library/react"

import type { ProviderSettings, OrganizationAllowList, RouterModels } from "@roo-code/types"
import { cloudWiseDefaultModelId } from "@roo-code/types"

import { CloudWise } from "../CloudWise"

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeTextField: ({ children, value, onInput, type }: any) => (
		<div>
			{children}
			<input type={type} value={value} onChange={(e) => onInput(e)} data-testid="api-key-input" />
		</div>
	),
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@src/components/common/VSCodeButtonLink", () => ({
	VSCodeButtonLink: ({ children, href }: any) => (
		<a href={href} data-testid="get-api-key-link">
			{children}
		</a>
	),
}))

// Stub ModelPicker so we can assert the props it receives without pulling in its hooks.
vi.mock("../../ModelPicker", () => ({
	ModelPicker: ({ defaultModelId, modelIdKey, serviceName, models }: any) => (
		<div
			data-testid="model-picker"
			data-default-model-id={defaultModelId}
			data-model-id-key={modelIdKey}
			data-service-name={serviceName}
			data-model-count={models ? Object.keys(models).length : -1}
			data-model-ids={models ? Object.keys(models).join(",") : ""}
		/>
	),
}))

describe("CloudWise", () => {
	const organizationAllowList: OrganizationAllowList = { allowAll: true, providers: {} }
	const mockSetApiConfigurationField = vi.fn()

	const renderComponent = (apiConfiguration: ProviderSettings) =>
		render(
			<CloudWise
				apiConfiguration={apiConfiguration}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={organizationAllowList}
			/>,
		)

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("updates the API key via setApiConfigurationField on input", () => {
		renderComponent({ cloudWiseApiKey: "" })

		fireEvent.change(screen.getByTestId("api-key-input"), { target: { value: "secret-key" } })

		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("cloudWiseApiKey", "secret-key")
	})

	it("shows the get-API-key CTA only when no API key is set", () => {
		const { rerender } = renderComponent({ cloudWiseApiKey: "" })
		const link = screen.getByTestId("get-api-key-link")
		expect(link).toBeInTheDocument()
		expect(link).toHaveAttribute("href", "https://maas-us.cloudwise.ai")

		rerender(
			<CloudWise
				apiConfiguration={{ cloudWiseApiKey: "already-set" }}
				setApiConfigurationField={mockSetApiConfigurationField}
				organizationAllowList={organizationAllowList}
			/>,
		)
		expect(screen.queryByTestId("get-api-key-link")).not.toBeInTheDocument()
	})

	it("wires the ModelPicker with the CloudWise defaults", () => {
		renderComponent({ cloudWiseApiKey: "key" })

		const picker = screen.getByTestId("model-picker")
		expect(picker).toHaveAttribute("data-default-model-id", cloudWiseDefaultModelId)
		expect(picker).toHaveAttribute("data-model-id-key", "cloudWiseModelId")
		expect(picker).toHaveAttribute("data-service-name", "CloudWise MaaS")
	})

	it("passes the CloudWise model list from routerModels to the picker", () => {
		render(
			<CloudWise
				apiConfiguration={{ cloudWiseApiKey: "key" }}
				setApiConfigurationField={mockSetApiConfigurationField}
				routerModels={
					{ cloudwise: { "glm-5.3": { maxTokens: 1, contextWindow: 2, supportsPromptCache: true } } } as any
				}
				organizationAllowList={organizationAllowList}
			/>,
		)
		expect(screen.getByTestId("model-picker")).toBeInTheDocument()
	})

	it("renders the API key label and storage notice from translations", () => {
		renderComponent({ cloudWiseApiKey: "" })

		expect(screen.getByText("settings:providers.cloudWiseApiKey")).toBeInTheDocument()
		expect(screen.getByText("settings:providers.apiKeyStorageNotice")).toBeInTheDocument()
		expect(screen.getByText("settings:providers.getCloudWiseApiKey")).toBeInTheDocument()
	})

	it("leaves the CTA label out once a key is present", () => {
		renderComponent({ cloudWiseApiKey: "set" })

		expect(screen.queryByText("settings:providers.getCloudWiseApiKey")).not.toBeInTheDocument()
		expect(screen.getByText("settings:providers.apiKeyStorageNotice")).toBeInTheDocument()
	})

	it("clears the field back to an empty string", () => {
		renderComponent({ cloudWiseApiKey: "set" })

		fireEvent.change(screen.getByTestId("api-key-input"), { target: { value: "" } })

		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("cloudWiseApiKey", "")
	})

	it("handles a missing apiConfiguration key without crashing", () => {
		renderComponent({})

		expect(screen.getByTestId("api-key-input")).toHaveValue("")
		expect(screen.getByTestId("get-api-key-link")).toBeInTheDocument()
	})

	it("falls back to an empty model list when routerModels has no cloudwise entry", () => {
		render(
			<CloudWise
				apiConfiguration={{ cloudWiseApiKey: "key" }}
				setApiConfigurationField={mockSetApiConfigurationField}
				routerModels={{} as RouterModels}
				organizationAllowList={organizationAllowList}
			/>,
		)
		expect(screen.getByTestId("model-picker")).toHaveAttribute("data-model-count", "0")
	})

	it("passes the fetched catalog through to the picker", () => {
		render(
			<CloudWise
				apiConfiguration={{ cloudWiseApiKey: "key" }}
				setApiConfigurationField={mockSetApiConfigurationField}
				routerModels={
					{
						cloudwise: {
							"glm-5.3": { maxTokens: 1, contextWindow: 2, supportsPromptCache: true },
							"kimi-k3": { maxTokens: 1, contextWindow: 2, supportsPromptCache: true },
						},
					} as unknown as RouterModels
				}
				organizationAllowList={organizationAllowList}
			/>,
		)
		const picker = screen.getByTestId("model-picker")
		expect(picker).toHaveAttribute("data-model-count", "2")
		expect(picker).toHaveAttribute("data-model-ids", "glm-5.3,kimi-k3")
	})
})
