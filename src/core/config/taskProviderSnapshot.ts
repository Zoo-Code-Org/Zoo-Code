import { isRetiredProvider, providerSettingsSchema, type ProviderSettings } from "@roo-code/types"
import { z } from "zod"

import { resolveProviderProfile } from "./providerProfileSelection"
import type { ProviderCatalog } from "./providerCatalog"

type Selection =
	| { kind: "current" }
	| { kind: "saved"; name?: string; profileId?: string }
	| { kind: "override"; settings: ProviderSettings }

/** Resolve the task's provider independently of the catalog's write path. */
export function taskProviderSnapshot(
	catalog: Pick<ProviderCatalog, "profiles" | "selectedId">,
	selection: Selection,
): { profileId?: string; profileName?: string; settings: ProviderSettings } {
	if (selection.kind === "override") {
		const settings = providerSettingsSchema.parse(selection.settings)
		if (!settings.apiProvider || isRetiredProvider(settings.apiProvider)) {
			throw new Error("Task provider is unavailable")
		}
		return { settings }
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
