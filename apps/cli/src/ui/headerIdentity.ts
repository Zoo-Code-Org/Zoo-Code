import { getModelId, type ProviderSettings } from "@roo-code/types"

import type { ExtensionHostOptions } from "@/agent/index.js"

export interface HeaderIdentity {
	provider: string
	model: string
	reasoningEffort?: string
}

/**
 * Derives the identity the TUI header shows. Each field prefers the
 * extension-reported API configuration over the CLI flag default,
 * because the flags do not know the active provider profile. A field
 * the report misses falls back to the flag default.
 */
export function resolveHeaderIdentity(
	options: Pick<ExtensionHostOptions, "provider" | "model" | "reasoningEffort">,
	apiConfiguration: ProviderSettings | null,
): HeaderIdentity {
	return {
		provider: apiConfiguration?.apiProvider ?? options.provider,
		model: (apiConfiguration && getModelId(apiConfiguration)) ?? options.model,
		reasoningEffort: apiConfiguration?.reasoningEffort ?? options.reasoningEffort,
	}
}
