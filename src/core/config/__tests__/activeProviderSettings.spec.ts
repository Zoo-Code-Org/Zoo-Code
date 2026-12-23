import { providerIdentifiers, retiredProviderIdentifiers } from "@roo-code/types"
import {
	ACTIVE_PROVIDER_SECRET_KEY,
	LEGACY_PROVIDER_PROFILES_SECRET_KEY,
	loadActiveProviderSettings,
	isNewProviderProfileName,
	isNewOrEmptyProviderProfileName,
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
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toMatchObject({
			status: "loaded",
			values,
		})
	})
	it.each([
		"",
		"broken",
		JSON.stringify({ version: 2, values }),
		JSON.stringify({ version: 1, values: { apiProvider: "unknown" } }),
	])("does not fall back from an invalid canonical snapshot: %s", async (canonical) => {
		const get = vi.fn(async (key: string) => (key === ACTIVE_PROVIDER_SECRET_KEY ? canonical : legacy))
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toMatchObject({
			status: "invalid",
		})
		expect(get).not.toHaveBeenCalledWith(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
	})
	it("does not fall back from an unreadable canonical record", async () => {
		const get = vi.fn(async () => {
			throw new Error("keychain unavailable")
		})
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
			status: "unreadable",
		})
		expect(get).toHaveBeenCalledTimes(1)
	})
	it.each([undefined, "broken"])("keeps missing or invalid legacy data unconfigured: %s", async (legacyValue) => {
		const get = vi.fn(async (key: string) =>
			key === LEGACY_PROVIDER_PROFILES_SECRET_KEY ? legacyValue : undefined,
		)
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
			status: legacyValue === undefined ? "missing" : "invalid",
		})
	})
	it("treats a dangling selected legacy name as missing", async () => {
		const get = vi.fn(async (key: string) =>
			key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
				? JSON.stringify({ currentApiConfigName: "missing", apiConfigs: {} })
				: undefined,
		)
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
			status: "missing",
		})
	})
	it.each([
		{ apiKey: "unbound-key" },
		{ apiProvider: "unknown", apiKey: "foreign-key", openAiApiKey: "foreign-openai-key" },
		{ apiProvider: retiredProviderIdentifiers.roo, rooApiKey: "retired-key", apiKey: "foreign-key" },
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: 123 },
	])("requires explicit profile selection without activating invalid credentials: %j", async (selected) => {
		const get = vi.fn(async (key: string) =>
			key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
				? JSON.stringify({ currentApiConfigName: "recoverable", apiConfigs: { recoverable: selected } })
				: undefined,
		)
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
			status: "invalid",
		})
	})
	it.each([undefined, ""])("loads a legacy empty profile with cleared credentials: %s", async (apiKey) => {
		const get = vi.fn(async (key: string) =>
			key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
				? JSON.stringify({ currentApiConfigName: "empty", apiConfigs: { empty: { apiKey } } })
				: undefined,
		)
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toMatchObject({
			status: "loaded",
			values: { currentApiConfigName: "empty" },
		})
	})

	it("uses the legacy API selection to choose one complete saved profile", async () => {
		const get = vi.fn(async (key: string) =>
			key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
				? JSON.stringify({
						currentApiConfigName: "old",
						apiConfigs: {
							old: { ...values, openAiApiKey: "old-key" },
							selected: { ...values, openAiApiKey: "selected-key" },
						},
					})
				: undefined,
		)
		expect(await loadActiveProviderSettings({ get }, "selected", ACTIVE_PROVIDER_SECRET_KEY)).toMatchObject({
			status: "loaded",
			values: { ...values, currentApiConfigName: "selected", openAiApiKey: "selected-key" },
		})
	})
	it("uses the saved selection when the legacy API selection no longer exists", async () => {
		const get = vi.fn(async (key: string) => (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY ? legacy : undefined))
		expect(await loadActiveProviderSettings({ get }, "missing", ACTIVE_PROVIDER_SECRET_KEY)).toMatchObject({
			status: "loaded",
			values,
		})
	})
	it.each([{ apiProvider: "unknown" }, null])(
		"does not fall back to a valid saved profile when the explicit selection is invalid: %j",
		async (selected) => {
			const get = vi.fn(async (key: string) =>
				key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
					? JSON.stringify({
							currentApiConfigName: "configured",
							apiConfigs: { configured: values, selected },
						})
					: undefined,
			)
			expect(await loadActiveProviderSettings({ get }, "selected", ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
				status: "invalid",
			})
		},
	)
	it("does not accept unbound credentials from the canonical record", async () => {
		const get = vi.fn(async () => JSON.stringify({ version: 1, values: { apiKey: "unbound" } }))
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toMatchObject({
			status: "invalid",
		})
	})

	it("returns an unreadable legacy result without inventing credentials", async () => {
		const get = vi.fn(async (key: string) => {
			if (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) throw new Error("unreadable")
			return undefined
		})
		expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
			status: "unreadable",
		})
	})
})

