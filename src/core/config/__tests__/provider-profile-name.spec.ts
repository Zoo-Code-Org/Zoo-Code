import { isNewProviderProfileName, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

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
	expect(get).toHaveBeenCalledWith(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
})
