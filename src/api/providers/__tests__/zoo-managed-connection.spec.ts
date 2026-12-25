import axios from "axios"

import { getZooCodeBaseUrl, initZooCodeAuth } from "../../../services/zoo-code-auth"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { getZooGatewayModels } from "../fetchers/zoo-gateway"
import { ZooGatewayHandler } from "../zoo-gateway"

vi.mock("axios")
vi.mock("../../../i18n", () => ({ t: (key: string) => key }))
vi.mock("@roo-code/telemetry", () => ({ TelemetryService: { instance: { captureEvent: vi.fn() } } }))
vi.mock("vscode", () => ({
	workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
}))

describe("managed Zoo legacy credential boundaries", () => {
	afterEach(() => vi.restoreAllMocks())

	it.each(["foreign", "same", "absent"] as const)(
		"ignores removed legacy URLs through handler and catalog entry points (%s)",
		async (origin) => {
			const context = makeExtensionContext()
			context.secrets.onDidChange = vi.fn(() => ({ dispose: vi.fn() }))
			await initZooCodeAuth(context)
			const root = getZooCodeBaseUrl()
			const zooGatewayBaseUrl =
				origin === "foreign"
					? "https://previous.example/api/gateway/v1"
					: origin === "same"
						? `${root}/old`
						: undefined
			const options = { zooGatewayBaseUrl, zooSessionToken: "legacy-token" }
			const handler = new ZooGatewayHandler(options)
			const expected = "legacy-token"
			expect(handler["apiKey"]).toBe(expected)
			expect(handler["getCatalogApiKey"]()).toBe(expected)
			const catalog = vi.mocked(axios.get).mockResolvedValue({ data: { object: "list", data: [] } })
			catalog.mockClear()
			await expect(getZooGatewayModels(options)).resolves.toEqual({})
			expect(catalog).toHaveBeenCalledExactlyOnceWith(
				`${root}/api/gateway/v1/models`,
				expect.objectContaining({ headers: { Authorization: "Bearer legacy-token" } }),
			)
		},
	)
})
