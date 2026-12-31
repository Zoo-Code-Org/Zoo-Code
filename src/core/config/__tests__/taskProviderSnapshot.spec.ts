import { providerIdentifiers } from "@roo-code/types"

import type { ProviderCatalog } from "../providerCatalog"
import { taskProviderSnapshot } from "../taskProviderSnapshot"

const catalog: ProviderCatalog = {
	version: 1,
	revision: "00000000-0000-4000-8000-000000000001",
	selectedId: "a",
	profiles: {
		A: { id: "a", apiProvider: providerIdentifiers.anthropic, apiKey: "current-key" },
		B: { id: "b", apiProvider: providerIdentifiers.openai },
	},
}

it("restores the saved profile without changing global selection or borrowing a key", () => {
	expect(taskProviderSnapshot(catalog, { kind: "saved", name: "B" })).toEqual({
		profileName: "B",
		settings: { apiProvider: providerIdentifiers.openai },
	})
	expect(taskProviderSnapshot(catalog, { kind: "current" }).settings.apiKey).toBe("current-key")
	expect(catalog.selectedId).toBe("a")
})

it("rejects a missing saved profile without using the currently selected credentials", () => {
	expect(() => taskProviderSnapshot(catalog, { kind: "saved", name: "missing" })).toThrow("saved task")
})

it("keeps task overrides separate from saved profiles", () => {
	const settings = { apiProvider: providerIdentifiers.openai, openAiApiKey: "task-only" }
	expect(taskProviderSnapshot(catalog, { kind: "override", settings })).toEqual({ settings })
	expect(taskProviderSnapshot(catalog, { kind: "current" }).settings.apiKey).toBe("current-key")
})
