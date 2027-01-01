import {
	isRetiredProvider,
	providerIdentifiers,
	providerSettingsWithIdSchema,
	taskProviderTuningSchema,
	type ProviderSettings,
} from "@roo-code/types"
import { z } from "zod"

const unconfiguredProfileSchema = taskProviderTuningSchema
	.extend({ id: z.string(), todoListEnabled: z.boolean().optional() })
	.strict()

/**
 * Resolve the selected profile from one catalog. Keep raw entries in storage
 * so selecting a usable profile does not discard unrelated recovery data.
 */
export function resolveProviderProfile(
	profiles: Readonly<Record<string, unknown>>,
	selectedId: string | null,
): { profileId: string; name: string; settings: ProviderSettings } | undefined {
	if (selectedId === null || selectedId === "") return undefined

	let match: { profileId: string; name: string; settings: ProviderSettings } | undefined
	for (const [name, entry] of Object.entries(profiles)) {
		if (typeof entry !== "object" || entry === null || !Object.hasOwn(entry, "id") || !("id" in entry)) continue
		if (entry.id !== selectedId) continue
		if (match) return undefined
		const parsed = providerSettingsWithIdSchema.safeParse(entry)
		if (!parsed.success) return undefined
		if (!parsed.data.apiProvider) {
			// An unconfigured profile can use the keyless default provider.
			// Check the raw fields before assigning a provider.
			const seed = unconfiguredProfileSchema.safeParse(entry)
			if (!seed.success) return undefined
			const { id: _id, ...tuning } = seed.data
			match = { profileId: selectedId, name, settings: { ...tuning, apiProvider: providerIdentifiers.anthropic } }
			continue
		}
		if (isRetiredProvider(parsed.data.apiProvider)) return undefined
		const { id: _id, ...settings } = parsed.data
		match = { profileId: selectedId, name, settings }
	}
	return match
}
