import { isRetiredProvider, providerSettingsWithIdSchema, type ProviderSettings } from "@roo-code/types"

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
		if (!parsed.success || !parsed.data.apiProvider || isRetiredProvider(parsed.data.apiProvider)) return undefined
		const { id: _id, ...settings } = parsed.data
		match = { profileId: selectedId, name, settings }
	}
	return match
}
