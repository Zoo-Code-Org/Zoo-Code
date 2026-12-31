import { providerIdentifiers } from "@roo-code/types"

import { resolveProviderProfile } from "../providerProfileSelection"

describe("resolveProviderProfile", () => {
	const profiles = {
		keyed: { id: "a", apiProvider: providerIdentifiers.anthropic, apiKey: "dummy" },
		keyless: { id: "b", apiProvider: providerIdentifiers.anthropic },
		recovery: { id: "c", apiKey: "unbound" },
	}

	it("returns only the selected profile, including when its key is absent", () => {
		expect(resolveProviderProfile(profiles, "a")?.settings.apiKey).toBe("dummy")
		expect(resolveProviderProfile(profiles, "b")).toEqual({
			profileId: "b",
			name: "keyless",
			settings: { apiProvider: providerIdentifiers.anthropic },
		})
	})

	it("rejects absent, unbound and ambiguous selections", () => {
		for (const id of [null, "missing", "c"]) expect(resolveProviderProfile(profiles, id)).toBeUndefined()
		expect(resolveProviderProfile({ ...profiles, duplicate: profiles.keyed }, "a")).toBeUndefined()
	})
})
