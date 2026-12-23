import * as vscode from "vscode"
import { randomUUID } from "node:crypto"
import {
	ProviderRevisionReadError,
	withProviderSettingsLock,
	withProviderOperationLock,
	readProviderRevision,
	reserveProviderRevision,
} from "./providerSettingsLock"
import { ZodError } from "zod"
import { Mutex } from "async-mutex"
import deepEqual from "fast-deep-equal"

import {
	PROVIDER_SETTINGS_KEYS,
	GLOBAL_SETTINGS_KEYS,
	SECRET_STATE_KEYS,
	GLOBAL_STATE_KEYS,
	GLOBAL_SECRET_KEYS,
	providerIdentifiers,
	type ProviderSettings,
	type GlobalSettings,
	type SecretState,
	type GlobalState,
	type RooCodeSettings,
	providerSettingsSchema,
	globalSettingsSchema,
	isSecretStateKey,
	isProviderName,
	isRetiredProvider,
} from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { logger } from "../../utils/logging"
import { supportPrompt } from "../../shared/support-prompt"
import { downgradeLegacyRooConfig } from "./routerRemoval"
import {
	ACTIVE_PROVIDER_SECRET_KEY,
	getActiveProviderSecretKey,
	isActiveProviderKey,
	loadActiveProviderSettings,
	canInitializeEmptyProviderSettings,
	isNewProviderProfileName,
	isNewOrEmptyProviderProfileName,
	pickActiveProviderValues,
	parseActiveProviderValues,
	assertProviderProfileBound,
	type ActiveProviderSettings,
} from "./activeProviderSettings"

type GlobalStateKey = keyof GlobalState
type SecretStateKey = keyof SecretState
type RooCodeSettingsKey = keyof RooCodeSettings

const PASS_THROUGH_STATE_KEYS = ["taskHistory"]

/**
 * Keys that older releases stored in plaintext global state and now store as
 * secrets. `initialize` moves a legacy value into secret storage, and
 * `resetAllState` clears any leftover plaintext copy.
 */
const LEGACY_PLAINTEXT_SECRET_KEYS = ["mimoApiKey"] as const

/** `ContextProxy.setValues` could not store every key: which ones it stored, which it did not, and the first failure. */
export class SettingsWriteError extends Error {
	constructor(
		readonly committed: string[],
		readonly failed: string[],
		override readonly cause: unknown,
	) {
		super(
			`Could not store ${failed.join(", ")}${committed.length > 0 ? ` (stored: ${committed.join(", ")})` : ""}: ${
				cause instanceof Error ? cause.message : String(cause)
			}`,
		)
		this.name = "SettingsWriteError"
	}
}

/** Reset committed the empty record, but later cleanup did not finish. */
export class ProviderSettingsResetCleanupError extends Error {
	constructor(override readonly cause: unknown) {
		super("Reset cleared the active provider. Some stored settings remain. Run reset again.")
		this.name = "ProviderSettingsResetCleanupError"
	}
}

/** A stale edit must not replace another window's saved provider state. */
export class ProviderSettingsConflictError extends Error {
	constructor() {
		super(
			"Provider settings changed in another window, or a previous write did not complete. Reload this window and try again.",
		)
		this.name = "ProviderSettingsConflictError"
	}
}

/** An ordinary save must not overwrite provider data that this window could not load. */
export class ProviderSettingsUnavailableError extends Error {
	constructor() {
		super(
			"Provider settings could not be loaded. Reload this window or select a complete provider profile before saving settings.",
		)
		this.name = "ProviderSettingsUnavailableError"
	}
}

/** These errors contain safe instructions for restoring access to provider settings. */
export function isProviderSettingsAccessError(
	error: unknown,
): error is ProviderSettingsUnavailableError | ProviderSettingsConflictError | ProviderRevisionReadError {
	return (
		error instanceof ProviderSettingsUnavailableError ||
		error instanceof ProviderSettingsConflictError ||
		error instanceof ProviderRevisionReadError
	)
}


/** Recovery permission comes from an operation, not from a caller-supplied bypass flag. */
export type ProviderSettingsMutationIntent =
	| { kind: "edit" }
	| { kind: "select"; name: string; profile: ProviderSettings; changes?: ProviderSettings }
	| { kind: "save" | "create"; name: string; profile: ProviderSettings }

type ProviderSettingsMutationOperation<T> = (
	commit: (values: ProviderSettings, name?: string) => Promise<void>,
) => Promise<T>

type PreparedProviderSettingsMutation<T> = {
	intent: ProviderSettingsMutationIntent
	operation: ProviderSettingsMutationOperation<T>
}

/** Bound read-only work that can be abandoned. Started stores must settle under their lock. */
const SECRET_READ_TIMEOUT_MS = 5_000

const withinReadDeadline = <T>(read: PromiseLike<T>, timeoutMessage: string): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(timeoutMessage)), SECRET_READ_TIMEOUT_MS)
		Promise.resolve(read)
			.then(resolve, reject)
			.finally(() => clearTimeout(timer))
	})

export const isPassThroughStateKey = (key: string) => PASS_THROUGH_STATE_KEYS.includes(key)

const globalSettingsExportSchema = globalSettingsSchema.omit({
	taskHistory: true,
	listApiConfigMeta: true,
	currentApiConfigName: true,
	// The gate is read from VS Code user settings only, so an exported copy would be read back by nothing.
	workspaceCommandListsEnabled: true,
})

