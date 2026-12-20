import { useQuery, type UseQueryOptions } from "@tanstack/react-query"
import { providerIdentifiers, type ProviderInfoResultMap, type ProviderSettings } from "@roo-code/types"

import { requestProviderInfo } from "./requestProviderInfo"

type ProviderUsage = ProviderInfoResultMap["providerUsage"]

const USAGE_SUPPORTED_PROVIDERS = new Set<string>([
	providerIdentifiers.openrouter,
	providerIdentifiers.requesty,
	providerIdentifiers.openaiCodex,
	providerIdentifiers.commandCode,
	providerIdentifiers.openai,
	providerIdentifiers.openaiNative,
])

function resolveCredentialsForProvider(apiConfiguration: ProviderSettings): {
	apiKey?: string
	baseUrl?: string
} {
	switch (apiConfiguration.apiProvider) {
		case providerIdentifiers.openrouter:
			return {
				apiKey: apiConfiguration.openRouterApiKey,
				baseUrl: apiConfiguration.openRouterBaseUrl,
			}
		case providerIdentifiers.requesty:
			return {
				apiKey: apiConfiguration.requestyApiKey,
				baseUrl: apiConfiguration.requestyBaseUrl,
			}
		default:
			return {}
	}
}

async function fetchProviderUsage(apiConfiguration: ProviderSettings): Promise<ProviderUsage> {
	const provider = apiConfiguration.apiProvider
	if (!provider) return null

	const { apiKey, baseUrl } = resolveCredentialsForProvider(apiConfiguration)
	try {
		return await requestProviderInfo("providerUsage", { provider, apiKey, baseUrl })
	} catch {
		return null
	}
}

type UseProviderUsageOptions = Omit<UseQueryOptions<ProviderUsage>, "queryKey" | "queryFn">

export function useProviderUsage(apiConfiguration: ProviderSettings, options?: UseProviderUsageOptions) {
	const provider = apiConfiguration.apiProvider
	const { apiKey, baseUrl } = resolveCredentialsForProvider(apiConfiguration)

	return useQuery<ProviderUsage>({
		...options,
		queryKey: ["provider-usage", provider, apiKey, baseUrl],
		queryFn: () => fetchProviderUsage(apiConfiguration),
		staleTime: 10 * 1000,
		enabled: Boolean(provider && USAGE_SUPPORTED_PROVIDERS.has(provider) && (options?.enabled ?? true)),
	})
}
