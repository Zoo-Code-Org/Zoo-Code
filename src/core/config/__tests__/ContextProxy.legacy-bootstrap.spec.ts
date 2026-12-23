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

it.each(["first", "second"])("does not reload a legacy profile after reset: %s", async (selected) => {
	const context = makeExtensionContext()
	const values = new Map<string, string>([
		[
			LEGACY_PROVIDER_PROFILES_SECRET_KEY,
			JSON.stringify({
				currentApiConfigName: selected,
				apiConfigs: {
					[selected]: {
						apiProvider: providerIdentifiers.openai,
						openAiApiKey: "reset-key",
						openAiBaseUrl: "https://reset.example/v1",
					},
				},
			}),
		],
	])
	vi.mocked(context.secrets.get).mockImplementation(async (key) => values.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		values.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		values.delete(key)
	})
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	expect(proxy.getProviderSettings().openAiApiKey).toBe("reset-key")
	await proxy.resetAllState()
	expect(proxy.getProviderSettings().openAiApiKey).toBeUndefined()
	expect(proxy.getProviderSettings().openAiBaseUrl).toBeUndefined()
	const fresh = new ContextProxy(context)
	await fresh.initialize()
	expect(fresh.getProviderSettings().openAiApiKey).toBeUndefined()
})
