import { providerIdentifiers } from "@roo-code/types"

import { prepareProviderCatalogMigration } from "../providerCatalogMigration"

const profiles = {
	A: { id: "a", apiProvider: providerIdentifiers.anthropic, apiKey: "dummy" },
	B: { id: "b", apiKey: "unbound" },
}

it("keeps raw recovery data and copies the selected ID and mode references", () => {
	const catalog = prepareProviderCatalogMigration(
		JSON.stringify({ currentApiConfigName: "A", apiConfigs: profiles, modeApiConfigs: { code: "a" } }),
	)
	expect(catalog.selectedId).toBe("a")
	expect(catalog.profiles).toEqual(profiles)
	expect(catalog.modeProfileIds).toEqual({ code: "a" })
})

it.each([
	{ currentApiConfigName: "B", apiConfigs: profiles },
	{ currentApiConfigName: "missing", apiConfigs: profiles },
	{ currentApiConfigName: "A", apiConfigs: { ...profiles, Duplicate: profiles.A } },
])("keeps the raw profiles without activating an unsafe selection", (legacy) => {
	const catalog = prepareProviderCatalogMigration(JSON.stringify(legacy))
	expect(catalog.selectedId).toBeNull()
	expect(catalog.profiles).toEqual(legacy.apiConfigs)
})

it("refuses malformed legacy data instead of provisioning an empty catalog", () => {
	expect(() => prepareProviderCatalogMigration("{}")).toThrow()
})

it("keeps the unconfigured keyless default selected", () => {
	const catalog = prepareProviderCatalogMigration(
		JSON.stringify({
			currentApiConfigName: "default",
			apiConfigs: { default: { id: "default", rateLimitSeconds: 0 } },
		}),
	)
	expect(catalog.selectedId).toBe("default")
})
