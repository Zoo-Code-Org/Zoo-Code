import { fireEvent, render, screen } from "@testing-library/react"

import { providerIdentifiers, type OrganizationAllowList } from "@roo-code/types"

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
vi.mock("../RequestyBalanceDisplay", () => ({ RequestyBalanceDisplay: () => null }))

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
		const action = screen.getByText("settings:providers.getRequestyApiKey").closest("a")
		expect(action).toHaveAttribute("aria-disabled", "true")
		expect(action).not.toHaveAttribute("href")
		rerender(<Requesty {...props} />)
		expect(screen.getByRole("link")).toHaveAttribute(
			"href",
			expect.stringContaining("https://router.custom.example/oauth/authorize"),
		)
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
		const callbackUrl = new URL(href!).searchParams.get("callback_url")
		expect(callbackUrl).not.toBeNull()
		expect(new URL(callbackUrl!).pathname).toMatch(new RegExp(`/${providerIdentifiers.requesty}$`))

		fireEvent.click(screen.getByTestId("refresh-button"))
		expect(postMessage).toHaveBeenCalledWith({
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.requesty, refresh: true },
		})
	})
})
