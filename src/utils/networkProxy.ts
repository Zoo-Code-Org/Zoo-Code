import * as vscode from "vscode"
import { NodeHttpHandler } from "@smithy/node-http-handler"
import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"

/**
 * Determine whether a target URL should bypass the proxy based on NO_PROXY / no_proxy.
 *
 * Follows the widely-used convention (curl, proxy-from-env):
 * - `NO_PROXY=*` bypasses the proxy for every host.
 * - Entries are comma-separated host suffixes; an optional leading `.` or `*.` and a
 *   trailing `:port` are ignored. A target matches when its hostname equals an entry
 *   or ends with `.<entry>` (so `amazonaws.com` covers `bedrock-runtime.us-east-1.amazonaws.com`).
 * - Matching is case-insensitive.
 */
function isNoProxyHost(targetUrl: string): boolean {
	const noProxy = (process.env.NO_PROXY || process.env.no_proxy || "").trim()
	if (!noProxy) return false
	if (noProxy === "*") return true

	let hostname: string
	try {
		hostname = new URL(targetUrl).hostname.toLowerCase()
	} catch {
		return false
	}
	if (!hostname) return false

	return noProxy
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean)
		.some((entry) => {
			// Normalize a leading wildcard/dot and a trailing port: "*.example.com:443" -> "example.com"
			const suffix = entry.replace(/^\*?\./, "").replace(/:\d+$/, "")
			if (!suffix) return false
			return hostname === suffix || hostname.endsWith(`.${suffix}`)
		})
}

/**
 * Get the proxy URL from environment variables or VS Code settings.
 * Works in all extension modes (production and debug).
 *
 * When `targetUrl` is provided and its host is covered by NO_PROXY / no_proxy, this
 * returns undefined so the caller connects directly — honoring the user's intent to
 * bypass the proxy for e.g. a directly-reachable VPC or AWS endpoint.
 *
 * @param targetUrl Optional URL of the request destination, used for NO_PROXY matching.
 * @returns The proxy URL, or undefined if no proxy applies or only whitespace is set.
 */
export function getSystemProxyUrl(targetUrl?: string): string | undefined {
	// If the destination is covered by NO_PROXY, connect directly regardless of proxy source.
	if (targetUrl && isNoProxyHost(targetUrl)) {
		return undefined
	}

	// Standard proxy environment variables (HTTPS takes precedence over HTTP).
	// Trim to reject whitespace-only values which would be invalid for HttpsProxyAgent.
	const fromEnv =
		process.env.HTTPS_PROXY?.trim() ||
		process.env.https_proxy?.trim() ||
		process.env.HTTP_PROXY?.trim() ||
		process.env.http_proxy?.trim()

	if (fromEnv) return fromEnv

	// Fall back to VS Code's http.proxy setting
	try {
		const vsCodeProxy = vscode.workspace.getConfiguration("http").get<string>("proxy")
		if (vsCodeProxy?.trim()) return vsCodeProxy.trim()
	} catch {
		// VS Code API may be unavailable in test environments
	}

	return undefined
}

// Derived from the handler's own signatures so this file needs no @smithy/types dependency.
type HandleParameters = Parameters<NodeHttpHandler["handle"]>
type UpdateClientConfigParameters = Parameters<NodeHttpHandler["updateHttpClientConfig"]>

/**
 * The subset of the AWS SDK request-handler contract implemented below. Exported so callers and
 * their tests can name the type without reaching for @smithy/types.
 */
export interface ProxyRoutingHandler {
	handle(...args: HandleParameters): ReturnType<NodeHttpHandler["handle"]>
	updateHttpClientConfig(...args: UpdateClientConfigParameters): void
	httpHandlerConfigs(): ReturnType<NodeHttpHandler["httpHandlerConfigs"]>
	destroy(): void
}

/**
 * AWS SDK request handler that chooses, per request, between the system proxy and a direct
 * connection.
 *
 * The SDK resolves its own endpoint — region, partition, FIPS/dualstack flags, and any endpoint
 * override — so the destination is only known once a request has been built. Choosing here is
 * what makes NO_PROXY apply to the host actually called, rather than one guessed up front.
 *
 * Both routes are HTTP/1.1: a client defaulting to NodeHttp2Handler drops to 1.1 once a proxy is
 * configured, which is what the chat provider already does.
 */
class ProxyRoutingRequestHandler implements ProxyRoutingHandler {
	private readonly direct = new NodeHttpHandler()
	private readonly proxied: NodeHttpHandler

	constructor(proxyUrl: string) {
		// Smithy applies these defaults only to agents it builds itself, as for the direct route.
		// Without them every proxied request would pay a fresh CONNECT and TLS handshake.
		const agentOptions = { keepAlive: true, maxSockets: 50 }
		this.proxied = new NodeHttpHandler({
			httpAgent: new HttpProxyAgent(proxyUrl, agentOptions),
			httpsAgent: new HttpsProxyAgent(proxyUrl, agentOptions),
		})
	}

	private handlerFor(request: HandleParameters[0]): NodeHttpHandler {
		// NO_PROXY entries match on host alone, so the port is left out.
		return isNoProxyHost(`${request.protocol}//${request.hostname}`) ? this.direct : this.proxied
	}

	handle(...args: HandleParameters) {
		return this.handlerFor(args[0]).handle(...args)
	}

	updateHttpClientConfig(...args: UpdateClientConfigParameters) {
		this.direct.updateHttpClientConfig(...args)
		this.proxied.updateHttpClientConfig(...args)
	}

	httpHandlerConfigs() {
		return this.proxied.httpHandlerConfigs()
	}

	destroy() {
		this.direct.destroy()
		this.proxied.destroy()
	}
}

/**
 * Build a request handler routing AWS SDK traffic through the system proxy, except for the
 * destinations NO_PROXY excludes.
 *
 * Returns undefined when no proxy is configured, so the client keeps its own default handler.
 */
export function createProxyRoutingRequestHandler(): ProxyRoutingHandler | undefined {
	const proxyUrl = getSystemProxyUrl()
	return proxyUrl ? new ProxyRoutingRequestHandler(proxyUrl) : undefined
}