describe("raw profile recovery names", () => {
	it.each([
		{ profile: {}, allowed: true },
		{ profile: { id: "placeholder-id" }, allowed: true },
		{ profile: { id: "placeholder-id", openAiApiKey: "recovery-key" }, allowed: false },
		{ profile: { apiProvider: "unknown", apiKey: "recovery-key" }, allowed: false },
		{ profile: { apiProvider: providerIdentifiers.ollama }, allowed: false },
		{ profile: { id: 42 }, allowed: false },
		{ profile: null, allowed: false },
		{ profile: [], allowed: false },
	])("permits an explicit provider save only over an empty placeholder: %j", async ({ profile, allowed }) => {
		const raw = JSON.stringify({ currentApiConfigName: "default", apiConfigs: { default: profile } })
		const storage = { get: vi.fn(async () => raw) }
		expect(await isNewOrEmptyProviderProfileName(storage, "default")).toBe(allowed)
		expect(await isNewProviderProfileName(storage, "default")).toBe(false)
	})
	it.each([undefined, "broken-json"])(
		"checks absent or damaged storage before placeholder recovery: %s",
		async (raw) => {
			expect(await isNewOrEmptyProviderProfileName({ get: vi.fn(async () => raw) }, "default")).toBe(
				raw === undefined,
			)
		},
	)
	it("rejects placeholder recovery when the raw profile store is unreadable", async () => {
		expect(
			await isNewOrEmptyProviderProfileName(
				{
					get: vi.fn(async () => {
						throw new Error("locked")
					}),
				},
				"default",
			),
		).toBe(false)
	})
	it.each([
		{ raw: undefined, name: "new", allowed: true },
		{ raw: "invalid", name: "new", allowed: false },
		{
			raw: JSON.stringify({
				currentApiConfigName: "old",
				apiConfigs: { old: { apiProvider: "unknown", apiKey: "recovery" } },
			}),
			name: "old",
			allowed: false,
		},
		{
			raw: JSON.stringify({
				currentApiConfigName: "old",
				apiConfigs: { old: { apiProvider: "unknown", apiKey: "recovery" } },
			}),
			name: "new",
			allowed: true,
		},
	])("checks raw names before schema sanitization: $name / $allowed", async ({ raw, name, allowed }) => {
		expect(await isNewProviderProfileName({ get: vi.fn(async () => raw) }, name)).toBe(allowed)
	})
	it("blocks creation if the raw profile store is unreadable", async () => {
		expect(
			await isNewProviderProfileName(
				{
					get: vi.fn(async () => {
						throw new Error("unreadable")
					}),
				},
				"new",
			),
		).toBe(false)
	})
})

it.each([null, "not a profile", []])("rejects a present corrupt selected profile: %j", async (selected) => {
	const get = vi.fn(async (key: string) =>
		key === LEGACY_PROVIDER_PROFILES_SECRET_KEY
			? JSON.stringify({ currentApiConfigName: "selected", apiConfigs: { selected } })
			: undefined,
	)
	expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
		status: "invalid",
	})
})
it.each(["{}", "[]", JSON.stringify({ apiConfigs: {} })])("rejects a malformed legacy envelope: %s", async (raw) => {
	const get = vi.fn(async (key: string) => (key === LEGACY_PROVIDER_PROFILES_SECRET_KEY ? raw : undefined))
	expect(await loadActiveProviderSettings({ get }, undefined, ACTIVE_PROVIDER_SECRET_KEY)).toEqual({
		status: "invalid",
	})
})
