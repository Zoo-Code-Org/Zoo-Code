import { randomUUID } from "node:crypto"
import { ExtensionContext } from "vscode"
import { z, ZodError } from "zod"
import deepEqual from "fast-deep-equal"

import {
	type ProviderSettingsWithId,
	providerSettingsWithIdSchema,
	discriminatedProviderSettingsWithIdSchema,
	isSecretStateKey,
	ProviderSettingsEntry,
	DEFAULT_CONSECUTIVE_MISTAKE_LIMIT,
	DEFAULT_TOOL_REPETITION_SOFT_LIMIT,
	getModelId,
	type ProviderName,
	isProviderName,
	isRetiredProvider,
	providerIdentifiers,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { Mode, modes } from "../../shared/modes"
import { buildApiHandler } from "../../api"
import { hasManagedZooCodeSession } from "../../services/zoo-code-auth"
import { disposeApiHandler } from "../../api/dispose-api-handler"
import { downgradeLegacyRooConfig } from "./routerRemoval"
import type { ProviderCatalog, ProviderCatalogRead } from "./providerCatalog"
import { prepareProviderCatalogMigration } from "./providerCatalogMigration"
import { ProviderCatalogConflict, ProviderCatalogStore } from "./providerCatalogStore"
import { taskProviderSnapshot } from "./taskProviderSnapshot"

// Type-safe model migrations mapping
type ModelMigrations = {
	[K in ProviderName]?: Record<string, string>
}

const MODEL_MIGRATIONS: ModelMigrations = {} as const satisfies ModelMigrations

export interface SyncCloudProfilesResult {
	hasChanges: boolean
	activeProfileChanged: boolean
	activeProfileId: string
}

export const providerProfilesSchema = z.object({
	currentApiConfigName: z.string(),
	apiConfigs: z.record(z.string(), providerSettingsWithIdSchema),
	modeApiConfigs: z.record(z.string(), z.string()).optional(),
	cloudProfileIds: z.array(z.string()).optional(),
	migrations: z
		.object({
			rateLimitSecondsMigrated: z.boolean().optional(),
			openAiHeadersMigrated: z.boolean().optional(),
			consecutiveMistakeLimitMigrated: z.boolean().optional(),
			toolRepetitionLimitsMigrated: z.boolean().optional(),
			todoListEnabledMigrated: z.boolean().optional(),
			claudeCodeLegacySettingsMigrated: z.boolean().optional(),
			routerProviderMigrated: z.boolean().optional(),
		})
		.optional(),
})

export type ProviderProfiles = z.infer<typeof providerProfilesSchema>

export class ProviderSettingsManager {
	private static readonly SCOPE_PREFIX = "roo_cline_config_"
	private readonly defaultConfigId = this.generateId()

	private readonly defaultModeApiConfigs: Record<string, string> = Object.fromEntries(
		modes.map((mode) => [mode.slug, this.defaultConfigId]),
	)

	private readonly defaultProviderProfiles: ProviderProfiles = {
		currentApiConfigName: "default",
		apiConfigs: { default: { id: this.defaultConfigId } },
		modeApiConfigs: this.defaultModeApiConfigs,
		migrations: {
			rateLimitSecondsMigrated: true, // Mark as migrated on fresh installs
			openAiHeadersMigrated: true, // Mark as migrated on fresh installs
			consecutiveMistakeLimitMigrated: true, // Mark as migrated on fresh installs
			toolRepetitionLimitsMigrated: true, // Mark as migrated on fresh installs
			todoListEnabledMigrated: true, // Mark as migrated on fresh installs
			claudeCodeLegacySettingsMigrated: true, // Mark as migrated on fresh installs
			routerProviderMigrated: true, // Mark as migrated on fresh installs
		},
	}

	private readonly context: ExtensionContext
	private readonly catalogReads = new WeakMap<
		ProviderProfiles,
		{
			catalog: ProviderCatalog
			active: Extract<ProviderCatalogRead, { kind: "loaded" }>["active"]
			readableProfiles: ProviderProfiles["apiConfigs"]
		}
	>()

	constructor(
		context: ExtensionContext,
		private readonly onImport?: (modeConfigIds: Record<string, string>) => void,
		private readonly catalogStore?: ProviderCatalogStore,
	) {
		this.context = context

		// TODO: We really shouldn't have async methods in the constructor.
		this.initialize().catch(console.error)
	}

	public generateId() {
		return Math.random().toString(36).substring(2, 15)
	}

	// Synchronize readConfig/writeConfig operations to avoid data loss.
	private _lock = Promise.resolve()
	private lock<T>(cb: () => Promise<T>) {
		const next = this._lock.then(cb)
		this._lock = next.catch(() => {}) as Promise<void>
		return next
	}

	/**
	 * Initialize config if it doesn't exist and run migrations.
	 */
	public async initialize() {
		const catalogStore = this.catalogStore
		if (catalogStore) {
			await this.lock(() =>
				catalogStore.open(async () => {
					const raw = await this.context.secrets.get(this.secretsKey)
					return raw === undefined
						? { version: 1, revision: randomUUID(), selectedId: null, profiles: {} }
						: prepareProviderCatalogMigration(raw)
				}),
			)
			return
		}
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()

				if (!providerProfiles) {
					await this.store(this.defaultProviderProfiles)
					return
				}

				let isDirty = false

				// Migrate existing installs to have per-mode API config map
				if (!providerProfiles.modeApiConfigs) {
					// Use the currently selected config for all modes initially
					const currentName = providerProfiles.currentApiConfigName
					const seedId =
						providerProfiles.apiConfigs[currentName]?.id ??
						Object.values(providerProfiles.apiConfigs)[0]?.id ??
						this.defaultConfigId
					providerProfiles.modeApiConfigs = Object.fromEntries(modes.map((m) => [m.slug, seedId]))
					isDirty = true
				}

				// Apply model migrations for all providers
				if (this.applyModelMigrations(providerProfiles)) {
					isDirty = true
				}

				// Ensure all configs have IDs.
				for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
					if (!apiConfig.id) {
						apiConfig.id = this.generateId()
						isDirty = true
					}
				}

				// Ensure migrations field exists
				if (!providerProfiles.migrations) {
					providerProfiles.migrations = {
						rateLimitSecondsMigrated: false,
						openAiHeadersMigrated: false,
						consecutiveMistakeLimitMigrated: false,
						todoListEnabledMigrated: false,
						claudeCodeLegacySettingsMigrated: false,
						routerProviderMigrated: false,
					} // Initialize with default values
					isDirty = true
				}

				if (!providerProfiles.migrations.routerProviderMigrated) {
					if (this.migrateLegacyRooProviderProfiles(providerProfiles)) {
						isDirty = true
					}
					providerProfiles.migrations.routerProviderMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.rateLimitSecondsMigrated) {
					await this.migrateRateLimitSeconds(providerProfiles)
					providerProfiles.migrations.rateLimitSecondsMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.openAiHeadersMigrated) {
					await this.migrateOpenAiHeaders(providerProfiles)
					providerProfiles.migrations.openAiHeadersMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.consecutiveMistakeLimitMigrated) {
					await this.migrateConsecutiveMistakeLimit(providerProfiles)
					providerProfiles.migrations.consecutiveMistakeLimitMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.toolRepetitionLimitsMigrated) {
					// Partial defaults are safe to persist; the flag stays unset so the migration retries.
					const migrated = await this.migrateToolRepetitionLimits(providerProfiles)
					if (migrated) {
						providerProfiles.migrations.toolRepetitionLimitsMigrated = true
					}
					isDirty = true
				}

				if (!providerProfiles.migrations.todoListEnabledMigrated) {
					await this.migrateTodoListEnabled(providerProfiles)
					providerProfiles.migrations.todoListEnabledMigrated = true
					isDirty = true
				}

				if (!providerProfiles.migrations.claudeCodeLegacySettingsMigrated) {
					// These keys were used by the removed local Claude Code CLI wrapper.
					for (const apiConfig of Object.values(providerProfiles.apiConfigs)) {
						// Cast to string for comparison since "claude-code" is no longer a valid ProviderName
						if ((apiConfig.apiProvider as string) !== "claude-code") continue

						const config = apiConfig as unknown as Record<string, unknown>
						if ("claudeCodePath" in config) {
							delete config.claudeCodePath
							isDirty = true
						}
						if ("claudeCodeMaxOutputTokens" in config) {
							delete config.claudeCodeMaxOutputTokens
							isDirty = true
						}
					}

					providerProfiles.migrations.claudeCodeLegacySettingsMigrated = true
					isDirty = true
				}

				if (isDirty) {
					await this.store(providerProfiles)
				}
			})
		} catch (error) {
			throw new Error(`Failed to initialize config: ${error}`)
		}
	}

	private async migrateRateLimitSeconds(providerProfiles: ProviderProfiles) {
		try {
			let rateLimitSeconds: number | undefined

			try {
				rateLimitSeconds = await this.context.globalState.get<number>("rateLimitSeconds")
			} catch (error) {
				console.error("[MigrateRateLimitSeconds] Error getting global rate limit:", error)
			}

			if (rateLimitSeconds === undefined) {
				// Failed to get the existing value, use the default.
				rateLimitSeconds = 0
			}

			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				if (apiConfig.rateLimitSeconds === undefined) {
					apiConfig.rateLimitSeconds = rateLimitSeconds
				}
			}
		} catch (error) {
			console.error(`[MigrateRateLimitSeconds] Failed to migrate rate limit settings:`, error)
		}
	}

	private async migrateOpenAiHeaders(providerProfiles: ProviderProfiles) {
		try {
			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				// Use type assertion to access the deprecated property safely
				const configAny = apiConfig as any

				// Check if openAiHostHeader exists but openAiHeaders doesn't
				if (
					configAny.openAiHostHeader &&
					(!apiConfig.openAiHeaders || Object.keys(apiConfig.openAiHeaders || {}).length === 0)
				) {
					// Create the headers object with the Host value
					apiConfig.openAiHeaders = { Host: configAny.openAiHostHeader }

					// Delete the old property to prevent re-migration
					// This prevents the header from reappearing after deletion
					configAny.openAiHostHeader = undefined
				}
			}
		} catch (error) {
			console.error(`[MigrateOpenAiHeaders] Failed to migrate OpenAI headers:`, error)
		}
	}

	private async migrateConsecutiveMistakeLimit(providerProfiles: ProviderProfiles) {
		try {
			for (const [, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				if (apiConfig.consecutiveMistakeLimit == null) {
					apiConfig.consecutiveMistakeLimit = DEFAULT_CONSECUTIVE_MISTAKE_LIMIT
				}
			}
		} catch (error) {
			console.error(`[MigrateConsecutiveMistakeLimit] Failed to migrate consecutive mistake limit:`, error)
		}
	}

	/**
	 * Defaults `toolRepetitionSoftLimit` on every profile that lacks it.
	 * Profiles that explicitly disabled the hard stop (`consecutiveMistakeLimit === 0`)
	 * get the soft tier disabled too, so existing "unlimited" profiles keep
	 * their previous behavior instead of silently soft-blocking repeats forever.
	 * Returns true only if every profile was processed successfully, so the
	 * caller can avoid marking the migration complete after a failure.
	 */
	private async migrateToolRepetitionLimits(providerProfiles: ProviderProfiles): Promise<boolean> {
		try {
			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				// Default the soft warning threshold.
				if (apiConfig.toolRepetitionSoftLimit == null) {
					apiConfig.toolRepetitionSoftLimit =
						apiConfig.consecutiveMistakeLimit === 0 ? 0 : DEFAULT_TOOL_REPETITION_SOFT_LIMIT
				}
			}
			return true
		} catch (error) {
			console.error(`[MigrateToolRepetitionLimits] Failed to migrate tool repetition limits:`, error)
			return false
		}
	}

	private async migrateTodoListEnabled(providerProfiles: ProviderProfiles) {
		try {
			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				if (apiConfig.todoListEnabled === undefined) {
					apiConfig.todoListEnabled = true
				}
			}
		} catch (error) {
			console.error(`[MigrateTodoListEnabled] Failed to migrate todo list enabled setting:`, error)
		}
	}

	/**
	 * Apply model migrations for all providers
	 * Returns true if any migrations were applied
	 */
	private applyModelMigrations(providerProfiles: ProviderProfiles): boolean {
		let migrated = false

		try {
			for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
				// Skip configs without provider or model ID
				if (!apiConfig.apiProvider || !apiConfig.apiModelId) {
					continue
				}

				// Check if this provider has migrations (with type safety)
				const provider = apiConfig.apiProvider as ProviderName
				const providerMigrations = MODEL_MIGRATIONS[provider]
				if (!providerMigrations) {
					continue
				}

				// Check if the current model ID needs migration
				const newModelId = providerMigrations[apiConfig.apiModelId]
				if (newModelId && newModelId !== apiConfig.apiModelId) {
					console.log(
						`[ModelMigration] Migrating ${apiConfig.apiProvider} model from ${apiConfig.apiModelId} to ${newModelId}`,
					)
					apiConfig.apiModelId = newModelId
					migrated = true
				}
			}
		} catch (error) {
			console.error(`[ModelMigration] Failed to apply model migrations:`, error)
		}

		return migrated
	}

	private migrateLegacyRooProviderProfiles(providerProfiles: ProviderProfiles): boolean {
		let migrated = false

		for (const [name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
			const { config: downgradedConfig, migrated: didMigrate } = downgradeLegacyRooConfig(
				apiConfig as Record<string, unknown>,
			)

			if (!didMigrate) {
				continue
			}

			providerProfiles.apiConfigs[name] = providerSettingsWithIdSchema.parse(downgradedConfig)
			migrated = true
		}

		return migrated
	}

	/**
	 * Clean model ID by removing prefix before "/"
	 */
	private cleanModelId(modelId: string | undefined): string | undefined {
		if (!modelId) return undefined

		// Check for "/" and take the part after it
		if (modelId.includes("/")) {
			return modelId.split("/").pop()
		}

		return modelId
	}

	private profileEntries(configs: ProviderProfiles["apiConfigs"]): ProviderSettingsEntry[] {
		return Object.entries(configs).map(([name, settings]) => ({
			name,
			id: settings.id || "",
			apiProvider: settings.apiProvider,
			modelId: this.cleanModelId(getModelId(settings)),
		}))
	}

	/** Read the selection and profile list from the same encrypted record. */
	public async getCatalogState() {
		const store = this.catalogStore
		if (!store) return undefined
		return this.lock(async () => {
			const profiles = await this.loadCatalog(store)
			const snapshot = this.catalogReads.get(profiles)
			return {
				active: snapshot?.active,
				revision: snapshot?.catalog.revision,
				entries: this.profileEntries(profiles.apiConfigs),
			}
		})
	}

	/** Latest verified catalog state for the synchronous extension API. */
	public getCachedCatalogState() {
		const snapshot = this.catalogStore?.getSnapshot()
		if (!snapshot) return undefined
		return {
			active: snapshot.active,
			entries: this.profileEntries(this.readableCatalogProfiles(snapshot.catalog)),
			modeApiConfigs: snapshot.catalog.modeProfileIds,
		}
	}

	/**
	 * List all available configs with metadata.
	 */
	public async listConfig(): Promise<ProviderSettingsEntry[]> {
		try {
			return await this.lock(async () => this.profileEntries((await this.load()).apiConfigs))
		} catch (error) {
			throw new Error(`Failed to list configs: ${error}`)
		}
	}

	/**
	 * Save a config with the given name.
	 * Preserves the ID from the input 'config' object if it exists,
	 * otherwise generates a new one (for creation scenarios).
	 * When ifAbsent is set, return the existing profile ID without updating that profile.
	 */
	public async saveConfig(
		name: string,
		config: ProviderSettingsWithId,
		options: { ifAbsent?: boolean; expectedRevision?: string } = {},
	): Promise<string> {
		const { id } = await this.saveProfile(name, config, options)
		return id
	}

	/** Save and select a profile with its mode reference in a single catalog write. */
	public async saveAndActivateConfig(
		name: string,
		config: ProviderSettingsWithId,
		mode: Mode,
		expectedRevision?: string,
		modeProfileIds?: Record<string, string>,
	) {
		return this.saveProfile(name, config, { mode, expectedRevision, modeProfileIds })
	}

	private async saveProfile(
		name: string,
		config: ProviderSettingsWithId,
		options: {
			ifAbsent?: boolean
			mode?: Mode
			expectedRevision?: string
			modeProfileIds?: Record<string, string>
		},
	) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const loaded = this.catalogReads.get(providerProfiles)
				if (options.expectedRevision !== undefined && loaded?.catalog.revision !== options.expectedRevision) {
					throw new ProviderCatalogConflict()
				}
				if (!name.trim()) {
					if (name !== "" || !loaded || options.mode === undefined || loaded.catalog.selectedId) {
						throw new Error("Invalid provider profile name")
					}
					name = "default"
					for (let suffix = 2; Object.hasOwn(loaded.catalog.profiles, name); suffix++) {
						name = `default ${suffix}`
					}
				}
				// Preserve the existing ID if this is an update to an existing config.
				const existing = Object.hasOwn(providerProfiles.apiConfigs, name)
					? providerProfiles.apiConfigs[name]
					: undefined
				if (options.ifAbsent && existing) return { id: existing.id || "", name, settings: existing }

				const existingId = existing?.id
				const id = config.id || existingId || this.generateId()
				const normalizedConfig = downgradeLegacyRooConfig(config as Record<string, unknown>)
					.config as ProviderSettingsWithId

				// For active providers, filter out settings from other providers.
				// For retired providers, preserve full profile fields (including legacy
				// provider-specific keys) to avoid data loss — passthrough() keeps
				// unknown keys that strict parse() would strip.
				const filteredConfig =
					typeof normalizedConfig.apiProvider === "string" && isRetiredProvider(normalizedConfig.apiProvider)
						? providerSettingsWithIdSchema.passthrough().parse(normalizedConfig)
						: discriminatedProviderSettingsWithIdSchema.parse(normalizedConfig)
				if (
					(filteredConfig.apiProvider === providerIdentifiers.zooGateway ||
						filteredConfig.apiProvider === providerIdentifiers.zooPass) &&
					filteredConfig.zooSessionToken &&
					(await hasManagedZooCodeSession())
				) {
					delete filteredConfig.zooSessionToken
				}
				if (name === "__proto__") throw new Error("Invalid provider profile name")
				const entry = { ...filteredConfig, id }
				providerProfiles.apiConfigs[name] = entry
				if (options.mode !== undefined) {
					if (!loaded) throw new Error("An authoritative catalog is required to save and select a profile")
					const { settings } = taskProviderSnapshot(
						{ profiles: { ...loaded.catalog.profiles, [name]: entry }, selectedId: id },
						{ kind: "current" },
					)
					providerProfiles.currentApiConfigName = name
					providerProfiles.modeApiConfigs = {
						...providerProfiles.modeApiConfigs,
						[options.mode]: id,
						...options.modeProfileIds,
					}
					await this.store(providerProfiles)
					if (options.modeProfileIds) this.onImport?.({ ...providerProfiles.modeApiConfigs })
					return { id, name, settings }
				}
				await this.store(providerProfiles)
				return { id, name, settings: filteredConfig }
			})
		} catch (error) {
			throw new Error(`Failed to save config: ${error}`)
		}
	}

	/** Remove only the session token from the current saved profile. */
	public async clearZooProfileToken(profileId: string): Promise<void> {
		await this.lock(async () => {
			const profiles = await this.load()
			let changed = false
			for (const profile of Object.values(profiles.apiConfigs)) {
				if (
					profile.id === profileId &&
					profile.zooSessionToken &&
					(profile.apiProvider === providerIdentifiers.zooGateway ||
						profile.apiProvider === providerIdentifiers.zooPass)
				) {
					delete profile.zooSessionToken
					changed = true
				}
			}
			if (changed) await this.store(profiles)
		})
	}

	/** Read task settings without activating a profile or changing mode defaults. */
	public async getTaskProfile(name?: string, profileId?: string) {
		return this.lock(async () => {
			if (this.catalogStore) {
				const { catalog } = await this.catalogStore.read()
				return taskProviderSnapshot(catalog, { kind: "saved", name, profileId })
			}
			const { apiConfigs } = await this.load()
			return taskProviderSnapshot({ profiles: apiConfigs, selectedId: null }, { kind: "saved", name, profileId })
		})
	}

	private findProfile(
		profiles: ProviderProfiles,
		params: { name: string } | { id: string },
	): ProviderSettingsWithId & { name: string } {
		const configs = profiles.apiConfigs
		if ("name" in params) {
			if (!Object.hasOwn(configs, params.name)) {
				throw new Error(`Config with name '${params.name}' not found`)
			}
			return { ...configs[params.name], name: params.name }
		}

		const matches = Object.entries(configs).filter(([, settings]) => settings.id === params.id)
		if (matches.length !== 1) {
			throw new Error(`Config with ID '${params.id}' is unavailable`)
		}
		const [name, settings] = matches[0]
		return { ...settings, name }
	}

	public async getProfile(
		params: { name: string } | { id: string },
	): Promise<ProviderSettingsWithId & { name: string }> {
		try {
			return await this.lock(async () => this.findProfile(await this.load(), params))
		} catch (error) {
			throw new Error(`Failed to get profile: ${error instanceof Error ? error.message : error}`)
		}
	}

	/**
	 * Activate a profile by name or ID.
	 */
	public async activateProfile(
		params: { name: string } | { id: string },
		mode?: Mode,
	): Promise<ProviderSettingsWithId & { name: string }> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const profile = this.findProfile(providerProfiles, params)
				const loaded = this.catalogReads.get(providerProfiles)
				if (loaded) {
					const selected = taskProviderSnapshot(loaded.catalog, { kind: "saved", name: profile.name })
					providerProfiles.currentApiConfigName = profile.name
					if (mode !== undefined && selected.profileId) {
						;(providerProfiles.modeApiConfigs ??= {})[mode] = selected.profileId
					}
					await this.store(providerProfiles)
					return { ...selected.settings, name: profile.name, id: selected.profileId }
				}
				providerProfiles.currentApiConfigName = profile.name
				await this.store(providerProfiles)
				return profile
			})
		} catch (error) {
			throw new Error(`Failed to activate profile: ${error instanceof Error ? error.message : error}`)
		}
	}

	public async renameCatalogProfile(oldName: string, newName: string, expectedId: string) {
		const store = this.catalogStore
		if (!store) throw new Error("An authoritative catalog is required to rename a profile")
		await this.lock(async () => {
			const { catalog } = await store.read()
			await store.update(catalog.revision, (current) => {
				const entry = this.catalogEntry(current, oldName, expectedId)
				if (!newName || newName === "__proto__" || Object.hasOwn(current.profiles, newName)) {
					throw new Error("The replacement profile name is unavailable")
				}
				const profiles = { ...current.profiles }
				delete profiles[oldName]
				profiles[newName] = entry
				return { ...current, profiles }
			})
		})
	}

	private catalogEntry(catalog: ProviderCatalog, name: string, expectedId: string) {
		const entry = Object.hasOwn(catalog.profiles, name) ? catalog.profiles[name] : undefined
		const identity = z.object({ id: z.string().min(1) }).safeParse(entry)
		if (!identity.success || identity.data.id !== expectedId) {
			throw new Error("The saved provider profile changed")
		}
		return entry
	}

	public async deleteCatalogProfile(name: string, expectedId: string) {
		const store = this.catalogStore
		if (!store) throw new Error("An authoritative catalog is required to delete a profile")
		await this.lock(async () => {
			const { catalog } = await store.read()
			await store.update(catalog.revision, (current) => {
				this.catalogEntry(current, name, expectedId)
				const profiles = { ...current.profiles }
				delete profiles[name]
				const modeProfileIds = current.modeProfileIds
					? Object.fromEntries(Object.entries(current.modeProfileIds).filter(([, id]) => id !== expectedId))
					: undefined
				return {
					...current,
					profiles,
					selectedId: current.selectedId === expectedId ? null : current.selectedId,
					modeProfileIds,
					cloudProfileIds: current.cloudProfileIds?.filter((id) => id !== expectedId),
				}
			})
		})
	}

	/**
	 * Delete a config by name.
	 */
	public async deleteConfig(name: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()

				if (!providerProfiles.apiConfigs[name]) {
					throw new Error(`Config '${name}' not found`)
				}

				if (Object.keys(providerProfiles.apiConfigs).length === 1) {
					throw new Error(`Cannot delete the last remaining configuration`)
				}

				delete providerProfiles.apiConfigs[name]
				await this.store(providerProfiles)
			})
		} catch (error) {
			throw new Error(`Failed to delete config: ${error}`)
		}
	}

	/**
	 * Check if a config exists by name.
	 */
	public async hasConfig(name: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				return name in providerProfiles.apiConfigs
			})
		} catch (error) {
			throw new Error(`Failed to check config existence: ${error}`)
		}
	}

	/**
	 * Set the API config for a specific mode.
	 */
	public async setModeConfig(mode: Mode, configId: string) {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				// Ensure the per-mode config map exists
				if (!providerProfiles.modeApiConfigs) {
					providerProfiles.modeApiConfigs = {}
				}
				// Assign the chosen config ID to this mode
				providerProfiles.modeApiConfigs[mode] = configId
				await this.store(providerProfiles)
			})
		} catch (error) {
			throw new Error(`Failed to set mode config: ${error}`)
		}
	}

	public async setCatalogModeConfigs(modeProfileIds: Record<string, string>, expectedRevision: string) {
		const store = this.catalogStore
		if (!store) throw new Error("An authoritative catalog is required to set mode profiles")
		await this.lock(async () => {
			const { catalog } = await store.update(expectedRevision, (current) => ({
				...current,
				modeProfileIds: { ...current.modeProfileIds, ...modeProfileIds },
			}))
			this.onImport?.({ ...catalog.modeProfileIds })
		})
	}

	/**
	 * Get the API config ID for a specific mode.
	 */
	public async getModeConfigId(mode: Mode) {
		try {
			return await this.lock(async () => {
				const { modeApiConfigs } = await this.load()
				return modeApiConfigs?.[mode]
			})
		} catch (error) {
			throw new Error(`Failed to get mode config: ${error}`)
		}
	}

	/**
	 * Get a copy of the persisted mode -> API config ID map. The map is shared by every VS Code
	 * window, so callers that need a stable view must keep their own copy.
	 */
	public async getModeConfigIds(): Promise<Record<string, string>> {
		try {
			return await this.lock(async () => {
				const { modeApiConfigs } = await this.load()
				return { ...modeApiConfigs }
			})
		} catch (error) {
			throw new Error(`Failed to get mode configs: ${error}`)
		}
	}

	public async export() {
		try {
			return await this.lock(async () => {
				const profiles = providerProfilesSchema.parse(await this.load())
				const configs = profiles.apiConfigs
				for (const name in configs) {
					const apiProvider = configs[name].apiProvider

					if (typeof apiProvider === "string" && isRetiredProvider(apiProvider)) {
						// Preserve retired-provider profiles as-is to prevent dropping legacy fields.
						continue
					}

					// Avoid leaking properties from other active providers.
					configs[name] = discriminatedProviderSettingsWithIdSchema.parse(configs[name])

					// If it has no apiProvider, skip filtering
					if (!configs[name].apiProvider) {
						continue
					}

					// Try to build an API handler to get model information
					let apiHandler: ReturnType<typeof buildApiHandler> | undefined
					try {
						apiHandler = buildApiHandler(configs[name])
						const modelInfo = apiHandler.getModel().info

						// Check if the model supports reasoning budgets
						const supportsReasoningBudget =
							modelInfo.supportsReasoningBudget || modelInfo.requiredReasoningBudget

						// modelMaxThinkingTokens only applies to reasoning budgets, but modelMaxTokens
						// also caps output on models that expose a configurable max (e.g. GLM), so keep
						// it whenever the model supports either feature.
						const supportsMaxTokens = supportsReasoningBudget || modelInfo.supportsMaxTokens

						if (!supportsReasoningBudget) {
							delete configs[name].modelMaxThinkingTokens
						}

						if (!supportsMaxTokens) {
							delete configs[name].modelMaxTokens
						}
					} catch (error) {
						// If we can't build the API handler or get model info, skip filtering
						// to avoid accidental data loss from incomplete configurations
						console.warn(`Skipping token field filtering for config '${name}': ${error}`)
					} finally {
						try {
							disposeApiHandler(apiHandler)
						} catch (error) {
							console.warn(`Could not release the API handler for config '${name}': ${error}`)
						}
					}
				}
				return profiles
			})
		} catch (error) {
			throw new Error(`Failed to export provider profiles: ${error}`)
		}
	}

	public async import(providerProfiles: ProviderProfiles) {
		try {
			await this.lock(async () => {
				if (this.catalogStore) {
					const current = await this.loadCatalog(this.catalogStore)
					await this.store(Object.assign(current, providerProfiles), { replaceSelection: true })
				} else {
					await this.store(providerProfiles)
				}
				this.onImport?.({ ...providerProfiles.modeApiConfigs })
			})
		} catch (error) {
			throw new Error(`Failed to import provider profiles: ${error}`)
		}
	}

	/**
	 * Reset provider profiles by deleting them from secrets.
	 */
	public async resetAllConfigs() {
		return await this.lock(async () => {
			if (this.catalogStore) {
				await this.catalogStore.reset()
			} else {
				await this.context.secrets.delete(this.secretsKey)
			}
		})
	}

	private get secretsKey() {
		return `${ProviderSettingsManager.SCOPE_PREFIX}api_config`
	}

	private readableCatalogProfiles(catalog: ProviderCatalog) {
		return Object.fromEntries(
			Object.entries(catalog.profiles).flatMap(([name, raw]) => {
				const parsed = providerSettingsWithIdSchema.safeParse(raw)
				return parsed.success ? [[name, parsed.data] as const] : []
			}),
		)
	}

	private async loadCatalog(store: ProviderCatalogStore): Promise<ProviderProfiles> {
		const { catalog, active } = await store.read()
		const apiConfigs = this.readableCatalogProfiles(catalog)
		const currentApiConfigName = active?.name ?? ""
		const profiles = {
			apiConfigs,
			currentApiConfigName,
			modeApiConfigs: catalog.modeProfileIds,
			cloudProfileIds: catalog.cloudProfileIds,
		}
		this.catalogReads.set(profiles, { catalog, active, readableProfiles: structuredClone(apiConfigs) })
		return profiles
	}

	private toCatalog(catalog: ProviderCatalog, profiles: ProviderProfiles): ProviderCatalog {
		const selected = Object.hasOwn(profiles.apiConfigs, profiles.currentApiConfigName)
			? profiles.apiConfigs[profiles.currentApiConfigName]
			: undefined
		return {
			...catalog,
			profiles: profiles.apiConfigs,
			selectedId: selected?.id || null,
			modeProfileIds: profiles.modeApiConfigs,
			cloudProfileIds: profiles.cloudProfileIds,
		}
	}

	private async load(): Promise<ProviderProfiles> {
		if (this.catalogStore) return this.loadCatalog(this.catalogStore)
		try {
			const content = await this.context.secrets.get(this.secretsKey)

			if (!content) {
				return structuredClone(this.defaultProviderProfiles)
			}

			const providerProfiles = providerProfilesSchema
				.extend({
					apiConfigs: z.record(z.string(), z.any()),
				})
				.parse(JSON.parse(content))

			const apiConfigs = Object.entries(providerProfiles.apiConfigs).reduce(
				(acc, [key, apiConfig]) => {
					// First, sanitize invalid apiProvider values before parsing
					// This handles removed providers (like "glama") gracefully
					const sanitizedConfig = this.sanitizeProviderConfig(apiConfig)

					// For retired providers, use passthrough() to preserve legacy
					// provider-specific fields (e.g. groqApiKey, deepInfraModelId)
					// that strict parse() would strip.
					const providerValue =
						typeof sanitizedConfig === "object" &&
						sanitizedConfig !== null &&
						"apiProvider" in sanitizedConfig
							? (sanitizedConfig as Record<string, unknown>).apiProvider
							: undefined
					const schema =
						typeof providerValue === "string" && isRetiredProvider(providerValue)
							? providerSettingsWithIdSchema.passthrough()
							: providerSettingsWithIdSchema
					const result = schema.safeParse(sanitizedConfig)
					return result.success ? { ...acc, [key]: result.data } : acc
				},
				{} as Record<string, ProviderSettingsWithId>,
			)

			return {
				...providerProfiles,
				apiConfigs: Object.fromEntries(
					Object.entries(apiConfigs).filter(([_, apiConfig]) => apiConfig !== null),
				),
			}
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({
					schemaName: "ProviderProfiles",
					error,
				})
			}

			throw new Error(`Failed to read provider profiles from secrets: ${error}`)
		}
	}

	/**
	 * Sanitizes a provider config by resetting unknown apiProvider values.
	 * Retired providers are preserved.
	 * This handles cases where a user had a provider selected that was later removed
	 * from the extension (e.g., "glama").
	 */
	private sanitizeProviderConfig(apiConfig: unknown): unknown {
		if (typeof apiConfig !== "object" || apiConfig === null) {
			return apiConfig
		}

		const { config } = downgradeLegacyRooConfig(apiConfig as Record<string, unknown>)

		const apiProvider = config.apiProvider

		// Check if apiProvider is set and if it's still recognized (active or retired)
		if (
			apiProvider !== undefined &&
			(typeof apiProvider !== "string" || (!isProviderName(apiProvider) && !isRetiredProvider(apiProvider)))
		) {
			console.log(
				`[ProviderSettingsManager] Sanitizing unknown provider "${config.apiProvider}" - resetting to undefined`,
			)
			// Return a new config object without the invalid apiProvider
			// This effectively resets the profile so the user can select a valid provider
			const { apiProvider: _apiProvider, ...restConfig } = config
			return restConfig
		}

		return apiConfig
	}

	private async store(providerProfiles: ProviderProfiles, options: { replaceSelection?: boolean } = {}) {
		if (this.catalogStore) {
			const loaded = this.catalogReads.get(providerProfiles)
			if (!loaded) throw new Error("Provider profiles must be read before updating the catalog")
			const { catalog, readableProfiles } = loaded
			const next = this.toCatalog(catalog, providerProfiles)
			const profiles = Object.fromEntries(
				Object.entries(catalog.profiles).filter(([name]) => !Object.hasOwn(readableProfiles, name)),
			)
			for (const [name, profile] of Object.entries(providerProfiles.apiConfigs)) {
				if (!Object.hasOwn(readableProfiles, name) && Object.hasOwn(profiles, name)) {
					throw new Error("An unreadable profile already uses this name")
				}
				profiles[name] = deepEqual(profile, readableProfiles[name]) ? catalog.profiles[name] : profile
			}
			// An unavailable selected profile can still be repaired. Keep its ID
			// on unrelated writes while its entry remains in the catalog.
			const selectedId =
				next.selectedId ??
				(!options.replaceSelection &&
				!providerProfiles.currentApiConfigName &&
				catalog.selectedId &&
				Object.values(profiles).some(
					(entry) =>
						typeof entry === "object" &&
						entry !== null &&
						Object.hasOwn(entry, "id") &&
						"id" in entry &&
						entry.id === catalog.selectedId,
				)
					? catalog.selectedId
					: null)
			await this.catalogStore.update(catalog.revision, () => ({ ...next, profiles, selectedId }))
			return
		}
		try {
			await this.context.secrets.store(this.secretsKey, JSON.stringify(providerProfiles, null, 2))
		} catch (error) {
			throw new Error(`Failed to write provider profiles to secrets: ${error}`)
		}
	}

	private findUniqueProfileName(baseName: string, existingNames: Set<string>): string {
		if (!existingNames.has(baseName)) {
			return baseName
		}

		// Try _local first
		const localName = `${baseName}_local`
		if (!existingNames.has(localName)) {
			return localName
		}

		// Try _1, _2, etc.
		let counter = 1
		let candidateName: string
		do {
			candidateName = `${baseName}_${counter}`
			counter++
		} while (existingNames.has(candidateName))

		return candidateName
	}

	public async syncCloudProfiles(
		cloudProfiles: Record<string, ProviderSettingsWithId>,
		currentActiveProfileName?: string,
	): Promise<SyncCloudProfilesResult> {
		try {
			return await this.lock(async () => {
				const providerProfiles = await this.load()
				const changedProfiles: string[] = []
				const existingNames = new Set(Object.keys(providerProfiles.apiConfigs))

				let activeProfileChanged = false
				let activeProfileId = ""

				if (currentActiveProfileName && providerProfiles.apiConfigs[currentActiveProfileName]) {
					activeProfileId = providerProfiles.apiConfigs[currentActiveProfileName].id || ""
				}

				const currentCloudIds = new Set(providerProfiles.cloudProfileIds || [])
				const newCloudIds = new Set(
					Object.values(cloudProfiles)
						.map((p) => p.id)
						.filter((id): id is string => Boolean(id)),
				)

				// Step 1: Delete profiles that are cloud-managed but not in the new cloud profiles
				for (const [name, profile] of Object.entries(providerProfiles.apiConfigs)) {
					if (profile.id && currentCloudIds.has(profile.id) && !newCloudIds.has(profile.id)) {
						// Check if we're deleting the active profile
						if (name === currentActiveProfileName) {
							activeProfileChanged = true
							activeProfileId = "" // Clear the active profile ID since it's being deleted
						}
						delete providerProfiles.apiConfigs[name]
						changedProfiles.push(name)
						existingNames.delete(name)
					}
				}

				// Step 2: Process each cloud profile
				for (const [cloudName, cloudProfile] of Object.entries(cloudProfiles)) {
					if (!cloudProfile.id) {
						continue // Skip profiles without IDs
					}

					// Find existing profile with matching ID
					const existingEntry = Object.entries(providerProfiles.apiConfigs).find(
						([_, profile]) => profile.id === cloudProfile.id,
					)

					if (existingEntry) {
						// Step 3: Update existing profile
						const [existingName, existingProfile] = existingEntry

						// Check if this is the active profile
						const isActiveProfile = existingName === currentActiveProfileName

						// Merge settings, preserving secret keys
						const updatedProfile: ProviderSettingsWithId = { ...cloudProfile }
						for (const [key, value] of Object.entries(existingProfile)) {
							if (isSecretStateKey(key) && value !== undefined) {
								;(updatedProfile as any)[key] = value
							}
						}

						// Check if the profile actually changed using deepEqual
						const profileChanged = !deepEqual(existingProfile, updatedProfile)

						// Handle name change
						if (existingName !== cloudName) {
							// Remove old entry
							delete providerProfiles.apiConfigs[existingName]
							existingNames.delete(existingName)

							// Handle name conflict
							const finalName = cloudName
							if (existingNames.has(cloudName)) {
								// There's a conflict - rename the existing non-cloud profile
								const conflictingProfile = providerProfiles.apiConfigs[cloudName]
								if (conflictingProfile.id !== cloudProfile.id) {
									const newName = this.findUniqueProfileName(cloudName, existingNames)
									providerProfiles.apiConfigs[newName] = conflictingProfile
									existingNames.add(newName)
									changedProfiles.push(newName)
								}
								delete providerProfiles.apiConfigs[cloudName]
								existingNames.delete(cloudName)
							}

							// Add updated profile with new name
							providerProfiles.apiConfigs[finalName] = updatedProfile
							existingNames.add(finalName)
							changedProfiles.push(finalName)
							if (existingName !== finalName) {
								changedProfiles.push(existingName) // Mark old name as changed (deleted)
							}

							// If this was the active profile, mark it as changed
							if (isActiveProfile) {
								activeProfileChanged = true
								activeProfileId = cloudProfile.id || ""
							}
						} else if (profileChanged) {
							// Same name, but profile content changed - update in place
							providerProfiles.apiConfigs[existingName] = updatedProfile
							changedProfiles.push(existingName)

							// If this was the active profile and settings changed, mark it as changed
							if (isActiveProfile) {
								activeProfileChanged = true
								activeProfileId = cloudProfile.id || ""
							}
						}
						// If name is the same and profile hasn't changed, do nothing
					} else {
						// Step 4: Add new cloud profile
						const finalName = cloudName

						// Handle name conflict with existing non-cloud profile
						if (existingNames.has(cloudName)) {
							const existingProfile = providerProfiles.apiConfigs[cloudName]
							if (existingProfile.id !== cloudProfile.id) {
								// Rename the existing profile
								const newName = this.findUniqueProfileName(cloudName, existingNames)
								providerProfiles.apiConfigs[newName] = existingProfile
								existingNames.add(newName)
								changedProfiles.push(newName)

								// Remove the old entry
								delete providerProfiles.apiConfigs[cloudName]
								existingNames.delete(cloudName)
							}
						}

						// Add the new cloud profile (without secret keys)
						const newProfile: ProviderSettingsWithId = { ...cloudProfile }
						// Remove any secret keys from cloud profile
						for (const key of Object.keys(newProfile)) {
							if (isSecretStateKey(key)) {
								delete (newProfile as any)[key]
							}
						}

						providerProfiles.apiConfigs[finalName] = newProfile
						existingNames.add(finalName)
						changedProfiles.push(finalName)
					}
				}

				// Step 5: Handle case where all profiles might be deleted
				if (Object.keys(providerProfiles.apiConfigs).length === 0 && changedProfiles.length > 0) {
					// Create a default profile only if we have changed profiles
					const defaultProfile = { id: this.generateId() }
					providerProfiles.apiConfigs["default"] = defaultProfile
					activeProfileChanged = true
					activeProfileId = defaultProfile.id || ""
					changedProfiles.push("default")
				}

				// Step 6: If active profile was deleted, find a replacement
				if (activeProfileChanged && !activeProfileId) {
					const firstProfile = Object.values(providerProfiles.apiConfigs)[0]
					if (firstProfile?.id) {
						activeProfileId = firstProfile.id
					}
				}

				// Step 7: Update cloudProfileIds
				providerProfiles.cloudProfileIds = Array.from(newCloudIds)

				// Save the updated profiles
				await this.store(providerProfiles)

				return {
					hasChanges: changedProfiles.length > 0,
					activeProfileChanged,
					activeProfileId,
				}
			})
		} catch (error) {
			throw new Error(`Failed to sync cloud profiles: ${error}`)
		}
	}
}
