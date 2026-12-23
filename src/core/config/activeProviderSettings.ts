import type { SecretStorage } from "vscode"
import { z } from "zod"
import {
	PROVIDER_SETTINGS_KEYS,
	SECRET_STATE_KEYS,
	providerSettingsSchema,
	type ProviderSettings,
	codebaseIndexProviderSchema,
	retiredProviderIdentifiers,
	type CodebaseIndexProvider,
} from "@roo-code/types"

/** Use one encrypted record per client and host storage domain. */
export function getActiveProviderSecretKey(namespace: string): string
export function getActiveProviderSecretKey(namespace: string | undefined): string | null
export function getActiveProviderSecretKey(namespace: string | undefined): string | null {
	return namespace === undefined ? null : `${ACTIVE_PROVIDER_SECRET_KEY}_${namespace}`
}

// Internal records must not enter the settings export or webview secret status.
export const ACTIVE_PROVIDER_SECRET_KEY = "zoo_active_provider"
// Keep the existing saved-profile key so upgrades retain stored profiles.
export const LEGACY_PROVIDER_PROFILES_SECRET_KEY = "roo_cline_config_api_config"

export type ActiveProviderSettings = Omit<ProviderSettings, keyof CodebaseIndexProvider> & {
	currentApiConfigName?: string
}
// Indexing credentials belong to the global index configuration, not an LLM profile.
const indexKeys = new Set<string>(codebaseIndexProviderSchema.keyof().options)
const activeKeys = new Set<string>([
	...PROVIDER_SETTINGS_KEYS.filter((key) => !indexKeys.has(key)),
	"currentApiConfigName",
])
const valuesSchema = providerSettingsSchema.extend({ currentApiConfigName: z.string().optional() })
const snapshotSchema = z.object({ version: z.literal(1), revision: z.string().optional(), values: valuesSchema })
const legacyProfilesSchema = z.object({
	currentApiConfigName: z.string(),
	apiConfigs: z.record(z.string(), z.unknown()),
})

export class InvalidProviderSettingsError extends Error {
	constructor() {
		super("Provider settings are invalid. Select a valid provider profile before saving.")
		this.name = "InvalidProviderSettingsError"
	}
}

/** Use the hydration schema before a candidate can replace the active record. */
export function parseActiveProviderValues(values: unknown): ActiveProviderSettings {
	const result = valuesSchema.safeParse(values)
	if (!result.success) throw new InvalidProviderSettingsError()
	return pickActiveProviderValues(result.data)
}

export function isActiveProviderKey(key: string): key is keyof ActiveProviderSettings {
	return activeKeys.has(key)
}

const providerSecretKeys = new Set<string>(SECRET_STATE_KEYS.filter(isActiveProviderKey))
/** A legacy profile without a provider must not donate a key to the default provider. */
export function hasUnboundProviderCredentials(values: ProviderSettings): boolean {
	return (
		!values.apiProvider &&
		Object.entries(values).some(
			([key, value]) => providerSecretKeys.has(key) && typeof value === "string" && value.length > 0,
		)
	)
}

/** Reject a complete profile whose credentials have no explicit consumer. */
export function assertProviderProfileBound(values: ProviderSettings): void {
	if (hasUnboundProviderCredentials(values)) {
		throw new Error(
			"This profile has credentials without a provider. Select an explicit provider before activating it.",
		)
	}
}

export function pickActiveProviderValues(values: object): ActiveProviderSettings {
	return structuredClone(Object.fromEntries(Object.entries(values).filter(([key]) => isActiveProviderKey(key))))
}

/** Inspect raw names so schema drift cannot turn recovery data into an apparently new profile. */
export async function isNewProviderProfileName(storage: Pick<SecretStorage, "get">, name: string): Promise<boolean> {
	return (await readProviderProfileName(storage, name)) === "absent"
}

/** An explicit provider save may fill an empty placeholder without replacing recovery data. */
export async function isNewOrEmptyProviderProfileName(
	storage: Pick<SecretStorage, "get">,
	name: string,
): Promise<boolean> {
	const state = await readProviderProfileName(storage, name)
	return state === "absent" || state === "empty"
}

