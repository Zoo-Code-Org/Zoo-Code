import { providerIdentifiers } from "@roo-code/types"

import type { ProviderCatalog } from "../providerCatalog"
import { splitTaskConfiguration, taskProviderSnapshot } from "../taskProviderSnapshot"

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
		profileId: "b",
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

it("uses a saved ID after rename and refuses reuse of an old name", () => {
	expect(taskProviderSnapshot(catalog, { kind: "saved", name: "Old B", profileId: "b" }).profileName).toBe("B")
	expect(() => taskProviderSnapshot(catalog, { kind: "saved", name: "A", profileId: "deleted" })).toThrow(
		"saved task",
	)
})

it("separates task credentials from settings saved by task creation", () => {
	const override = { apiProvider: providerIdentifiers.openai, openAiApiKey: "task-only" }
	expect(splitTaskConfiguration({ ...override, enableCheckpoints: false })).toEqual({
		profileName: undefined,
		override,
		tuning: undefined,
		globals: { enableCheckpoints: false },
	})
})

it("requires routing and credential overrides to name a provider", () => {
	expect(() => splitTaskConfiguration({ openAiApiKey: "task-only" })).toThrow("unavailable")
	expect(() => splitTaskConfiguration({ openAiBaseUrl: "https://custom.invalid" })).toThrow("unavailable")
	expect(splitTaskConfiguration({ apiModelId: "model", rateLimitSeconds: 0 }).tuning).toEqual({
		apiModelId: "model",
		rateLimitSeconds: 0,
	})
})

it("uses the named profile for the getConfiguration round trip", () => {
	expect(
		splitTaskConfiguration({
			currentApiConfigName: "A",
			apiProvider: providerIdentifiers.openai,
			openAiApiKey: "ignored-key",
			rateLimitSeconds: 0,
		}),
	).toEqual({ profileName: "A", override: undefined, tuning: { rateLimitSeconds: 0 }, globals: {} })
})
