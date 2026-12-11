import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime"
import { fromIni } from "@aws-sdk/credential-providers"
import { NodeHttpHandler } from "@smithy/node-http-handler"
import { HttpsProxyAgent } from "https-proxy-agent"
import { HttpProxyAgent } from "http-proxy-agent"
import type { ProviderSettings } from "@roo-code/types"

import { getSystemProxyUrl } from "../../../utils/networkProxy"

/** IAM credentials from the selected profile or access keys. Undefined lets the AWS SDK use its default chain. */
export function getBedrockCredentials(options: ProviderSettings): BedrockRuntimeClientConfig["credentials"] {
	if (options.awsUseProfile && options.awsProfile) {
		return fromIni({ profile: options.awsProfile, ignoreCache: true })
	}
	if (options.awsAccessKey && options.awsSecretKey) {
		return {
			accessKeyId: options.awsAccessKey,
			secretAccessKey: options.awsSecretKey,
			...(options.awsSessionToken ? { sessionToken: options.awsSessionToken } : {}),
		}
	}
	return undefined
}

/**
 * Sends AWS SDK requests through the system proxy, if one is set.
 *
 * Node resolves DNS locally before it tunnels, which gives ENOTFOUND for endpoints that only the proxy
 * can reach. The proxy agents use CONNECT tunneling, so the proxy resolves DNS. A custom endpoint
 * (for example a VPC endpoint) lets NO_PROXY bypass the proxy for hosts that are directly reachable.
 */
export function getBedrockProxyRequestHandler(endpoint?: string): NodeHttpHandler | undefined {
	const proxyUrl = getSystemProxyUrl(endpoint)
	return proxyUrl
		? new NodeHttpHandler({
				httpAgent: new HttpProxyAgent(proxyUrl),
				httpsAgent: new HttpsProxyAgent(proxyUrl),
				requestTimeout: 0,
			})
		: undefined
}
