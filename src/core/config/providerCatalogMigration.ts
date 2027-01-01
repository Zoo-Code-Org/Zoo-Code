import { randomUUID } from "node:crypto"
import { z } from "zod"

import { readProviderCatalog, type ProviderCatalog } from "./providerCatalog"

const legacySchema = z.object({
	currentApiConfigName: z.string(),
	apiConfigs: z.record(z.string(), z.unknown()),
	modeApiConfigs: z.record(z.string(), z.string()).optional(),
	cloudProfileIds: z.array(z.string()).optional(),
})

/** Stage a migration without editing the legacy secret. Only a selected,
 * provider-bound profile with an unambiguous ID can be activated. */
export function prepareProviderCatalogMigration(raw: string): ProviderCatalog {
	let decoded: unknown
	try {
		decoded = JSON.parse(raw, (key, value: unknown) => {
			if (key === "__proto__") throw new Error("Invalid legacy catalog key")
			return value
		})
	} catch {
		throw new Error("Invalid legacy profile catalog")
	}
	const legacy = legacySchema.parse(decoded)
	const entry = Object.hasOwn(legacy.apiConfigs, legacy.currentApiConfigName)
		? legacy.apiConfigs[legacy.currentApiConfigName]
		: undefined
	const identity = z.object({ id: z.string().min(1) }).safeParse(entry)
	const candidate: ProviderCatalog = {
		version: 1,
		revision: randomUUID(),
		selectedId: identity.success ? identity.data.id : null,
		profiles: legacy.apiConfigs,
		modeProfileIds: legacy.modeApiConfigs,
		cloudProfileIds: legacy.cloudProfileIds,
	}
	const result = readProviderCatalog(JSON.stringify(candidate))
	if (result.kind !== "loaded") throw new Error("Legacy profile catalog could not be migrated")
	return result.active ? result.catalog : { ...result.catalog, selectedId: null }
}
