import {
	type ProviderSettingsWithId,
	providerSettingsWithIdSchema,
	discriminatedProviderSettingsWithIdSchema,
	isRetiredProvider,
} from "@roo-code/types"
import { downgradeLegacyRooConfig } from "./routerRemoval"
import {
	InvalidProviderSettingsError,
	parseActiveProviderValues,
	pickActiveProviderValues,
} from "./activeProviderSettings"

/** Validate API input with the same normalization and schema as a saved profile. */
export function parseProviderProfileConfig(config: ProviderSettingsWithId): ProviderSettingsWithId {
	parseActiveProviderValues(pickActiveProviderValues(config))
	const normalized = downgradeLegacyRooConfig(config as Record<string, unknown>).config
	const result =
		typeof normalized.apiProvider === "string" && isRetiredProvider(normalized.apiProvider)
			? providerSettingsWithIdSchema.passthrough().safeParse(normalized)
			: discriminatedProviderSettingsWithIdSchema.safeParse(normalized)
	if (!result.success) throw new InvalidProviderSettingsError()
	return result.data
}
