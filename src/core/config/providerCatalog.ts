import { z } from "zod"

import { resolveProviderProfile } from "./providerProfileSelection"

const catalogSchema = z
	.object({
		version: z.literal(1),
		revision: z.string().uuid(),
		selectedId: z.string().min(1).nullable(),
		profiles: z.record(z.string(), z.unknown()),
		modeProfileIds: z.record(z.string(), z.string()).optional(),
		cloudProfileIds: z.array(z.string()).optional(),
	})
	.strict()

export type ProviderCatalog = z.infer<typeof catalogSchema>

export type ProviderCatalogRead =
	| { kind: "absent" }
	| { kind: "unavailable" }
	| { kind: "loaded"; catalog: ProviderCatalog; active: ReturnType<typeof resolveProviderProfile> }

/** Decode one secret without falling back to legacy or dropping unreadable entries. */
export function readProviderCatalog(raw: string | undefined): ProviderCatalogRead {
	if (raw === undefined) return { kind: "absent" }

	let decoded: unknown
	try {
		decoded = JSON.parse(raw, (key, value: unknown) => {
			// Reject a key that schema parsing can silently omit on write-back.
			if (key === "__proto__") throw new Error("Invalid catalog key")
			return value
		})
	} catch {
		return { kind: "unavailable" }
	}
	const result = catalogSchema.safeParse(decoded)
	if (!result.success) return { kind: "unavailable" }

	const catalog = result.data
	return { kind: "loaded", catalog, active: resolveProviderProfile(catalog.profiles, catalog.selectedId) }
}
