import { providerIdentifiers } from "@roo-code/types"
import {
	ACTIVE_PROVIDER_SECRET_KEY,
	LEGACY_PROVIDER_PROFILES_SECRET_KEY,
	loadActiveProviderSettings,
} from "../activeProviderSettings"

const values = {
	apiProvider: providerIdentifiers.openai,
	openAiBaseUrl: "https://configured.example/v1",
	openAiApiKey: "configured-key",
	currentApiConfigName: "configured",
}
const legacy = JSON.stringify({
	currentApiConfigName: "configured",
	apiConfigs: { configured: { ...values, id: "profile-id" } },
})

describe("active provider snapshot loading", () => {
	it.each(["canonical", "legacy"])("loads a complete %s snapshot", async (source) => {
		const get = vi.fn(async (key: string) =>
			source === "canonical"
				? key === ACTIVE_PROVIDER_SECRET_KEY
					? JSON.stringify({ version: 1, values })
					: undefined
				: key === "roo_cline_config_api_config"
					? legacy
					: undefined,
		)
		expect(await loadActiveProviderSettings({ get })).toMatchObject({ status: "loaded", values })
	})
	it.each([
		"",
		"broken",
		JSON.stringify({ version: 2, values }),
		JSON.stringify({ version: 1, values: { apiProvider: "unknown" } }),
	])("does not fall back from an invalid canonical snapshot: %s", async (canonical) => {
		const get = vi.fn(async (key: string) => (key === ACTIVE_PROVIDER_SECRET_KEY ? canonical : legacy))
		expect(await loadActiveProviderSettings({ get })).toMatchObject({ status: "invalid" })
		expect(get).not.toHaveBeenCalledWith(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
	})
	it("does not fall back from an unreadable canonical record", async () => {
		const get = vi.fn(async () => {
			throw new Error("keychain unavailable")
		})
		expect(await loadActiveProviderSettings({ get })).toEqual({ status: "unreadable" })
		expect(get).toHaveBeenCalledTimes(1)
	})
	it.each([undefined, "broken", JSON.stringify({ currentApiConfigName: "missing", apiConfigs: {} })])(
		"keeps missing or invalid legacy data unconfigured: %s",
		async (legacyValue) => {
			const get = vi.fn(async (key: string) =>
				key === LEGACY_PROVIDER_PROFILES_SECRET_KEY ? legacyValue : undefined,
			)
			expect(await loadActiveProviderSettings({ get })).toEqual({
				status: legacyValue === undefined ? "missing" : "invalid",
			})
		},
	)
	it("returns an unreadable legacy result without inventing credentials", async () => {
		const get = vi.fn(async (key: string) => {
			if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) throw new Error("unreadable")
			return undefined
		})
		expect(await loadActiveProviderSettings({ get })).toEqual({ status: "unreadable" })
	})
})
