import { describe, expect, it } from "vitest"

import { providerIdentifiers, type ProviderSettings } from "@roo-code/types"

import { DEFAULT_FLAGS } from "@/types/constants.js"

import { resolveHeaderIdentity } from "./headerIdentity.js"

const flagOptions = {
	provider: providerIdentifiers.openrouter,
	model: DEFAULT_FLAGS.model,
	reasoningEffort: DEFAULT_FLAGS.reasoningEffort,
} as const

function asProviderSettings(settings: Record<string, unknown>): ProviderSettings {
	return settings as ProviderSettings
}

describe("resolveHeaderIdentity", () => {
	it.each([
		[
			"null report keeps every flag default",
			null,
			flagOptions.provider,
			DEFAULT_FLAGS.model,
			DEFAULT_FLAGS.reasoningEffort,
		],
	] as const)(" %s", (_name, config, wantProvider, wantModel, wantEffort) => {
		const identity = resolveHeaderIdentity(flagOptions, config)
		expect(identity).toStrictEqual({
			provider: wantProvider,
			model: wantModel,
			reasoningEffort: wantEffort,
		})
	})

	it("shows the reported profile over every flag default", () => {
		const config = asProviderSettings({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-opus-4-6-profile",
			reasoningEffort: "low",
		})

		const identity = resolveHeaderIdentity(flagOptions, config)

		expect(identity).toStrictEqual({
			provider: providerIdentifiers.anthropic,
			model: "claude-opus-4-6-profile",
			reasoningEffort: "low",
		})
	})

	it("reads the model through the provider-specific model id key", () => {
		const config = asProviderSettings({
			apiProvider: providerIdentifiers.openrouter,
			openRouterModelId: "openrouter/profile-model",
		})

		const identity = resolveHeaderIdentity(flagOptions, config)

		expect(identity.model).toBe("openrouter/profile-model")
		expect(identity.provider).toBe(providerIdentifiers.openrouter)
	})

	it("falls back per field when the report misses a field", () => {
		const config = asProviderSettings({
			apiProvider: providerIdentifiers.anthropic,
		})

		const identity = resolveHeaderIdentity(flagOptions, config)

		expect(identity.provider).toBe(providerIdentifiers.anthropic)
		expect(identity.model).toBe(DEFAULT_FLAGS.model)
		expect(identity.reasoningEffort).toBe(DEFAULT_FLAGS.reasoningEffort)
	})

	it("shows a disable reasoning effort from the report", () => {
		const config = asProviderSettings({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-opus-4-6-profile",
			reasoningEffort: "disable",
		})

		const identity = resolveHeaderIdentity(flagOptions, config)

		expect(identity.reasoningEffort).toBe("disable")
	})
})
