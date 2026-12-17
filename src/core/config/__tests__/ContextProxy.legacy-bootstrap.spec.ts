import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"
import { LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))

it.each(["first", "second"])(
	"hydrates the persisted selected profile through a fresh context: %s",
	async (selected) => {
		const context = makeExtensionContext()
		const profiles = {
			first: {
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://first.example/v1",
				openAiApiKey: "first-key",
			},
			second: {
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://second.example/v1",
				openAiApiKey: "second-key",
			},
		}
		vi.mocked(context.globalState.get).mockImplementation((key) =>
			key === "currentApiConfigName" ? selected : undefined,
		)
		vi.mocked(context.secrets.get).mockImplementation(async (key) =>
			key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
				? JSON.stringify({ currentApiConfigName: "first", apiConfigs: profiles })
				: undefined,
		)
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		expect(proxy.getGlobalState("currentApiConfigName")).toBe(selected)
		expect(proxy.getProviderSettings()).toMatchObject(selected === "first" ? profiles.first : profiles.second)
		expect(context.secrets.store).not.toHaveBeenCalled()
	},
)
