import { z, ZodError } from "zod";
import deepEqual from "fast-deep-equal";
import { providerSettingsWithIdSchema, discriminatedProviderSettingsWithIdSchema, isSecretStateKey, DEFAULT_CONSECUTIVE_MISTAKE_LIMIT, DEFAULT_TOOL_REPETITION_SOFT_LIMIT, getModelId, isProviderName, isRetiredProvider, } from "@roo-code/types";
import { TelemetryService } from "@roo-code/telemetry";
import { modes } from "../../shared/modes";
import { buildApiHandler } from "../../api";
import { disposeApiHandler } from "../../api/dispose-api-handler";
import { downgradeLegacyRooConfig } from "./routerRemoval";
const MODEL_MIGRATIONS = {};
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
});
export class ProviderSettingsManager {
    onImport;
    static SCOPE_PREFIX = "roo_cline_config_";
    defaultConfigId = this.generateId();
    defaultModeApiConfigs = Object.fromEntries(modes.map((mode) => [mode.slug, this.defaultConfigId]));
    defaultProviderProfiles = {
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
    };
    context;
    constructor(context, onImport) {
        this.onImport = onImport;
        this.context = context;
        // TODO: We really shouldn't have async methods in the constructor.
        this.initialize().catch(console.error);
    }
    generateId() {
        return Math.random().toString(36).substring(2, 15);
    }
    // Synchronize readConfig/writeConfig operations to avoid data loss.
    _lock = Promise.resolve();
    lock(cb) {
        const next = this._lock.then(cb);
        this._lock = next.catch(() => { });
        return next;
    }
    /**
     * Initialize config if it doesn't exist and run migrations.
     */
    async initialize() {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                if (!providerProfiles) {
                    await this.store(this.defaultProviderProfiles);
                    return;
                }
                let isDirty = false;
                // Migrate existing installs to have per-mode API config map
                if (!providerProfiles.modeApiConfigs) {
                    // Use the currently selected config for all modes initially
                    const currentName = providerProfiles.currentApiConfigName;
                    const seedId = providerProfiles.apiConfigs[currentName]?.id ??
                        Object.values(providerProfiles.apiConfigs)[0]?.id ??
                        this.defaultConfigId;
                    providerProfiles.modeApiConfigs = Object.fromEntries(modes.map((m) => [m.slug, seedId]));
                    isDirty = true;
                }
                // Apply model migrations for all providers
                if (this.applyModelMigrations(providerProfiles)) {
                    isDirty = true;
                }
                // Ensure all configs have IDs.
                for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                    if (!apiConfig.id) {
                        apiConfig.id = this.generateId();
                        isDirty = true;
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
                    }; // Initialize with default values
                    isDirty = true;
                }
                if (!providerProfiles.migrations.routerProviderMigrated) {
                    if (this.migrateLegacyRooProviderProfiles(providerProfiles)) {
                        isDirty = true;
                    }
                    providerProfiles.migrations.routerProviderMigrated = true;
                    isDirty = true;
                }
                if (!providerProfiles.migrations.rateLimitSecondsMigrated) {
                    await this.migrateRateLimitSeconds(providerProfiles);
                    providerProfiles.migrations.rateLimitSecondsMigrated = true;
                    isDirty = true;
                }
                if (!providerProfiles.migrations.openAiHeadersMigrated) {
                    await this.migrateOpenAiHeaders(providerProfiles);
                    providerProfiles.migrations.openAiHeadersMigrated = true;
                    isDirty = true;
                }
                if (!providerProfiles.migrations.consecutiveMistakeLimitMigrated) {
                    await this.migrateConsecutiveMistakeLimit(providerProfiles);
                    providerProfiles.migrations.consecutiveMistakeLimitMigrated = true;
                    isDirty = true;
                }
                if (!providerProfiles.migrations.toolRepetitionLimitsMigrated) {
                    // Partial defaults are safe to persist; the flag stays unset so the migration retries.
                    const migrated = await this.migrateToolRepetitionLimits(providerProfiles);
                    if (migrated) {
                        providerProfiles.migrations.toolRepetitionLimitsMigrated = true;
                    }
                    isDirty = true;
                }
                if (!providerProfiles.migrations.todoListEnabledMigrated) {
                    await this.migrateTodoListEnabled(providerProfiles);
                    providerProfiles.migrations.todoListEnabledMigrated = true;
                    isDirty = true;
                }
                if (!providerProfiles.migrations.claudeCodeLegacySettingsMigrated) {
                    // These keys were used by the removed local Claude Code CLI wrapper.
                    for (const apiConfig of Object.values(providerProfiles.apiConfigs)) {
                        // Cast to string for comparison since "claude-code" is no longer a valid ProviderName
                        if (apiConfig.apiProvider !== "claude-code")
                            continue;
                        const config = apiConfig;
                        if ("claudeCodePath" in config) {
                            delete config.claudeCodePath;
                            isDirty = true;
                        }
                        if ("claudeCodeMaxOutputTokens" in config) {
                            delete config.claudeCodeMaxOutputTokens;
                            isDirty = true;
                        }
                    }
                    providerProfiles.migrations.claudeCodeLegacySettingsMigrated = true;
                    isDirty = true;
                }
                if (isDirty) {
                    await this.store(providerProfiles);
                }
            });
        }
        catch (error) {
            throw new Error(`Failed to initialize config: ${error}`);
        }
    }
    async migrateRateLimitSeconds(providerProfiles) {
        try {
            let rateLimitSeconds;
            try {
                rateLimitSeconds = await this.context.globalState.get("rateLimitSeconds");
            }
            catch (error) {
                console.error("[MigrateRateLimitSeconds] Error getting global rate limit:", error);
            }
            if (rateLimitSeconds === undefined) {
                // Failed to get the existing value, use the default.
                rateLimitSeconds = 0;
            }
            for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                if (apiConfig.rateLimitSeconds === undefined) {
                    apiConfig.rateLimitSeconds = rateLimitSeconds;
                }
            }
        }
        catch (error) {
            console.error(`[MigrateRateLimitSeconds] Failed to migrate rate limit settings:`, error);
        }
    }
    async migrateOpenAiHeaders(providerProfiles) {
        try {
            for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                // Use type assertion to access the deprecated property safely
                const configAny = apiConfig;
                // Check if openAiHostHeader exists but openAiHeaders doesn't
                if (configAny.openAiHostHeader &&
                    (!apiConfig.openAiHeaders || Object.keys(apiConfig.openAiHeaders || {}).length === 0)) {
                    // Create the headers object with the Host value
                    apiConfig.openAiHeaders = { Host: configAny.openAiHostHeader };
                    // Delete the old property to prevent re-migration
                    // This prevents the header from reappearing after deletion
                    configAny.openAiHostHeader = undefined;
                }
            }
        }
        catch (error) {
            console.error(`[MigrateOpenAiHeaders] Failed to migrate OpenAI headers:`, error);
        }
    }
    async migrateConsecutiveMistakeLimit(providerProfiles) {
        try {
            for (const [, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                if (apiConfig.consecutiveMistakeLimit == null) {
                    apiConfig.consecutiveMistakeLimit = DEFAULT_CONSECUTIVE_MISTAKE_LIMIT;
                }
            }
        }
        catch (error) {
            console.error(`[MigrateConsecutiveMistakeLimit] Failed to migrate consecutive mistake limit:`, error);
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
    async migrateToolRepetitionLimits(providerProfiles) {
        try {
            for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                // Default the soft warning threshold.
                if (apiConfig.toolRepetitionSoftLimit == null) {
                    apiConfig.toolRepetitionSoftLimit =
                        apiConfig.consecutiveMistakeLimit === 0 ? 0 : DEFAULT_TOOL_REPETITION_SOFT_LIMIT;
                }
            }
            return true;
        }
        catch (error) {
            console.error(`[MigrateToolRepetitionLimits] Failed to migrate tool repetition limits:`, error);
            return false;
        }
    }
    async migrateTodoListEnabled(providerProfiles) {
        try {
            for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                if (apiConfig.todoListEnabled === undefined) {
                    apiConfig.todoListEnabled = true;
                }
            }
        }
        catch (error) {
            console.error(`[MigrateTodoListEnabled] Failed to migrate todo list enabled setting:`, error);
        }
    }
    /**
     * Apply model migrations for all providers
     * Returns true if any migrations were applied
     */
    applyModelMigrations(providerProfiles) {
        let migrated = false;
        try {
            for (const [_name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
                // Skip configs without provider or model ID
                if (!apiConfig.apiProvider || !apiConfig.apiModelId) {
                    continue;
                }
                // Check if this provider has migrations (with type safety)
                const provider = apiConfig.apiProvider;
                const providerMigrations = MODEL_MIGRATIONS[provider];
                if (!providerMigrations) {
                    continue;
                }
                // Check if the current model ID needs migration
                const newModelId = providerMigrations[apiConfig.apiModelId];
                if (newModelId && newModelId !== apiConfig.apiModelId) {
                    console.log(`[ModelMigration] Migrating ${apiConfig.apiProvider} model from ${apiConfig.apiModelId} to ${newModelId}`);
                    apiConfig.apiModelId = newModelId;
                    migrated = true;
                }
            }
        }
        catch (error) {
            console.error(`[ModelMigration] Failed to apply model migrations:`, error);
        }
        return migrated;
    }
    migrateLegacyRooProviderProfiles(providerProfiles) {
        let migrated = false;
        for (const [name, apiConfig] of Object.entries(providerProfiles.apiConfigs)) {
            const { config: downgradedConfig, migrated: didMigrate } = downgradeLegacyRooConfig(apiConfig);
            if (!didMigrate) {
                continue;
            }
            providerProfiles.apiConfigs[name] = providerSettingsWithIdSchema.parse(downgradedConfig);
            migrated = true;
        }
        return migrated;
    }
    /**
     * Clean model ID by removing prefix before "/"
     */
    cleanModelId(modelId) {
        if (!modelId)
            return undefined;
        // Check for "/" and take the part after it
        if (modelId.includes("/")) {
            return modelId.split("/").pop();
        }
        return modelId;
    }
    /**
     * List all available configs with metadata.
     */
    async listConfig() {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                return Object.entries(providerProfiles.apiConfigs).map(([name, apiConfig]) => ({
                    name,
                    id: apiConfig.id || "",
                    apiProvider: apiConfig.apiProvider,
                    modelId: this.cleanModelId(getModelId(apiConfig)),
                }));
            });
        }
        catch (error) {
            throw new Error(`Failed to list configs: ${error}`);
        }
    }
    /**
     * Save a config with the given name.
     * Preserves the ID from the input 'config' object if it exists,
     * otherwise generates a new one (for creation scenarios).
     */
    async saveConfig(name, config) {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                // Preserve the existing ID if this is an update to an existing config.
                const existingId = providerProfiles.apiConfigs[name]?.id;
                const id = config.id || existingId || this.generateId();
                const normalizedConfig = downgradeLegacyRooConfig(config)
                    .config;
                // For active providers, filter out settings from other providers.
                // For retired providers, preserve full profile fields (including legacy
                // provider-specific keys) to avoid data loss — passthrough() keeps
                // unknown keys that strict parse() would strip.
                const filteredConfig = typeof normalizedConfig.apiProvider === "string" && isRetiredProvider(normalizedConfig.apiProvider)
                    ? providerSettingsWithIdSchema.passthrough().parse(normalizedConfig)
                    : discriminatedProviderSettingsWithIdSchema.parse(normalizedConfig);
                providerProfiles.apiConfigs[name] = { ...filteredConfig, id };
                await this.store(providerProfiles);
                return id;
            });
        }
        catch (error) {
            throw new Error(`Failed to save config: ${error}`);
        }
    }
    async getProfile(params) {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                let name;
                let providerSettings;
                if ("name" in params) {
                    name = params.name;
                    if (!providerProfiles.apiConfigs[name]) {
                        throw new Error(`Config with name '${name}' not found`);
                    }
                    providerSettings = providerProfiles.apiConfigs[name];
                }
                else {
                    const id = params.id;
                    const entry = Object.entries(providerProfiles.apiConfigs).find(([_, apiConfig]) => apiConfig.id === id);
                    if (!entry) {
                        throw new Error(`Config with ID '${id}' not found`);
                    }
                    name = entry[0];
                    providerSettings = entry[1];
                }
                return { name, ...providerSettings };
            });
        }
        catch (error) {
            throw new Error(`Failed to get profile: ${error instanceof Error ? error.message : error}`);
        }
    }
    /**
     * Activate a profile by name or ID.
     */
    async activateProfile(params) {
        const { name, ...providerSettings } = await this.getProfile(params);
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                providerProfiles.currentApiConfigName = name;
                await this.store(providerProfiles);
                return { name, ...providerSettings };
            });
        }
        catch (error) {
            throw new Error(`Failed to activate profile: ${error instanceof Error ? error.message : error}`);
        }
    }
    /**
     * Delete a config by name.
     */
    async deleteConfig(name) {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                if (!providerProfiles.apiConfigs[name]) {
                    throw new Error(`Config '${name}' not found`);
                }
                if (Object.keys(providerProfiles.apiConfigs).length === 1) {
                    throw new Error(`Cannot delete the last remaining configuration`);
                }
                delete providerProfiles.apiConfigs[name];
                await this.store(providerProfiles);
            });
        }
        catch (error) {
            throw new Error(`Failed to delete config: ${error}`);
        }
    }
    /**
     * Check if a config exists by name.
     */
    async hasConfig(name) {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                return name in providerProfiles.apiConfigs;
            });
        }
        catch (error) {
            throw new Error(`Failed to check config existence: ${error}`);
        }
    }
    /**
     * Set the API config for a specific mode.
     */
    async setModeConfig(mode, configId) {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                // Ensure the per-mode config map exists
                if (!providerProfiles.modeApiConfigs) {
                    providerProfiles.modeApiConfigs = {};
                }
                // Assign the chosen config ID to this mode
                providerProfiles.modeApiConfigs[mode] = configId;
                await this.store(providerProfiles);
            });
        }
        catch (error) {
            throw new Error(`Failed to set mode config: ${error}`);
        }
    }
    /**
     * Get the API config ID for a specific mode.
     */
    async getModeConfigId(mode) {
        try {
            return await this.lock(async () => {
                const { modeApiConfigs } = await this.load();
                return modeApiConfigs?.[mode];
            });
        }
        catch (error) {
            throw new Error(`Failed to get mode config: ${error}`);
        }
    }
    /**
     * Get a copy of the persisted mode -> API config ID map. The map is shared by every VS Code
     * window, so callers that need a stable view must keep their own copy.
     */
    async getModeConfigIds() {
        try {
            return await this.lock(async () => {
                const { modeApiConfigs } = await this.load();
                return { ...modeApiConfigs };
            });
        }
        catch (error) {
            throw new Error(`Failed to get mode configs: ${error}`);
        }
    }
    async export() {
        try {
            return await this.lock(async () => {
                const profiles = providerProfilesSchema.parse(await this.load());
                const configs = profiles.apiConfigs;
                for (const name in configs) {
                    const apiProvider = configs[name].apiProvider;
                    if (typeof apiProvider === "string" && isRetiredProvider(apiProvider)) {
                        // Preserve retired-provider profiles as-is to prevent dropping legacy fields.
                        continue;
                    }
                    // Avoid leaking properties from other active providers.
                    configs[name] = discriminatedProviderSettingsWithIdSchema.parse(configs[name]);
                    // If it has no apiProvider, skip filtering
                    if (!configs[name].apiProvider) {
                        continue;
                    }
                    // Try to build an API handler to get model information
                    let apiHandler;
                    try {
                        apiHandler = buildApiHandler(configs[name]);
                        const modelInfo = apiHandler.getModel().info;
                        // Check if the model supports reasoning budgets
                        const supportsReasoningBudget = modelInfo.supportsReasoningBudget || modelInfo.requiredReasoningBudget;
                        // modelMaxThinkingTokens only applies to reasoning budgets, but modelMaxTokens
                        // also caps output on models that expose a configurable max (e.g. GLM), so keep
                        // it whenever the model supports either feature.
                        const supportsMaxTokens = supportsReasoningBudget || modelInfo.supportsMaxTokens;
                        if (!supportsReasoningBudget) {
                            delete configs[name].modelMaxThinkingTokens;
                        }
                        if (!supportsMaxTokens) {
                            delete configs[name].modelMaxTokens;
                        }
                    }
                    catch (error) {
                        // If we can't build the API handler or get model info, skip filtering
                        // to avoid accidental data loss from incomplete configurations
                        console.warn(`Skipping token field filtering for config '${name}': ${error}`);
                    }
                    finally {
                        try {
                            disposeApiHandler(apiHandler);
                        }
                        catch (error) {
                            console.warn(`Could not release the API handler for config '${name}': ${error}`);
                        }
                    }
                }
                return profiles;
            });
        }
        catch (error) {
            throw new Error(`Failed to export provider profiles: ${error}`);
        }
    }
    async import(providerProfiles) {
        try {
            await this.lock(async () => {
                await this.store(providerProfiles);
                this.onImport?.({ ...providerProfiles.modeApiConfigs });
            });
        }
        catch (error) {
            throw new Error(`Failed to import provider profiles: ${error}`);
        }
    }
    /**
     * Reset provider profiles by deleting them from secrets.
     */
    async resetAllConfigs() {
        return await this.lock(async () => {
            await this.context.secrets.delete(this.secretsKey);
        });
    }
    get secretsKey() {
        return `${ProviderSettingsManager.SCOPE_PREFIX}api_config`;
    }
    async load() {
        try {
            const content = await this.context.secrets.get(this.secretsKey);
            if (!content) {
                return structuredClone(this.defaultProviderProfiles);
            }
            const providerProfiles = providerProfilesSchema
                .extend({
                apiConfigs: z.record(z.string(), z.any()),
            })
                .parse(JSON.parse(content));
            const apiConfigs = Object.entries(providerProfiles.apiConfigs).reduce((acc, [key, apiConfig]) => {
                // First, sanitize invalid apiProvider values before parsing
                // This handles removed providers (like "glama") gracefully
                const sanitizedConfig = this.sanitizeProviderConfig(apiConfig);
                // For retired providers, use passthrough() to preserve legacy
                // provider-specific fields (e.g. groqApiKey, deepInfraModelId)
                // that strict parse() would strip.
                const providerValue = typeof sanitizedConfig === "object" &&
                    sanitizedConfig !== null &&
                    "apiProvider" in sanitizedConfig
                    ? sanitizedConfig.apiProvider
                    : undefined;
                const schema = typeof providerValue === "string" && isRetiredProvider(providerValue)
                    ? providerSettingsWithIdSchema.passthrough()
                    : providerSettingsWithIdSchema;
                const result = schema.safeParse(sanitizedConfig);
                return result.success ? { ...acc, [key]: result.data } : acc;
            }, {});
            return {
                ...providerProfiles,
                apiConfigs: Object.fromEntries(Object.entries(apiConfigs).filter(([_, apiConfig]) => apiConfig !== null)),
            };
        }
        catch (error) {
            if (error instanceof ZodError) {
                TelemetryService.instance.captureSchemaValidationError({
                    schemaName: "ProviderProfiles",
                    error,
                });
            }
            throw new Error(`Failed to read provider profiles from secrets: ${error}`);
        }
    }
    /**
     * Sanitizes a provider config by resetting unknown apiProvider values.
     * Retired providers are preserved.
     * This handles cases where a user had a provider selected that was later removed
     * from the extension (e.g., "glama").
     */
    sanitizeProviderConfig(apiConfig) {
        if (typeof apiConfig !== "object" || apiConfig === null) {
            return apiConfig;
        }
        const { config } = downgradeLegacyRooConfig(apiConfig);
        const apiProvider = config.apiProvider;
        // Check if apiProvider is set and if it's still recognized (active or retired)
        if (apiProvider !== undefined &&
            (typeof apiProvider !== "string" || (!isProviderName(apiProvider) && !isRetiredProvider(apiProvider)))) {
            console.log(`[ProviderSettingsManager] Sanitizing unknown provider "${config.apiProvider}" - resetting to undefined`);
            // Return a new config object without the invalid apiProvider
            // This effectively resets the profile so the user can select a valid provider
            const { apiProvider: _apiProvider, ...restConfig } = config;
            return restConfig;
        }
        return apiConfig;
    }
    async store(providerProfiles) {
        try {
            await this.context.secrets.store(this.secretsKey, JSON.stringify(providerProfiles, null, 2));
        }
        catch (error) {
            throw new Error(`Failed to write provider profiles to secrets: ${error}`);
        }
    }
    findUniqueProfileName(baseName, existingNames) {
        if (!existingNames.has(baseName)) {
            return baseName;
        }
        // Try _local first
        const localName = `${baseName}_local`;
        if (!existingNames.has(localName)) {
            return localName;
        }
        // Try _1, _2, etc.
        let counter = 1;
        let candidateName;
        do {
            candidateName = `${baseName}_${counter}`;
            counter++;
        } while (existingNames.has(candidateName));
        return candidateName;
    }
    async syncCloudProfiles(cloudProfiles, currentActiveProfileName) {
        try {
            return await this.lock(async () => {
                const providerProfiles = await this.load();
                const changedProfiles = [];
                const existingNames = new Set(Object.keys(providerProfiles.apiConfigs));
                let activeProfileChanged = false;
                let activeProfileId = "";
                if (currentActiveProfileName && providerProfiles.apiConfigs[currentActiveProfileName]) {
                    activeProfileId = providerProfiles.apiConfigs[currentActiveProfileName].id || "";
                }
                const currentCloudIds = new Set(providerProfiles.cloudProfileIds || []);
                const newCloudIds = new Set(Object.values(cloudProfiles)
                    .map((p) => p.id)
                    .filter((id) => Boolean(id)));
                // Step 1: Delete profiles that are cloud-managed but not in the new cloud profiles
                for (const [name, profile] of Object.entries(providerProfiles.apiConfigs)) {
                    if (profile.id && currentCloudIds.has(profile.id) && !newCloudIds.has(profile.id)) {
                        // Check if we're deleting the active profile
                        if (name === currentActiveProfileName) {
                            activeProfileChanged = true;
                            activeProfileId = ""; // Clear the active profile ID since it's being deleted
                        }
                        delete providerProfiles.apiConfigs[name];
                        changedProfiles.push(name);
                        existingNames.delete(name);
                    }
                }
                // Step 2: Process each cloud profile
                for (const [cloudName, cloudProfile] of Object.entries(cloudProfiles)) {
                    if (!cloudProfile.id) {
                        continue; // Skip profiles without IDs
                    }
                    // Find existing profile with matching ID
                    const existingEntry = Object.entries(providerProfiles.apiConfigs).find(([_, profile]) => profile.id === cloudProfile.id);
                    if (existingEntry) {
                        // Step 3: Update existing profile
                        const [existingName, existingProfile] = existingEntry;
                        // Check if this is the active profile
                        const isActiveProfile = existingName === currentActiveProfileName;
                        // Merge settings, preserving secret keys
                        const updatedProfile = { ...cloudProfile };
                        for (const [key, value] of Object.entries(existingProfile)) {
                            if (isSecretStateKey(key) && value !== undefined) {
                                ;
                                updatedProfile[key] = value;
                            }
                        }
                        // Check if the profile actually changed using deepEqual
                        const profileChanged = !deepEqual(existingProfile, updatedProfile);
                        // Handle name change
                        if (existingName !== cloudName) {
                            // Remove old entry
                            delete providerProfiles.apiConfigs[existingName];
                            existingNames.delete(existingName);
                            // Handle name conflict
                            const finalName = cloudName;
                            if (existingNames.has(cloudName)) {
                                // There's a conflict - rename the existing non-cloud profile
                                const conflictingProfile = providerProfiles.apiConfigs[cloudName];
                                if (conflictingProfile.id !== cloudProfile.id) {
                                    const newName = this.findUniqueProfileName(cloudName, existingNames);
                                    providerProfiles.apiConfigs[newName] = conflictingProfile;
                                    existingNames.add(newName);
                                    changedProfiles.push(newName);
                                }
                                delete providerProfiles.apiConfigs[cloudName];
                                existingNames.delete(cloudName);
                            }
                            // Add updated profile with new name
                            providerProfiles.apiConfigs[finalName] = updatedProfile;
                            existingNames.add(finalName);
                            changedProfiles.push(finalName);
                            if (existingName !== finalName) {
                                changedProfiles.push(existingName); // Mark old name as changed (deleted)
                            }
                            // If this was the active profile, mark it as changed
                            if (isActiveProfile) {
                                activeProfileChanged = true;
                                activeProfileId = cloudProfile.id || "";
                            }
                        }
                        else if (profileChanged) {
                            // Same name, but profile content changed - update in place
                            providerProfiles.apiConfigs[existingName] = updatedProfile;
                            changedProfiles.push(existingName);
                            // If this was the active profile and settings changed, mark it as changed
                            if (isActiveProfile) {
                                activeProfileChanged = true;
                                activeProfileId = cloudProfile.id || "";
                            }
                        }
                        // If name is the same and profile hasn't changed, do nothing
                    }
                    else {
                        // Step 4: Add new cloud profile
                        const finalName = cloudName;
                        // Handle name conflict with existing non-cloud profile
                        if (existingNames.has(cloudName)) {
                            const existingProfile = providerProfiles.apiConfigs[cloudName];
                            if (existingProfile.id !== cloudProfile.id) {
                                // Rename the existing profile
                                const newName = this.findUniqueProfileName(cloudName, existingNames);
                                providerProfiles.apiConfigs[newName] = existingProfile;
                                existingNames.add(newName);
                                changedProfiles.push(newName);
                                // Remove the old entry
                                delete providerProfiles.apiConfigs[cloudName];
                                existingNames.delete(cloudName);
                            }
                        }
                        // Add the new cloud profile (without secret keys)
                        const newProfile = { ...cloudProfile };
                        // Remove any secret keys from cloud profile
                        for (const key of Object.keys(newProfile)) {
                            if (isSecretStateKey(key)) {
                                delete newProfile[key];
                            }
                        }
                        providerProfiles.apiConfigs[finalName] = newProfile;
                        existingNames.add(finalName);
                        changedProfiles.push(finalName);
                    }
                }
                // Step 5: Handle case where all profiles might be deleted
                if (Object.keys(providerProfiles.apiConfigs).length === 0 && changedProfiles.length > 0) {
                    // Create a default profile only if we have changed profiles
                    const defaultProfile = { id: this.generateId() };
                    providerProfiles.apiConfigs["default"] = defaultProfile;
                    activeProfileChanged = true;
                    activeProfileId = defaultProfile.id || "";
                    changedProfiles.push("default");
                }
                // Step 6: If active profile was deleted, find a replacement
                if (activeProfileChanged && !activeProfileId) {
                    const firstProfile = Object.values(providerProfiles.apiConfigs)[0];
                    if (firstProfile?.id) {
                        activeProfileId = firstProfile.id;
                    }
                }
                // Step 7: Update cloudProfileIds
                providerProfiles.cloudProfileIds = Array.from(newCloudIds);
                // Save the updated profiles
                await this.store(providerProfiles);
                return {
                    hasChanges: changedProfiles.length > 0,
                    activeProfileChanged,
                    activeProfileId,
                };
            });
        }
        catch (error) {
            throw new Error(`Failed to sync cloud profiles: ${error}`);
        }
    }
}
//# sourceMappingURL=ProviderSettingsManager.js.map