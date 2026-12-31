import {
	codebaseIndexProviderSchema,
	isRetiredProvider,
	PROVIDER_SETTINGS_KEYS,
	providerSettingsSchema,
	type ProviderSettings,
	type RooCodeSettings,
} from "@roo-code/types"
import { z } from "zod"

import { resolveProviderProfile } from "./providerProfileSelection"
import type { ProviderCatalog } from "./providerCatalog"

type Selection =
	| { kind: "current" }
	| { kind: "saved"; name?: string; profileId?: string }
	| { kind: "override"; settings: ProviderSettings }

const indexKeys = new Set<string>(codebaseIndexProviderSchema.keyof().options)
const taskProviderKeys = new Set<string>(PROVIDER_SETTINGS_KEYS.filter((key) => !indexKeys.has(key)))

export function splitTaskConfiguration(configuration: RooCodeSettings) {
	const { currentApiConfigName: profileName, ...values } = configuration
	const entries = Object.entries(values)
	const providerEntries = entries.filter(([key, value]) => taskProviderKeys.has(key) && value !== undefined)
	if (profileName && providerEntries.length)
		throw new Error("Choose a saved profile or supply task provider settings")
	return {
		profileName,
		override: providerEntries.length ? parseTaskProviderOverride(Object.fromEntries(providerEntries)) : undefined,
		globals: Object.fromEntries(entries.filter(([key]) => !taskProviderKeys.has(key))) as RooCodeSettings,
	}
}

function parseTaskProviderOverride(value: unknown): ProviderSettings {
	const parsed = providerSettingsSchema.safeParse(value)
	if (!parsed.success || !parsed.data.apiProvider || isRetiredProvider(parsed.data.apiProvider)) {
		throw new Error("Task provider is unavailable")
	}
	return parsed.data
}

/** Resolve the task's provider independently of the catalog's write path. */
export function taskProviderSnapshot(
	catalog: Pick<ProviderCatalog, "profiles" | "selectedId">,
	selection: Selection,
): { profileId?: string; profileName?: string; settings: ProviderSettings } {
	if (selection.kind === "override") {
		return { settings: parseTaskProviderOverride(selection.settings) }
	}

	if (selection.kind === "current") {
		const profile = resolveProviderProfile(catalog.profiles, catalog.selectedId)
		if (!profile) throw new Error("Select a provider profile before starting a task")
		return { profileId: profile.profileId, profileName: profile.name, settings: profile.settings }
	}

	if (selection.profileId !== undefined) {
		const profile = resolveProviderProfile(catalog.profiles, selection.profileId)
		if (!profile) throw new Error("The saved task provider profile is unavailable")
		return { profileId: profile.profileId, profileName: profile.name, settings: profile.settings }
	}
	const name = selection.name
	const raw = name && Object.hasOwn(catalog.profiles, name) ? catalog.profiles[name] : undefined
	const identity = z.object({ id: z.string().min(1) }).safeParse(raw)
	const profile = identity.success ? resolveProviderProfile(catalog.profiles, identity.data.id) : undefined
	if (!profile || profile.name !== selection.name) throw new Error("The saved task provider profile is unavailable")
	return { profileId: profile.profileId, profileName: profile.name, settings: profile.settings }
}