export class ContextProxy {
	private readonly originalContext: vscode.ExtensionContext
	private readonly providerSettingsLock = new Mutex()
	private activeProviderSettings: ActiveProviderSettings = {}
	private activeProviderRecord: string | undefined
	private activeProviderRevision: string | undefined
	private activeProviderNamespace: string | undefined
	private canPatchProviderSettings = false

	public get isProviderSettingsAvailable(): boolean {
		return this.canPatchProviderSettings
	}

	/** Recovery needs an explicit provider. A loaded or fresh record can also accept an empty profile. */
	private canReplaceProviderSettings(values: Pick<ProviderSettings, "apiProvider">): boolean {
		return this.canPatchProviderSettings || !!values.apiProvider
	}

	/** Keep an acknowledged empty reset empty during automatic mode or history changes. */
	public canAutomaticallyRestoreProviderSettings(): boolean {
		return (
			this.canPatchProviderSettings &&
			(this.activeProviderRecord === undefined || Object.keys(this.activeProviderSettings).length > 0)
		)
	}

	private stateCache: GlobalState
	private secretCache: SecretState
	private _isInitialized = false

	constructor(context: vscode.ExtensionContext) {
		this.originalContext = context
		this.stateCache = {}
		this.secretCache = {}
		this._isInitialized = false
	}

	public get isInitialized() {
		return this._isInitialized
	}

	public initialize() {
		return this.providerSettingsLock.runExclusive(() => this.initializeState())
	}

