import { providerIdentifiers } from "@roo-code/types"

import { readProviderCatalog } from "../providerCatalog"

const revision = "00000000-0000-4000-8000-000000000001"
const catalog = {
	version: 1,
	revision,
	selectedId: "keyless",
	profiles: {
		A: { id: "keyed", apiProvider: providerIdentifiers.anthropic, apiKey: "dummy" },
		B: { id: "keyless", apiProvider: providerIdentifiers.anthropic },
		Recovery: { id: "hidden", apiProvider: "obsolete", unknownSecret: "preserve" },
	},
}

describe("readProviderCatalog", () => {
	it("resolves the saved selection and keeps all raw recovery data across reload", () => {
		const result = readProviderCatalog(JSON.stringify(catalog))
		expect(result).toEqual({
			kind: "loaded",
			catalog,
			active: { profileId: "keyless", name: "B", settings: { apiProvider: providerIdentifiers.anthropic } },
		})
	})

	it("distinguishes absent data from a damaged or unsupported record", () => {
		expect(readProviderCatalog(undefined)).toEqual({ kind: "absent" })
		for (const raw of [
			"",
			"{",
			JSON.stringify({ ...catalog, version: 2 }),
			JSON.stringify(catalog).replace('"Recovery":', '"__proto__":'),
		]) {
			expect(readProviderCatalog(raw)).toEqual({ kind: "unavailable" })
		}
	})

	it("retains an unreadable selection for recovery without activating another profile", () => {
		const unreadable = { ...catalog, selectedId: "hidden" }
		expect(readProviderCatalog(JSON.stringify(unreadable))).toEqual({
			kind: "loaded",
			catalog: unreadable,
			active: undefined,
		})
	})
})