function isEmptyProviderProfile(profile: unknown): boolean {
	return (
		typeof profile === "object" &&
		profile !== null &&
		!Array.isArray(profile) &&
		Object.entries(profile).every(([key, value]) => key === "id" && typeof value === "string")
	)
}

/** Empty initialization must not expose any saved profile to a partial write. */
export async function canInitializeEmptyProviderSettings(storage: Pick<SecretStorage, "get">): Promise<boolean> {
	try {
		const raw = await storage.get(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
		if (raw === undefined) return true
		const profiles = legacyProfilesSchema.safeParse(JSON.parse(raw))
		return profiles.success && Object.values(profiles.data.apiConfigs).every(isEmptyProviderProfile)
	} catch {
		return false
	}
}

async function readProviderProfileName(
	storage: Pick<SecretStorage, "get">,
	name: string,
): Promise<"absent" | "empty" | "occupied" | "unreadable"> {
	try {
		const raw = await storage.get(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
		if (raw === undefined) return "absent"
		const profiles = legacyProfilesSchema.safeParse(JSON.parse(raw))
		if (!profiles.success) return "unreadable"
		if (!Object.hasOwn(profiles.data.apiConfigs, name)) return "absent"
		return isEmptyProviderProfile(profiles.data.apiConfigs[name]) ? "empty" : "occupied"
	} catch {
		return "unreadable"
	}
}

export type ActiveProviderLoad =
	| { status: "loaded"; values: ActiveProviderSettings; record?: string; revision?: string }
	| { status: "missing" | "invalid" | "unreadable"; record?: string }

/** Read one complete record. Never combine legacy endpoint and key fields. */
export async function loadActiveProviderSettings(
	storage: Pick<SecretStorage, "get">,
	legacySelectedName: string | undefined,
	activeKey: string | null,
): Promise<ActiveProviderLoad> {
	let raw: string | undefined
	try {
		raw = activeKey === null ? undefined : await storage.get(activeKey)
	} catch {
		return { status: "unreadable" }
	}
	if (raw !== undefined) {
		try {
			const result = snapshotSchema.safeParse(JSON.parse(raw))
			return result.success && !hasUnboundProviderCredentials(result.data.values)
				? {
						status: "loaded",
						values: pickActiveProviderValues(result.data.values),
						record: raw,
						revision: result.data.revision,
					}
				: { status: "invalid", record: raw }
		} catch {
			return { status: "invalid", record: raw }
		}
	}

	// Legacy profiles already contain each destination and its credentials together.
	// Do not write during hydration: another window can commit a newer record now.
	try {
		raw = await storage.get(LEGACY_PROVIDER_PROFILES_SECRET_KEY)
	} catch {
		return { status: "unreadable" }
	}
	if (raw === undefined) return { status: "missing" }
	try {
		const profiles = legacyProfilesSchema.safeParse(JSON.parse(raw))
		if (!profiles.success) return { status: "invalid" }
		const name =
			legacySelectedName !== undefined && Object.hasOwn(profiles.data.apiConfigs, legacySelectedName)
				? legacySelectedName
				: profiles.data.currentApiConfigName
		if (!Object.hasOwn(profiles.data.apiConfigs, name)) return { status: "missing" }
		const selected = profiles.data.apiConfigs[name]
		if (typeof selected !== "object" || selected === null || Array.isArray(selected)) return { status: "invalid" }
		// The shared schema rejects unknown providers. Roo profiles need explicit migration.
		if ("apiProvider" in selected && selected.apiProvider === retiredProviderIdentifiers.roo)
			return { status: "invalid" }
		const values = valuesSchema.safeParse({ ...selected, currentApiConfigName: name })
		return values.success && !hasUnboundProviderCredentials(values.data)
			? { status: "loaded", values: pickActiveProviderValues(values.data) }
			: { status: "invalid" }
	} catch {
		return { status: "invalid" }
	}
}