	private async initializeState(providerLockHeld = false) {
		this.canPatchProviderSettings = false
		this.activeProviderSettings = {}
		for (const key of GLOBAL_STATE_KEYS) {
			try {
				// Revert to original assignment
				this.stateCache[key] = this.originalContext.globalState.get(key)
			} catch (error) {
				logger.error(`Error loading global ${key}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}

		// Track keys whose secret read failed: a legacy plaintext value must not
		// overwrite a secret that exists but could not be read.
		const failedSecretReads = new Set<string>()

		const promises = [
			...SECRET_STATE_KEYS.filter(
				(key) => !isActiveProviderKey(key) || LEGACY_PLAINTEXT_SECRET_KEYS.some((legacy) => key === legacy),
			).map(async (key) => {
				try {
					this.secretCache[key] = await this.originalContext.secrets.get(key)
				} catch (error) {
					failedSecretReads.add(key)
					// The logger is a no-op outside tests; a failed read now changes behavior, so keep it visible.
					console.error(
						`[ContextProxy] Error loading secret ${key}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					)
				}
			}),
			...GLOBAL_SECRET_KEYS.map(async (key) => {
				try {
					this.secretCache[key] = await this.originalContext.secrets.get(key)
				} catch (error) {
					failedSecretReads.add(key)
					console.error(
						`[ContextProxy] Error loading global secret ${key}: ${
							error instanceof Error ? error.message : String(error)
						}`,
					)
				}
			}),
		]

		await Promise.all(promises)

		let revisionReadable = true
		try {
			const reservation = await readProviderRevision(this.originalContext)
			this.activeProviderRevision = reservation?.revision
			this.activeProviderNamespace = reservation?.namespace
			revisionReadable = reservation === undefined || reservation.revision !== undefined
		} catch (error) {
			revisionReadable = false
			if (error instanceof ProviderRevisionReadError && error.namespace)
				this.activeProviderNamespace = error.namespace
		}

		// Migration: Move keys that are now secrets out of legacy plaintext global state
		await this.migrateLegacyPlaintextSecrets(failedSecretReads, providerLockHeld)

		// Migration: Check for old nested image generation settings and migrate them
		await this.migrateImageGenerationSettings()

		// Migration: Downgrade legacy Roo Code Router state before generic sanitization.
		await this.migrateLegacyRooApiProvider()

		// Migration: Sanitize invalid/removed API providers
		await this.migrateInvalidApiProvider()

		// Migration: Move legacy customCondensingPrompt to customSupportPrompts
		await this.migrateLegacyCondensingPrompt()

		// Migration: Clear old default condensing prompt so users get the improved v2 default
		await this.migrateOldDefaultCondensingPrompt()

		const loadedActive = await loadActiveProviderSettings(
			this.originalContext.secrets,
			this.stateCache.currentApiConfigName,
			getActiveProviderSecretKey(this.activeProviderNamespace),
		)
		const active =
			!revisionReadable ||
			(this.activeProviderRevision !== undefined &&
				(loadedActive.status !== "loaded" || loadedActive.revision !== this.activeProviderRevision))
				? { status: "unreadable" as const, record: loadedActive.record }
				: loadedActive

		this.activeProviderSettings = active.status === "loaded" ? active.values : {}
		this.canPatchProviderSettings =
			active.status === "loaded" ||
			(active.status === "missing" && (await canInitializeEmptyProviderSettings(this.originalContext.secrets)))
		this.activeProviderRecord = active.record
		if (active.status === "invalid" || active.status === "unreadable") {
			console.error(`[ContextProxy] Provider settings are ${active.status}; credentials were not loaded`)
		}
		this._isInitialized = true
	}

	/**
	 * Back up legacy plaintext keys without guessing their destination.
	 * Clear a recovery copy only when a complete authoritative MiMo profile
	 * contains the same key. Failed reads or writes preserve the plaintext.
	 * ProviderSecretGate models retention and the ban on orphan-key binding.
	 */
	private async migrateLegacyPlaintextSecrets(failedSecretReads: ReadonlySet<string>, providerLockHeld = false) {
		for (const key of LEGACY_PLAINTEXT_SECRET_KEYS) {
			if (failedSecretReads.has(key)) {
				console.info("[ContextProxy] Legacy MiMo recovery data retained: secret read failed")
				continue
			}
			try {
				const migrate = async () => {
					const plaintextValue = this.originalContext.globalState.get<unknown>(key)
					if (typeof plaintextValue !== "string" || !plaintextValue) return
					// Read the backup before checking profile authority.
					const existing = await this.originalContext.secrets.get(key)
					if (!existing) {
						await this.originalContext.secrets.store(key, plaintextValue)
					}
					const reservation = await readProviderRevision(this.originalContext)
					const active = await loadActiveProviderSettings(
						this.originalContext.secrets,
						this.stateCache.currentApiConfigName,
						getActiveProviderSecretKey(reservation?.namespace),
					)
					if (
						active.status === "loaded" &&
						(reservation === undefined ||
							(reservation.revision !== undefined && active.revision === reservation.revision)) &&
						active.values.apiProvider === providerIdentifiers.mimo &&
						active.values[key] === plaintextValue &&
						this.originalContext.globalState.get(key) === plaintextValue
					) {
						await this.originalContext.globalState.update(key, undefined)
						console.info("[ContextProxy] Legacy MiMo recovery cleanup completed")
					} else {
						console.info(
							"[ContextProxy] Legacy MiMo recovery data retained: no matching authoritative profile",
						)
					}
				}
				if (providerLockHeld) await migrate()
				else {
					const plaintext = this.originalContext.globalState.get<unknown>(key)
					if (typeof plaintext !== "string" || !plaintext) continue
					await withProviderSettingsLock(this.originalContext, migrate)
				}
			} catch (error) {
				console.error(
					`[ContextProxy] Legacy plaintext secret migration failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}
	}

	/**
	 * Migrates the legacy customCondensingPrompt to the new customSupportPrompts structure
	 * and removes the legacy field.
	 *
	 * Note: Only true customizations are migrated. If the legacy prompt equals the default,
	 * we skip the migration to avoid pinning users to an old default if the default changes.
	 */
	private async migrateLegacyCondensingPrompt() {
		try {
			const legacyPrompt = this.originalContext.globalState.get<string>("customCondensingPrompt")
			if (legacyPrompt) {
				const currentSupportPrompts =
					this.originalContext.globalState.get<Record<string, string>>("customSupportPrompts") || {}

				// Only migrate if:
				// 1. The new location doesn't already have a value
				// 2. The legacy prompt is a true customization (not equal to the default)
				// This prevents pinning users to an old default if the default prompt changes.
				const isCustomized = legacyPrompt.trim() !== supportPrompt.default.CONDENSE.trim()
				if (!currentSupportPrompts.CONDENSE && isCustomized) {
					logger.info("Migrating customized legacy customCondensingPrompt to customSupportPrompts")
					const updatedPrompts = { ...currentSupportPrompts, CONDENSE: legacyPrompt }
					await this.originalContext.globalState.update("customSupportPrompts", updatedPrompts)
					this.stateCache.customSupportPrompts = updatedPrompts
				} else if (!isCustomized) {
					logger.info("Skipping migration: legacy customCondensingPrompt equals the default prompt")
				}

				// Always remove the legacy field
				await this.originalContext.globalState.update("customCondensingPrompt", undefined)
				this.stateCache.customCondensingPrompt = undefined
			}
		} catch (error) {
			logger.error(
				`Error during customCondensingPrompt migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Clears the old v1 default condensing prompt from customSupportPrompts.CONDENSE if present.
	 *
	 * Before PR #10873 "Intelligent Context Condensation v2", the default condensing prompt was
	 * a simpler 6-section format. Users who had this old default saved in their settings would
	 * be stuck with it instead of getting the improved v2 default (which includes analysis tags,
	 * error tracking, all user messages, and better task continuity).
	 *
	 * This migration uses fingerprinting to detect the old v1 default - checking for key
	 * identifying phrases unique to v1 and absence of v2-specific features. This is more
	 * lenient than exact matching and handles whitespace variations.
	 */
	private async migrateOldDefaultCondensingPrompt() {
		try {
			const currentSupportPrompts =
				this.originalContext.globalState.get<Record<string, string>>("customSupportPrompts") || {}

			const savedCondensePrompt = currentSupportPrompts.CONDENSE

			if (savedCondensePrompt && this.isOldV1DefaultCondensePrompt(savedCondensePrompt)) {
				logger.info(
					"Clearing old v1 default condensing prompt from customSupportPrompts.CONDENSE - user will now get the improved v2 default",
				)

				// Remove the CONDENSE key from customSupportPrompts
				const { CONDENSE: _, ...remainingPrompts } = currentSupportPrompts
				const updatedPrompts = Object.keys(remainingPrompts).length > 0 ? remainingPrompts : undefined

				await this.originalContext.globalState.update("customSupportPrompts", updatedPrompts)
				this.stateCache.customSupportPrompts = updatedPrompts
			}
		} catch (error) {
			logger.error(
				`Error during old default condensing prompt migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Detects if a prompt is the old v1 default condensing prompt using fingerprinting.
	 * This is more lenient than exact matching - it checks for key identifying phrases
	 * unique to v1 and absence of v2-specific features.
	 *
	 * V1 characteristics:
	 * - Exactly 6 numbered sections (1-6)
	 * - Contains specific section headers like "Previous Conversation", "Current Work", etc.
	 * - Does NOT contain v2-specific features like "<analysis>", "SYSTEM OPERATION", etc.
	 */
	private isOldV1DefaultCondensePrompt(prompt: string): boolean {
		// Key phrases unique to the v1 default (must ALL be present)
		const v1RequiredPhrases = [
			"Your task is to create a detailed summary of the conversation so far",
			"1. Previous Conversation:",
			"2. Current Work:",
			"3. Key Technical Concepts:",
			"4. Relevant Files and Code:",
			"5. Problem Solving:",
			"6. Pending Tasks and Next Steps:",
			"Output only the summary of the conversation so far",
		]

		// V2-specific features (if ANY are present, this is NOT v1 default)
		const v2Features = [
			"<analysis>",
			"SYSTEM OPERATION",
			"Errors and fixes",
			"All user messages",
			"7.", // v2 has more than 6 sections
			"8.",
			"9.",
		]

		// Check that all v1 required phrases are present
		const hasAllV1Phrases = v1RequiredPhrases.every((phrase) => prompt.toLowerCase().includes(phrase.toLowerCase()))

		// Check that no v2 features are present
		const hasNoV2Features = v2Features.every((feature) => !prompt.toLowerCase().includes(feature.toLowerCase()))

		return hasAllV1Phrases && hasNoV2Features
	}

	/**
	 * Migrates legacy Roo Code Router selections into a setup-needed state.
	 */
	private async migrateLegacyRooApiProvider() {
		try {
			const { config: migratedState, migrated } = downgradeLegacyRooConfig(
				this.stateCache as Record<string, unknown>,
			)

			if (!migrated) {
				return
			}

			logger.info("[ContextProxy] Migrating legacy Roo Code Router state to setup-needed fallback")
			this.stateCache = migratedState as GlobalState
			await Promise.all([
				this.originalContext.globalState.update("apiProvider", undefined),
				this.originalContext.globalState.update("apiModelId", undefined),
				this.originalContext.globalState.update("rooApiKey", undefined),
			])
		} catch (error) {
			logger.error(
				`Error during Roo Code Router migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Migrates unknown apiProvider values by clearing them from storage.
	 * Retired providers are preserved so users can keep historical configuration.
	 */
	private async migrateInvalidApiProvider() {
		try {
			const apiProvider = this.stateCache.apiProvider
			const isKnownProvider =
				typeof apiProvider === "string" && (isProviderName(apiProvider) || isRetiredProvider(apiProvider))

			if (apiProvider !== undefined && !isKnownProvider) {
				logger.info(`[ContextProxy] Found invalid provider "${apiProvider}" in storage - clearing it`)
				// Clear the invalid provider from both cache and storage
				this.stateCache.apiProvider = undefined
				await this.originalContext.globalState.update("apiProvider", undefined)
			}
		} catch (error) {
			logger.error(
				`Error during invalid API provider migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	/**
	 * Migrates old nested openRouterImageGenerationSettings to the new flattened structure
	 */
	private async migrateImageGenerationSettings() {
		try {
			// Check if there's an old nested structure
			const oldNestedSettings = this.originalContext.globalState.get<any>("openRouterImageGenerationSettings")

			if (oldNestedSettings && typeof oldNestedSettings === "object") {
				logger.info("Migrating old nested image generation settings to flattened structure")

				// Migrate the API key if it exists and we don't already have one
				if (oldNestedSettings.openRouterApiKey && !this.secretCache.openRouterImageApiKey) {
					await this.originalContext.secrets.store(
						"openRouterImageApiKey",
						oldNestedSettings.openRouterApiKey,
					)
					this.secretCache.openRouterImageApiKey = oldNestedSettings.openRouterApiKey
					logger.info("Migrated openRouterImageApiKey to secrets")
				}

				// Migrate the selected model if it exists and we don't already have one
				if (oldNestedSettings.selectedModel && !this.stateCache.openRouterImageGenerationSelectedModel) {
					await this.originalContext.globalState.update(
						"openRouterImageGenerationSelectedModel",
						oldNestedSettings.selectedModel,
					)
					this.stateCache.openRouterImageGenerationSelectedModel = oldNestedSettings.selectedModel
					logger.info("Migrated openRouterImageGenerationSelectedModel to global state")
				}

				// Clean up the old nested structure
				await this.originalContext.globalState.update("openRouterImageGenerationSettings", undefined)
				logger.info("Removed old nested openRouterImageGenerationSettings")
			}
		} catch (error) {
			logger.error(
				`Error during image generation settings migration: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}

	public get extensionUri() {
		return this.originalContext.extensionUri
	}

	public get extensionPath() {
		return this.originalContext.extensionPath
	}

	public get globalStorageUri() {
		return this.originalContext.globalStorageUri
	}

	public get logUri() {
		return this.originalContext.logUri
	}

	public get extension() {
		return this.originalContext.extension
	}

	public get extensionMode() {
		return this.originalContext.extensionMode
	}

	/**
	 * ExtensionContext.globalState
	 * https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.globalState
	 */

	getGlobalState<K extends GlobalStateKey>(key: K): GlobalState[K]
	getGlobalState<K extends GlobalStateKey>(key: K, defaultValue: GlobalState[K]): GlobalState[K]
	getGlobalState<K extends GlobalStateKey>(key: K, defaultValue?: GlobalState[K]): GlobalState[K] {
		if (isActiveProviderKey(key)) {
			const value = structuredClone(this.activeProviderSettings[key]) as GlobalState[K]
			return value !== undefined ? value : defaultValue
		}

		if (isPassThroughStateKey(key)) {
			const value = this.originalContext.globalState.get<GlobalState[K]>(key)
			return value === undefined || value === null ? defaultValue : value
		}

		const value = this.stateCache[key]
		return value !== undefined ? value : defaultValue
	}

	/**
	 * The write that last set each cached key, so a failed write only corrects the cache while it is still the latest:
	 * a newer write of the key has its own outcome, and an older failure must not replace its value.
	 */
	private readonly stateWriteOwner = new Map<string, object>()
	private readonly secretWriteOwner = new Map<string, object>()
	/** How many writes of each secret were started. Unlike the owners, it is not cleared when a write is over. */
	private readonly secretWriteCount = new Map<string, number>()

	updateGlobalState<K extends GlobalStateKey>(key: K, value: GlobalState[K]) {
		if (isActiveProviderKey(key)) return this.commitProviderSettings({ [key]: value })

		if (isPassThroughStateKey(key)) {
			return this.originalContext.globalState.update(key, value)
		}

		// The cache is updated first, so a read right after the call sees the value. If the store rejects, the cache is
		// read back from the Memento (`globalState.get`) so that it shows what the Memento holds. This is best effort: a
		// Memento can keep the attempted value in memory after a rejected update, in which case the cache and the
		// Memento agree and only the durable copy, which cannot be read, may differ until the key is written again.
		// The entry of the key is removed when the write is over (if it is still the latest), so the map only holds the
		// writes that are in flight. An update that throws at once is turned into a rejection, so it is handled the same.
		const owner = {}
		this.stateWriteOwner.set(key, owner)
		this.stateCache[key] = value
		const release = () => {
			if (this.stateWriteOwner.get(key) === owner) this.stateWriteOwner.delete(key)
		}
		return (async () => this.originalContext.globalState.update(key, value))().then(release, (error: unknown) => {
			try {
				if (this.stateWriteOwner.get(key) === owner) {
					this.stateCache[key] = this.originalContext.globalState.get<GlobalState[K]>(key)
				}
			} finally {
				release()
			}
			throw error
		})
	}

	private getAllGlobalState(): GlobalState {
		return Object.fromEntries(GLOBAL_STATE_KEYS.map((key) => [key, this.getGlobalState(key)]))
	}

	/**
	 * ExtensionContext.secrets
	 * https://code.visualstudio.com/api/references/vscode-api#ExtensionContext.secrets
	 */

	getSecret(key: SecretStateKey) {
		if (isActiveProviderKey(key)) return this.activeProviderSettings[key]
		return this.secretCache[key]
	}

	storeSecret(key: SecretStateKey, value?: string) {
		if (isActiveProviderKey(key)) return this.commitProviderSettings({ [key]: value })
		// Update cache.
		const owner = {}
		this.secretWriteOwner.set(key, owner)
		this.secretWriteCount.set(key, (this.secretWriteCount.get(key) ?? 0) + 1)
		this.secretCache[key] = value

		// Write directly to context. If the write rejects, the cache is read back from the secret storage while this
		// write is still the latest of the key; if that fails too, the value that was never stored is dropped from the
		// cache (it stays empty until the next write, `refreshSecrets` or a restart) rather than being served.
		// The entry of the key is removed when the write and its read-back are over (if it is still the latest). A store
		// that throws at once is turned into a rejection, so it is handled the same.
		const release = () => {
			if (this.secretWriteOwner.get(key) === owner) this.secretWriteOwner.delete(key)
		}
		const stored = (async () =>
			value === undefined
				? this.originalContext.secrets.delete(key)
				: this.originalContext.secrets.store(key, value))()
		return stored.then(release, async (error: unknown) => {
			try {
				if (this.secretWriteOwner.get(key) === owner) {
					try {
						const readBack = await withinReadDeadline(
							this.originalContext.secrets.get(key),
							`Reading back ${key} did not finish in ${SECRET_READ_TIMEOUT_MS / 1000} seconds`,
						)
						if (this.secretWriteOwner.get(key) === owner) this.secretCache[key] = readBack
					} catch (readError) {
						logger.error(
							`Error reading back secret ${key}: ${readError instanceof Error ? readError.message : String(readError)}`,
						)
						if (this.secretWriteOwner.get(key) === owner) this.secretCache[key] = undefined
					}
				}
			} finally {
				release()
			}
			throw error
		})
	}

	/**
	 * Loads one secret into the cache. A write of the key that started while the secret was being read has its own
	 * outcome, even if it is already over, so the (older) value that was read is dropped. Otherwise the load takes over the key from a write that is
	 * still pending, so that a failure of that write cannot replace what was just loaded.
	 */
	private async refreshSecret(key: SecretStateKey) {
		const writes = this.secretWriteCount.get(key)
		const value = await this.originalContext.secrets.get(key)
		if (this.secretWriteCount.get(key) !== writes) return
		this.secretWriteOwner.delete(key)
		this.secretCache[key] = value
	}

	/**
	 * Refresh secrets from storage and update cache
	 * This is useful when you need to ensure the cache has the latest values
	 */
	async refreshSecrets(): Promise<void> {
		// Provider fields belong to this window's complete snapshot. A key-only refresh
		// could import another window's key without its destination.
		const promises = [
			...SECRET_STATE_KEYS.filter((key) => !isActiveProviderKey(key)).map(async (key) => {
				try {
					await this.refreshSecret(key)
				} catch (error) {
					logger.error(
						`Error refreshing secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}),
			...GLOBAL_SECRET_KEYS.map(async (key) => {
				try {
					await this.refreshSecret(key)
				} catch (error) {
					logger.error(
						`Error refreshing global secret ${key}: ${error instanceof Error ? error.message : String(error)}`,
					)
				}
			}),
		]
		await Promise.all(promises)
	}

	private getAllSecretState(): SecretState {
		return Object.fromEntries([
			...SECRET_STATE_KEYS.map((key) => [key, this.getSecret(key as SecretStateKey)]),
			...GLOBAL_SECRET_KEYS.map((key) => [key, this.getSecret(key as SecretStateKey)]),
		])
	}

	/**
	 * GlobalSettings
	 */

	public getGlobalSettings(): GlobalSettings {
		const values = this.getValues()

		try {
			return globalSettingsSchema.parse(values)
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({ schemaName: "GlobalSettings", error })
			}

			return GLOBAL_SETTINGS_KEYS.reduce((acc, key) => ({ ...acc, [key]: values[key] }), {} as GlobalSettings)
		}
	}

	/**
	 * ProviderSettings
	 */

	public getProviderSettings(): ProviderSettings {
		const values = this.getValues()

		// Sanitize invalid/removed apiProvider values before parsing
		// This handles cases where a user had a provider selected that was later removed
		// from the extension (e.g., "glama"). We sanitize here to avoid repeated
		// schema validation errors that can cause infinite loops in telemetry.
		const sanitizedValues = this.sanitizeProviderValues(values)

		try {
			return providerSettingsSchema.parse(sanitizedValues)
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({ schemaName: "ProviderSettings", error })
			}

			return PROVIDER_SETTINGS_KEYS.reduce(
				(acc, key) => ({ ...acc, [key]: sanitizedValues[key] }),
				{} as ProviderSettings,
			)
		}
	}

	/**
	 * Sanitizes provider values by resetting unknown apiProvider values.
	 * Active and retired providers are preserved.
	 */
	private sanitizeProviderValues(values: RooCodeSettings): RooCodeSettings {
		const { config: rooSanitizedValues } = downgradeLegacyRooConfig(values as Record<string, unknown>)
		let sanitizedValues = rooSanitizedValues as RooCodeSettings

		// Remove legacy Claude Code CLI wrapper keys that may still exist in global state.
		// These keys were used by a removed local CLI runner and are no longer part of ProviderSettings.
		const legacyKeys = ["claudeCodePath", "claudeCodeMaxOutputTokens"] as const

		for (const key of legacyKeys) {
			if (key in sanitizedValues) {
				const copy = { ...sanitizedValues } as Record<string, unknown>
				delete copy[key as string]
				sanitizedValues = copy as RooCodeSettings
			}
		}

		const isKnownProvider =
			typeof sanitizedValues.apiProvider === "string" &&
			(isProviderName(sanitizedValues.apiProvider) || isRetiredProvider(sanitizedValues.apiProvider))

		if (sanitizedValues.apiProvider !== undefined && !isKnownProvider) {
			logger.info(
				`[ContextProxy] Sanitizing invalid provider "${sanitizedValues.apiProvider}" - resetting to undefined`,
			)
			// Return a new values object without the invalid apiProvider
			const { apiProvider: _apiProvider, ...restValues } = sanitizedValues
			return restValues as RooCodeSettings
		}
		return sanitizedValues
	}

	/** Serialize supporting writes with cleanup; hold the active fence only for the commit.
	 * The callback must use commit for active settings and await every storage write.
	 * Preparation reads the target only. Keep storage writes in the operation callback.
	 * This fence covers only windows that share the same storage directory.
	 */
	public withProviderSettingsMutation<T>(
		operation:
			ProviderSettingsMutationOperation<T> | { prepare: () => Promise<PreparedProviderSettingsMutation<T>> },
		intent: ProviderSettingsMutationIntent = { kind: "edit" },
	): Promise<T> {
		return this.providerSettingsLock.runExclusive(() =>
			withProviderOperationLock(this.originalContext, async () => {
				await this.assertProviderSettingsFresh()
				const resolveMutation = async () => {
					const mutation = typeof operation === "function" ? { intent, operation } : await operation.prepare()
					await this.assertProviderMutationAllowed(mutation.intent)
					return mutation
				}
				const mutation = await withinReadDeadline(
					resolveMutation(),
					`Provider profile lookup did not finish in ${SECRET_READ_TIMEOUT_MS / 1000} seconds. Reload this window and try again.`,
				)
				await this.assertProviderSettingsFresh()
				const run = mutation.operation
				let open = true
				let pending: Promise<void> | undefined
				try {
					const result = await run((values, name) => {
						if (!open || pending) throw new Error("The provider mutation commit is no longer available.")
						const replacement = pickActiveProviderValues(values)
						if (name !== undefined) replacement.currentApiConfigName = name
						pending = withProviderSettingsLock(this.originalContext, () =>
							this.commitProviderSettingsUnlocked(replacement, true),
						)
						return pending
					})
					open = false
					if (pending) await pending
					return result
				} finally {
					open = false
					// Keep the fence until storage settles without hiding a callback error.
					if (pending) await Promise.allSettled([pending])
				}
			}),
		)
	}

	/** Preflight only. The mutation must still check freshness under its own fences. */
	public checkProviderSettingsFreshness(): Promise<void> {
		return this.providerSettingsLock.runExclusive(() =>
			withProviderSettingsLock(this.originalContext, async () => {
				await this.assertProviderSettingsFresh()
			}),
		)
	}

	private async assertProviderMutationAllowed(intent: ProviderSettingsMutationIntent): Promise<void> {
		if (intent.kind === "create") {
			if (
				!intent.profile.apiProvider ||
				!(await isNewProviderProfileName(this.originalContext.secrets, intent.name))
			) {
				throw new Error(`Provider profile '${intent.name}' could not be loaded`)
			}
			return
		}
		if (this.canPatchProviderSettings) return
		if (intent.kind === "select") {
			if (
				Object.entries(intent.changes ?? {}).some(
					([key, value]) =>
						key !== "currentApiConfigName" &&
						!deepEqual(value, intent.profile[key as keyof ProviderSettings]),
				)
			) {
				throw new Error(`Provider profile '${intent.name}' could not be loaded without changing recovery data`)
			}
			if (intent.profile.apiProvider) return
		}
		if (
			intent.kind === "save" &&
			intent.profile.apiProvider &&
			(await isNewOrEmptyProviderProfileName(this.originalContext.secrets, intent.name))
		)
			return
		throw new ProviderSettingsUnavailableError()
	}

	/** Import keeps saved copies even when its selected profile cannot repair unavailable active data. */
	public async selectImportedProviderSettings(profile: ProviderSettings, name: string): Promise<boolean> {
		if (!this.canReplaceProviderSettings(profile)) return false
		await this.withProviderSettingsMutation((commit) => commit(profile, name), { kind: "select", name, profile })
		return true
	}

	private async assertProviderSettingsFresh() {
		const reservation = await readProviderRevision(this.originalContext)
		if (
			reservation?.revision !== this.activeProviderRevision ||
			reservation?.namespace !== this.activeProviderNamespace
		)
			throw new ProviderSettingsConflictError()
		const key = getActiveProviderSecretKey(this.activeProviderNamespace)
		if (key !== null) {
			const stored = await this.originalContext.secrets.get(key)
			if (stored !== this.activeProviderRecord) throw new ProviderSettingsConflictError()
		}
		if (reservation !== undefined && reservation.revision === undefined) this.canPatchProviderSettings = false
	}

	/** Serialize one window's edits and publish a whole snapshot after storage acknowledges it. */
	private commitProviderSettings(values: ActiveProviderSettings) {
		const patch = pickActiveProviderValues(values)
		return this.providerSettingsLock.runExclusive(() =>
			withProviderSettingsLock(this.originalContext, () => this.commitProviderSettingsUnlocked(patch, false)),
		)
	}

	private async commitProviderSettingsUnlocked(patch: ActiveProviderSettings, replace: boolean) {
		if (replace ? !this.canReplaceProviderSettings(patch) : !this.canPatchProviderSettings) {
			throw new ProviderSettingsUnavailableError()
		}
		await this.assertProviderSettingsFresh()
		if (replace ? !this.canReplaceProviderSettings(patch) : !this.canPatchProviderSettings) {
			throw new ProviderSettingsUnavailableError()
		}
		// A name-only patch cannot turn a queued edit into a profile switch.
		if (
			!replace &&
			Object.keys(patch).length === 1 &&
			patch.currentApiConfigName !== undefined &&
			this.activeProviderSettings.currentApiConfigName !== undefined &&
			patch.currentApiConfigName !== this.activeProviderSettings.currentApiConfigName
		)
			throw new ProviderSettingsConflictError()

		const candidate: ActiveProviderSettings = replace
			? {
					...(this.activeProviderSettings.currentApiConfigName === undefined
						? {}
						: { currentApiConfigName: this.activeProviderSettings.currentApiConfigName }),
					...patch,
				}
			: { ...this.activeProviderSettings, ...patch }
		const next = parseActiveProviderValues(candidate)
		assertProviderProfileBound(next)
		const revision = randomUUID()
		const record = JSON.stringify({ version: 1, revision, values: next })
		this.activeProviderNamespace = await this.reserveAndStoreProviderRecord(revision, record)
		this.activeProviderRevision = revision
		this.activeProviderSettings = next
		this.activeProviderRecord = record
		this.canPatchProviderSettings = true
		await this.migrateLegacyPlaintextSecrets(new Set<string>(), true)
	}

	private async reserveAndStoreProviderRecord(revision: string, record: string, reset = false): Promise<string> {
		let namespace = this.activeProviderNamespace
		if (reset) {
			try {
				namespace = (await readProviderRevision(this.originalContext))?.namespace ?? namespace
			} catch (error) {
				if (
					!(error instanceof ProviderRevisionReadError) ||
					error.reason !== "invalid" ||
					error.source === "namespace"
				)
					throw error
				namespace = error.namespace ?? namespace
				// Invalid content can be reset; failed I/O must not replace an unknown domain.
			}
		}
		namespace ??= randomUUID()
		await reserveProviderRevision(this.originalContext, revision, namespace)
		const key = getActiveProviderSecretKey(namespace)
		await this.originalContext.secrets.store(key, record)
		return namespace
	}

	/**
	 * RooCodeSettings
	 */

	public async setValue<K extends RooCodeSettingsKey>(key: K, value: RooCodeSettings[K]) {
		return isSecretStateKey(key)
			? this.storeSecret(key as SecretStateKey, value as string)
			: this.updateGlobalState(key as GlobalStateKey, value)
	}

	public getValue<K extends RooCodeSettingsKey>(key: K): RooCodeSettings[K] {
		return isSecretStateKey(key)
			? (this.getSecret(key as SecretStateKey) as RooCodeSettings[K])
			: (this.getGlobalState(key as GlobalStateKey) as RooCodeSettings[K])
	}

	public getValues(): RooCodeSettings {
		const globalState = this.getAllGlobalState()
		const secretState = this.getAllSecretState()

		// Simply merge all states - no nested secrets to handle
		return { ...globalState, ...secretState }
	}

	/**
	 * Provider fields share one atomic record. Other settings remain independent writes.
	 * All writes settle before rejection; SettingsWriteError reports the stored and failed keys.
	 * A failed provider write retains the last complete local snapshot. Other failed writes
	 * use the per-key read-back rules in updateGlobalState and storeSecret.
	 */

	public async setValues(values: RooCodeSettings) {
		const entries = Object.entries(values) as [RooCodeSettingsKey, unknown][]
		const providerEntries = entries.filter(([key]) => isActiveProviderKey(key))
		const providerWrite = providerEntries.length
			? this.commitProviderSettings(pickActiveProviderValues(Object.fromEntries(providerEntries)))
			: Promise.resolve()
		const results = await Promise.allSettled(
			entries.map(([key, value]) =>
				isActiveProviderKey(key) ? providerWrite : this.setValue(key, value as RooCodeSettings[typeof key]),
			),
		)
		const committed: string[] = []
		const failed: string[] = []
		let cause: unknown
		for (const [index, [key]] of entries.entries()) {
			const result = results[index]
			if (result.status === "fulfilled") committed.push(key)
			else {
				if (failed.length === 0) cause = result.reason
				failed.push(key)
			}
		}
		if (failed.length) throw new SettingsWriteError(committed, failed, cause)
	}

	/**
	 * Import / Export
	 */

	public async export(): Promise<GlobalSettings | undefined> {
		try {
			const globalSettings = globalSettingsExportSchema.parse(this.getValues())

			// Exports should only contain global settings, so this skips project custom modes (those exist in the .roomode folder)
			globalSettings.customModes = globalSettings.customModes?.filter((mode) => mode.source === "global")

			return Object.fromEntries(Object.entries(globalSettings).filter(([_, value]) => value !== undefined))
		} catch (error) {
			if (error instanceof ZodError) {
				TelemetryService.instance.captureSchemaValidationError({ schemaName: "GlobalSettings", error })
			}

			return undefined
		}
	}

	/**
	 * Resets all global state, secrets, and in-memory caches.
	 * This clears all data from both the in-memory caches and the VSCode storage.
	 * @returns A promise that resolves when all reset operations are complete
	 */
	public resetAllState() {
		return this.providerSettingsLock.runExclusive(async () => {
			await withProviderSettingsLock(this.originalContext, () => this.resetState(), { waitForStaleLock: true })
			try {
				await withProviderOperationLock(this.originalContext, () => this.cleanupResetState(), {
					waitForStaleLock: true,
				})
			} catch (error) {
				if (error instanceof ProviderSettingsResetCleanupError) throw error
				throw new ProviderSettingsResetCleanupError(error)
			}
		})
	}

	private async resetState() {
		// Commit the tombstone before deleting recovery data. If storage rejects,
		// prior record bytes and recovery copies remain, but the advanced revision can require explicit recovery.
		const revision = randomUUID()
		const record = JSON.stringify({ version: 1, revision, values: {} })
		this.activeProviderNamespace = await this.reserveAndStoreProviderRecord(revision, record, true)
		this.activeProviderRevision = revision
		this.activeProviderSettings = {}
		this.activeProviderRecord = record
		this.canPatchProviderSettings = true
	}

	private async cleanupResetState() {
		this.stateCache = {}
		this.secretCache = {}

		const legacyActiveRecord =
			getActiveProviderSecretKey(this.activeProviderNamespace) === ACTIVE_PROVIDER_SECRET_KEY
				? []
				: [this.originalContext.secrets.delete(ACTIVE_PROVIDER_SECRET_KEY)]
		const results = await Promise.allSettled([
			...legacyActiveRecord,
			...GLOBAL_STATE_KEYS.map((key) => this.originalContext.globalState.update(key, undefined)),
			// A legacy plaintext copy is no longer a global state key, so reset must clear it explicitly.
			...LEGACY_PLAINTEXT_SECRET_KEYS.map((key) => this.originalContext.globalState.update(key, undefined)),
			...SECRET_STATE_KEYS.map((key) => this.originalContext.secrets.delete(key)),
			...GLOBAL_SECRET_KEYS.map((key) => this.originalContext.secrets.delete(key)),
		])

		const failed = results.find((result) => result.status === "rejected")
		if (failed?.status === "rejected") throw new ProviderSettingsResetCleanupError(failed.reason)

		await this.initializeState(true)
	}

	private static _instance: ContextProxy | null = null

	static get instance() {
		if (!this._instance) {
			throw new Error("ContextProxy not initialized")
		}

		return this._instance
	}

	static async getInstance(context: vscode.ExtensionContext) {
		if (this._instance) {
			return this._instance
		}

		this._instance = new ContextProxy(context)
		await this._instance.initialize()

		return this._instance
	}
}
