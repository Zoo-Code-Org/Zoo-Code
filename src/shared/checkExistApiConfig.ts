import { SECRET_STATE_KEYS, GLOBAL_SECRET_KEYS, providerIdentifiers, ProviderSettings } from "@roo-code/types"

/**
 * Returns whether a provider profile is sufficiently configured to leave the
 * welcome/setup gate.
 *
 * `zooCodeIsAuthenticated` is needed for Zoo Gateway: auth lives in global
 * secret storage (`zoo-code-auth`), and `zooSessionToken` is not part of
 * `SECRET_STATE_KEYS`, so session-auth alone would otherwise look unconfigured.
 */
export function checkExistKey(config: ProviderSettings | undefined, zooCodeIsAuthenticated?: boolean) {
	if (!config) {
		return false
	}

	// Special case for fake-ai, openai-codex, and qwen-code providers which don't need any configuration.
	// OpenAI-compatible is handled next: it needs no key when a base URL and a model ID
	// are present, because some endpoints need no auth or use header auth.
	const configurationFreeProviders: ProviderSettings["apiProvider"][] = [
		providerIdentifiers.fakeAi,
		providerIdentifiers.openaiCodex,
		providerIdentifiers.qwenCode,
	]
	if (config.apiProvider === providerIdentifiers.openai) {
		// A saved key counts as configured, as before. Without a key, the
		// base URL and model ID must both be present instead.
		return (
			Boolean(config.openAiApiKey?.trim()) ||
			(Boolean(config.openAiBaseUrl?.trim()) && Boolean(config.openAiModelId?.trim()))
		)
	}
	if (config.apiProvider && configurationFreeProviders.includes(config.apiProvider)) {
		return true
	}

	if (config.apiProvider === providerIdentifiers.kimiCode && (config.kimiCodeAuthMethod ?? "oauth") === "oauth") {
		return true
	}

	// Zoo Gateway uses session auth (profile token and/or global Zoo Code login),
	// not a traditional API key listed in SECRET_STATE_KEYS.
	if (config.apiProvider === providerIdentifiers.zooPass || config.apiProvider === providerIdentifiers.zooGateway) {
		return Boolean(config.zooSessionToken) || Boolean(zooCodeIsAuthenticated)
	}

	// Check all secret keys from the centralized SECRET_STATE_KEYS array.
	// Filter out keys that are not part of ProviderSettings (global secrets are stored separately)
	const providerSecretKeys = SECRET_STATE_KEYS.filter(
		(key) => !(GLOBAL_SECRET_KEYS as readonly string[]).includes(key),
	)
	const hasSecretKey = providerSecretKeys.some((key) => config[key as keyof ProviderSettings] !== undefined)

	// Check additional non-secret configuration properties
	const hasOtherConfig = [
		config.awsRegion,
		config.vertexProjectId,
		config.ollamaModelId,
		config.lmStudioModelId,
		config.vsCodeLmModelSelector,
	].some((value) => value !== undefined)

	return hasSecretKey || hasOtherConfig
}
