import {
	isRetiredProvider,
	providerIdentifiers,
	providerSettingsWithIdSchema,
	taskProviderTuningSchema,
	type ProviderSettings,
} from "@roo-code/types"
import { z } from "zod"

const unconfiguredDefaultSchema = taskProviderTuningSchema.extend({ id: z.string() }).strict()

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
			// The original default starts unconfigured. It may use the default
			// provider only when the raw profile contains no routing or credentials.
			const seed = name === "default" ? unconfiguredDefaultSchema.safeParse(entry) : undefined
			if (!seed?.success) return undefined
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
