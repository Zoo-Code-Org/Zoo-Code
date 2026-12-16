import { SECRET_STATE_KEYS, GLOBAL_SECRET_KEYS, providerIdentifiers, ProviderSettings } from "@roo-code/types"

/**
 * Returns whether a provider profile is sufficiently configured to leave the
 * welcome/setup gate.
 *
 * Zoo Gateway can use a profile token or the global Zoo Code login.
 */
export function checkExistKey(config: ProviderSettings | undefined, zooCodeIsAuthenticated?: boolean) {
	if (!config) {
		return false
	}

	// Special case for fake-ai, openai-codex, and qwen-code providers which don't need any configuration.
	const configurationFreeProviders: ProviderSettings["apiProvider"][] = [
		providerIdentifiers.fakeAi,
		providerIdentifiers.openaiCodex,
		providerIdentifiers.qwenCode,
	]
	if (config.apiProvider && configurationFreeProviders.includes(config.apiProvider)) {
		return true
	}

	if (config.apiProvider === providerIdentifiers.kimiCode && (config.kimiCodeAuthMethod ?? "oauth") === "oauth") {
		return true
	}

	// Require Zoo Gateway session auth even if the profile has another provider's key.
	if (config.apiProvider === providerIdentifiers.zooGateway) {
		return Boolean(config.zooSessionToken) || Boolean(zooCodeIsAuthenticated)
	}

	// Check all secret keys from the centralized SECRET_STATE_KEYS array.
	// Zoo tokens only count for Zoo Gateway. Vertex requires a project even when JSON credentials are supplied.
	const providerSecretKeys = SECRET_STATE_KEYS.filter(
		(key) =>
			key !== "zooSessionToken" &&
			key !== "vertexJsonCredentials" &&
			!(GLOBAL_SECRET_KEYS as readonly string[]).includes(key),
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
