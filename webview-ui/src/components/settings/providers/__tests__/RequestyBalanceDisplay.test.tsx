import { render, screen } from "@testing-library/react"
import type { ComponentProps } from "react"
import type { ProviderInfoResultMap } from "@roo-code/types"
import { RequestyBalanceDisplay } from "../RequestyBalanceDisplay"

const query = vi.hoisted((): { data: ProviderInfoResultMap["requestyKeyInfo"] } => ({
	data: { name: "key", monthly_limit: "100", monthly_spend: "5", org_balance: "95", config: {} },
}))
vi.mock("@/components/ui/hooks/useRequestyKeyInfo", () => ({ useRequestyKeyInfo: () => query }))
vi.mock("@vscode/webview-ui-toolkit/react", () => ({ VSCodeLink: (props: ComponentProps<"a">) => <a {...props} /> }))

describe("Requesty balance destination", () => {
	it.each([undefined, "https://router.custom.example/v1", "https://router.requesty.ai:8443/v1"])(
		"renders the configured balance link for %s",
		(baseUrl) => {
			render(<RequestyBalanceDisplay baseUrl={baseUrl} apiKey="key" />)
			const expected = baseUrl ? new URL(baseUrl).origin : "https://app.requesty.ai"
			expect(screen.getByRole("link")).toHaveAttribute("href", expected + "/settings")
		},
	)
	it.each([
		"https://",
		"not-a-url",
		"https://custom.example:bad/v1",
		"ftp://custom.example/v1",
		"https://user:secret@custom.example/v1",
	])("drops stale balance links while the URL is %s", (baseUrl) => {
		const { rerender } = render(<RequestyBalanceDisplay baseUrl="https://router.custom.example/v1" apiKey="key" />)
		expect(screen.getByRole("link")).toHaveAttribute("href", "https://router.custom.example/settings")
		rerender(<RequestyBalanceDisplay baseUrl={baseUrl} apiKey="key" />)
		expect(screen.queryByRole("link")).toBeNull()
		rerender(<RequestyBalanceDisplay baseUrl="https://router.custom.example/v1" apiKey="key" />)
		expect(screen.getByRole("link")).toHaveAttribute("href", "https://router.custom.example/settings")
	})
})
