import { fireEvent, screen } from "@testing-library/react"
import { renderWithExtensionState as render, makeExtensionState } from "@/utils/test-utils"

import { providerIdentifiers, type OrganizationAllowList, type ProviderSettings } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

import { Requesty } from "../Requesty"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeTextField: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	VSCodeCheckbox: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock("@src/components/ui", () => ({
	Button: ({ children, onClick }: React.ComponentProps<"button">) => (
		<button data-testid="refresh-button" onClick={onClick}>
			{children}
		</button>
	),
}))

vi.mock("../../ModelPicker", () => ({ ModelPicker: () => null }))
const balance = vi.hoisted(() => ({ render: vi.fn() }))
vi.mock("../RequestyBalanceDisplay", () => ({
	RequestyBalanceDisplay: (props: { apiKey: string; baseUrl?: string }) => {
		balance.render(props)
		return <span data-testid="requesty-balance" />
	},
}))

describe("Requesty", () => {
	const organizationAllowList: OrganizationAllowList = { allowAll: true, providers: {} }

	it.each([
		"https://",
		"not-a-url",
		"https://custom.example:bad/v1",
		"ftp://custom.example/v1",
		"https://user:secret@custom.example/v1",
	])("keeps settings editable when the custom URL becomes %s", (requestyBaseUrl) => {
		const props = {
			apiConfiguration: {
				apiProvider: providerIdentifiers.requesty,
				requestyBaseUrl: "https://router.custom.example/v1",
			},
			setApiConfigurationField: vi.fn(),
			refetchRouterModels: vi.fn(),
			organizationAllowList,
			uriScheme: "vscode",
		}
		const { rerender } = render(<Requesty {...props} />)
		expect(screen.getByRole("link").getAttribute("href")).toContain("https://router.custom.example/oauth/authorize")
		rerender(<Requesty {...props} apiConfiguration={{ ...props.apiConfiguration, requestyBaseUrl }} />)
		expect(screen.queryByRole("link")).toBeNull()
		expect(screen.getByTestId("refresh-button")).toBeInTheDocument()
		const action = screen.getByRole("button", { name: "settings:providers.getRequestyApiKey" })
		expect(action).toBeDisabled()
		expect(screen.getByRole("alert")).toHaveTextContent("settings:providers.requestyInvalidBaseUrl")
		rerender(<Requesty {...props} />)
		expect(screen.getByRole("link")).toHaveAttribute(
			"href",
			expect.stringContaining("https://router.custom.example/oauth/authorize"),
		)
	})

	it.each(["https://proxy.co", "https://", "", undefined])(
		"does not query an unsaved endpoint %s",
		(requestyBaseUrl) => {
			const saved: ProviderSettings = {
				apiProvider: providerIdentifiers.requesty,
				requestyBaseUrl: "https://proxy.company.com/v1",
				requestyApiKey: "saved-key",
			}
			const props = {
				apiConfiguration: saved,
				setApiConfigurationField: vi.fn(),
				refetchRouterModels: vi.fn(),
				organizationAllowList,
				uriScheme: "vscode",
			}
			const { rerender } = render(<Requesty {...props} />, {
				state: makeExtensionState({ apiConfiguration: saved }),
			})
			expect(screen.getByTestId("requesty-balance")).toBeInTheDocument()
			expect(balance.render).toHaveBeenLastCalledWith({
				baseUrl: saved.requestyBaseUrl,
				apiKey: saved.requestyApiKey,
			})
			balance.render.mockClear()
			rerender(<Requesty {...props} apiConfiguration={{ ...saved, requestyBaseUrl }} />)
			expect(screen.queryByTestId("requesty-balance")).toBeNull()
			expect(balance.render).not.toHaveBeenCalled()
			rerender(<Requesty {...props} apiConfiguration={{ ...saved, requestyApiKey: "edited-key" }} />)
			expect(screen.queryByTestId("requesty-balance")).toBeNull()
			expect(balance.render).not.toHaveBeenCalled()
			rerender(<Requesty {...props} />)
			expect(screen.getByTestId("requesty-balance")).toBeInTheDocument()
		},
	)

	it.each(["https://router.custom.example/v1", "https://router.requesty.ai:8443/v1", "http://localhost:3000/v1"])(
		"binds the configured destination into the OAuth callback: %s",
		(requestyBaseUrl) => {
			render(
				<Requesty
					apiConfiguration={{ apiProvider: providerIdentifiers.requesty, requestyBaseUrl }}
					setApiConfigurationField={vi.fn()}
					refetchRouterModels={vi.fn()}
					organizationAllowList={organizationAllowList}
					uriScheme="vscode"
				/>,
			)
			const href = screen.getByRole("link").getAttribute("href")
			if (!href) throw new Error("Missing OAuth link")
			const callback = new URL(href).searchParams.get("callback_url")
			if (!callback) throw new Error("Missing callback URL")
			expect(new URL(callback).searchParams.get("baseUrl")).toBe(new URL(requestyBaseUrl).toString())
			expect(new URL(href).origin).toBe(new URL(requestyBaseUrl).origin)
		},
	)

	it("shows refresh errors and clears them after a successful refresh", () => {
		render(
			<Requesty
				apiConfiguration={{ apiProvider: providerIdentifiers.requesty }}
				setApiConfigurationField={vi.fn()}
				refetchRouterModels={vi.fn()}
				organizationAllowList={organizationAllowList}
			/>,
		)
		fireEvent(
			window,
			new MessageEvent("message", {
				data: {
					type: "singleRouterModelFetchResponse",
					values: { provider: providerIdentifiers.requesty },
					success: false,
					error: "Refresh failed",
				},
			}),
		)
		expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed")
		fireEvent(
			window,
			new MessageEvent("message", { data: { type: "routerModels", routerModels: { requesty: {} } } }),
		)
		expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed")
		fireEvent(
			window,
			new MessageEvent("message", {
				data: {
					type: "singleRouterModelFetchResponse",
					values: { provider: providerIdentifiers.litellm },
					success: false,
					error: "Unrelated failure",
				},
			}),
		)
		expect(screen.getByRole("alert")).toHaveTextContent("Refresh failed")
		fireEvent(
			window,
			new MessageEvent("message", {
				data: { type: "routerModels", routerModels: { requesty: { "valid/model": { contextWindow: 8192 } } } },
			}),
		)
		expect(screen.queryByRole("alert")).toBeNull()
	})

	it("uses the canonical Requesty identifier for OAuth and model refresh", () => {
		const postMessage = vi.spyOn(vscode, "postMessage").mockImplementation(() => undefined)

		render(
			<Requesty
				apiConfiguration={{ apiProvider: providerIdentifiers.requesty }}
				setApiConfigurationField={vi.fn()}
				refetchRouterModels={vi.fn()}
				organizationAllowList={organizationAllowList}
				uriScheme="vscode"
			/>,
		)

		const href = screen.getByRole("link").getAttribute("href")
		expect(href).not.toBeNull()
		if (!href) throw new Error("Missing OAuth link")
		expect(new URL(href).origin).toBe("https://app.requesty.ai")
		const callbackUrl = new URL(href).searchParams.get("callback_url")
		expect(callbackUrl).not.toBeNull()
		expect(new URL(callbackUrl!).searchParams.has("baseUrl")).toBe(false)
		expect(new URL(callbackUrl!).pathname).toMatch(new RegExp(`/${providerIdentifiers.requesty}$`))

		fireEvent.click(screen.getByTestId("refresh-button"))
		expect(postMessage).toHaveBeenCalledWith({
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.requesty, refresh: true },
		})
	})
})
