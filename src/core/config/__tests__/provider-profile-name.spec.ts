import { providerIdentifiers } from "@roo-code/types"
import {
	isNewProviderProfileName,
	canInitializeEmptyProviderSettings,
	LEGACY_PROVIDER_PROFILES_SECRET_KEY,
} from "../activeProviderSettings"

const valid = JSON.stringify({
	currentApiConfigName: "work",
	apiConfigs: { work: { apiProvider: "removed-provider", id: "saved" } },
})

it.each([
	{ label: "absent key", raw: undefined, name: "new", expected: true },
	{ label: "corrupt JSON", raw: "{", name: "new", expected: false },
	{ label: "invalid envelope", raw: JSON.stringify({ apiConfigs: {} }), name: "new", expected: false },
	{ label: "existing raw name", raw: valid, name: "work", expected: false },
	{ label: "new raw name", raw: valid, name: "new", expected: true },
	{ label: "read error", raw: undefined, name: "new", expected: false },
])("checks $label without guessing a recovery name", async ({ label, raw, name, expected }) => {
	const get = vi.fn<(key: string) => Promise<string | undefined>>().mockResolvedValue(raw)
	if (label === "read error") get.mockRejectedValue(new Error("storage closed"))
	await expect(isNewProviderProfileName({ get }, name)).resolves.toBe(expected)
	await expect(canInitializeEmptyProviderSettings({ get })).resolves.toBe(expected && label !== "new raw name")
	expect(get).toHaveBeenCalledWith(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
})

it.each([
	{ profile: { id: "placeholder" }, accepted: true },
	{ profile: {}, accepted: true },
	{ profile: { id: 42 }, accepted: false },
	{ profile: { apiProvider: providerIdentifiers.openai }, accepted: false },
	{ profile: { openAiBaseUrl: "https://saved.example/v1" }, accepted: false },
	{ profile: { apiProvider: "removed-provider", openAiApiKey: "saved-key" }, accepted: false },
	{ profile: null, accepted: false },
])("allows initialization only for an empty placeholder: $accepted", async ({ profile, accepted }) => {
	const storage = {
		get: vi
			.fn<(key: string) => Promise<string | undefined>>()
			.mockResolvedValue(JSON.stringify({ currentApiConfigName: "default", apiConfigs: { default: profile } })),
	}
	expect(await canInitializeEmptyProviderSettings(storage)).toBe(accepted)
	expect(await isNewProviderProfileName(storage, "default")).toBe(false)
})

it.each([false, true])("keeps configured non-current profiles closed with a placeholder: %s", async (placeholder) => {
	const storage = {
		get: vi.fn<(key: string) => Promise<string | undefined>>().mockResolvedValue(
			JSON.stringify({
				currentApiConfigName: "work",
				apiConfigs: {
					work: { apiProvider: providerIdentifiers.openai, openAiApiKey: "saved-key" },
					...(placeholder ? { default: { id: "empty" } } : {}),
				},
			}),
		),
	}
	expect(await canInitializeEmptyProviderSettings(storage)).toBe(false)
})
