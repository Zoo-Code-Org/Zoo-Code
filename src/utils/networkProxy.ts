/**
 * Network Proxy Configuration Module
 *
 * Provides proxy configuration for all outbound HTTP/HTTPS requests from the Roo Code extension.
 * When running in debug mode (F5), a proxy can be enabled for outbound traffic.
 * Optionally, TLS certificate verification can be disabled (debug only) to allow
 * MITM proxy inspection.
 *
 * Uses global-agent to globally route all HTTP/HTTPS traffic through the proxy,
 * which works with axios, fetch, and most SDKs that use native Node.js http/https.
 */

import * as vscode from "vscode"
import { NodeHttpHandler } from "@smithy/node-http-handler"
import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"
import { Package } from "../shared/package"

/**
 * Proxy configuration state
 */
export interface ProxyConfig {
	/** Whether the debug proxy is enabled */
	enabled: boolean
	/** The proxy server URL (e.g., http://127.0.0.1:8888) */
	serverUrl: string
	/** Accept self-signed/insecure TLS certificates from the proxy (required for MITM) */
	tlsInsecure: boolean
	/** Whether running in debug/development mode */
	isDebugMode: boolean
}

let extensionContext: vscode.ExtensionContext | null = null
let proxyInitialized = false
let undici: typeof import("undici") | undefined
let undiciProxy: {
	agent: import("undici").ProxyAgent
	previousDispatcher: import("undici").Dispatcher
	serverUrl: string
	tlsInsecure: boolean
} | undefined
let fetchPatched = false
let originalFetch: typeof fetch | undefined
let outputChannel: vscode.OutputChannel | null = null

let loggingEnabled = false
let consoleLoggingEnabled = false

let tlsVerificationOverridden = false
let originalNodeTlsRejectUnauthorized: string | undefined

function redactProxyUrl(proxyUrl: string | undefined): string {
	if (!proxyUrl) {
		return "(not set)"
	}

	try {
		const url = new URL(proxyUrl)
		url.username = ""
		url.password = ""
		return url.toString()
	} catch {
		// Fallback for invalid URLs: redact basic auth if present.
		return proxyUrl.replace(/\/\/[^@/]+@/g, "//REDACTED@")
	}
}

function restoreGlobalFetchPatch(): void {
	if (!fetchPatched) {
		return
	}

	if (originalFetch) {
		globalThis.fetch = originalFetch
	}

	fetchPatched = false
	originalFetch = undefined
}

function restoreTlsVerificationOverride(): void {
	if (!tlsVerificationOverridden) {
		return
	}

	if (typeof originalNodeTlsRejectUnauthorized === "string") {
		process.env.NODE_TLS_REJECT_UNAUTHORIZED = originalNodeTlsRejectUnauthorized
	} else {
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
	}

	tlsVerificationOverridden = false
	originalNodeTlsRejectUnauthorized = undefined
}

function applyTlsVerificationOverride(config: ProxyConfig): void {
	// Only relevant in debug mode with an active proxy.
	if (!config.isDebugMode || !config.enabled) {
		restoreTlsVerificationOverride()
		return
	}

	if (!config.tlsInsecure) {
		restoreTlsVerificationOverride()
		return
	}

	if (!tlsVerificationOverridden) {
		originalNodeTlsRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED
	}

	// CodeQL: debug-only opt-in for MITM debugging.
	process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0" // lgtm[js/disabling-certificate-validation]
	tlsVerificationOverridden = true
}

/**
 * Initialize the network proxy module with the extension context.
 * Must be called early in extension activation before any network requests.
 *
 * @param context The VS Code extension context
 * @param channel Optional output channel for logging
 */
export async function initializeNetworkProxy(
	context: vscode.ExtensionContext,
	channel?: vscode.OutputChannel,
): Promise<void> {
	extensionContext = context

	// extensionMode is immutable for the process lifetime - exit early if not in debug mode.
	// This avoids any overhead (listeners, logging, etc.) in production.
	const isDebugMode = context.extensionMode === vscode.ExtensionMode.Development
	if (!isDebugMode) {
		return
	}

	outputChannel = channel ?? null
	loggingEnabled = true
	consoleLoggingEnabled = !outputChannel

	const config = getProxyConfig()

	log(`Initializing network proxy module...`)
	log(
		`Proxy config: enabled=${config.enabled}, serverUrl=${redactProxyUrl(config.serverUrl)}, tlsInsecure=${config.tlsInsecure}`,
	)

	// Listen for configuration changes to allow toggling proxy during a debug session.
	// Guard for test environments where onDidChangeConfiguration may not be mocked.
	if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
		context.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration((e) => {
				if (
					e.affectsConfiguration(`${Package.name}.debugProxy.enabled`) ||
					e.affectsConfiguration(`${Package.name}.debugProxy.serverUrl`) ||
					e.affectsConfiguration(`${Package.name}.debugProxy.tlsInsecure`)
				) {
					const newConfig = getProxyConfig()

					if (newConfig.enabled) {
						applyTlsVerificationOverride(newConfig)
						void configureGlobalProxy(newConfig)
						void configureUndiciProxy()
					} else {
						// global-agent still requires a restart to fully disable proxy routing.
						restoreUndiciProxy()
						restoreGlobalFetchPatch()
						restoreTlsVerificationOverride()
						log("Debug proxy disabled. Restart VS Code to fully disable proxy routing.")
					}
				}
			}),
		)
	}

	// Ensure we restore any overrides when the extension unloads.
	context.subscriptions.push({
		dispose: () => {
			extensionContext = null
			restoreUndiciProxy()
			restoreGlobalFetchPatch()
			restoreTlsVerificationOverride()
		},
	})

	if (config.enabled) {
		applyTlsVerificationOverride(config)
		await configureGlobalProxy(config)
		await configureUndiciProxy()
	} else {
		log(`Debug proxy not enabled.`)
	}
}

/**
 * Get the current proxy configuration based on VS Code settings and extension mode.
 */
export function getProxyConfig(): ProxyConfig {
	const defaultServerUrl = "http://127.0.0.1:8888"

	if (!extensionContext) {
		// Fallback if called before initialization
		return {
			enabled: false,
			serverUrl: defaultServerUrl,
			tlsInsecure: false,
			isDebugMode: false,
		}
	}

	const config = vscode.workspace.getConfiguration(Package.name)
	const enabled = Boolean(config.get<unknown>("debugProxy.enabled"))
	const rawServerUrl = config.get<unknown>("debugProxy.serverUrl")
	const serverUrl = typeof rawServerUrl === "string" && rawServerUrl.trim() ? rawServerUrl.trim() : defaultServerUrl
	const tlsInsecure = Boolean(config.get<unknown>("debugProxy.tlsInsecure"))

	// Debug mode only.
	const isDebugMode = extensionContext.extensionMode === vscode.ExtensionMode.Development

	return {
		enabled,
		serverUrl,
		tlsInsecure,
		isDebugMode,
	}
}

/**
 * Configure global-agent to route all HTTP/HTTPS traffic through the proxy.
 */
async function configureGlobalProxy(config: ProxyConfig): Promise<void> {
	if (proxyInitialized) {
		// global-agent can only be bootstrapped once
		// Update environment variables for any new connections
		log(`Proxy already initialized, updating env vars only`)
		updateProxyEnvVars(config)
		return
	}

	// Set up environment variables before bootstrapping
	log(`Setting proxy environment variables before bootstrap (values redacted)...`)
	updateProxyEnvVars(config)

	let bootstrap: (() => void) | undefined
	try {
		const mod = (await import("global-agent")) as typeof import("global-agent")
		bootstrap = mod.bootstrap
	} catch (error) {
		log(
			`Failed to load global-agent (proxy support is only available in debug/dev builds): ${error instanceof Error ? error.message : String(error)}`,
		)
		return
	}

	// Bootstrap global-agent to intercept all HTTP/HTTPS requests
	log(`Calling global-agent bootstrap()...`)
	try {
		bootstrap()
		proxyInitialized = true
		log(`global-agent bootstrap() completed successfully`)
	} catch (error) {
		log(`global-agent bootstrap() FAILED: ${error instanceof Error ? error.message : String(error)}`)
		return
	}

	log(`Network proxy configured: ${redactProxyUrl(config.serverUrl)}`)
}

function retireUndiciProxy(agent: import("undici").ProxyAgent, abort: boolean): void {
	// Do not let queued requests reuse an insecure connection after the opt-in ends.
	void (abort ? agent.destroy() : agent.close()).catch(() => log("Failed to retire the previous Undici proxy agent"))
}

function restoreUndiciProxy(): void {
	if (!undici || !undiciProxy) {
		return
	}

	const { agent, previousDispatcher, tlsInsecure } = undiciProxy
	if (undici.getGlobalDispatcher() === agent) {
		undici.setGlobalDispatcher(previousDispatcher)
	}
	undiciProxy = undefined
	retireUndiciProxy(agent, tlsInsecure)
}

/**
 * Configure Undici's global dispatcher for the debug proxy.
 */
async function configureUndiciProxy(): Promise<void> {
	try {
		// Once loaded, a settings change swaps the dispatcher before yielding.
		undici ??= await import("undici")
		const config = getProxyConfig()
		if (!config.isDebugMode || !config.enabled) {
			return
		}

		const previous = undiciProxy
		// Keep the established proxy URL until restart. A pending URL edit must not
		// prevent a TLS policy change (for example, if the new URL is invalid).
		const serverUrl = previous?.serverUrl ?? config.serverUrl
		if (serverUrl !== config.serverUrl) {
			log("Restart VS Code to change the Undici proxy URL")
		}
		if (previous?.tlsInsecure === config.tlsInsecure) {
			return
		}

		const tlsOptions = { rejectUnauthorized: !config.tlsInsecure }
		const agent = new undici.ProxyAgent({
			uri: serverUrl,
			requestTls: tlsOptions,
			proxyTls: tlsOptions,
		})
		const current = undici.getGlobalDispatcher()
		const previousDispatcher = previous && current === previous.agent ? previous.previousDispatcher : current
		undici.setGlobalDispatcher(agent)
		undiciProxy = { agent, previousDispatcher, serverUrl, tlsInsecure: config.tlsInsecure }
		if (previous) {
			retireUndiciProxy(previous.agent, previous.tlsInsecure)
		}
		log(`undici global dispatcher configured for proxy: ${redactProxyUrl(serverUrl)}`)

		// Use the bundled Undici fetch in debug mode so it always uses our dispatcher.
		if (!fetchPatched) {
			originalFetch = globalThis.fetch
			globalThis.fetch = undici.fetch as unknown as typeof fetch
			fetchPatched = true
			log("globalThis.fetch patched to undici.fetch (debug proxy mode)")
		}
	} catch (error) {
		if (undiciProxy?.tlsInsecure && !getProxyConfig().tlsInsecure) {
			// Fail closed if the strict replacement cannot be installed.
			retireUndiciProxy(undiciProxy.agent, true)
		}
		log(`Failed to configure undici proxy dispatcher: ${error instanceof Error ? error.message : String(error)}`)
	}
}

/**
 * Update environment variables for proxy configuration.
 * global-agent reads from GLOBAL_AGENT_* environment variables.
 */
function updateProxyEnvVars(config: ProxyConfig): void {
	if (config.serverUrl) {
		// global-agent uses these environment variables
		process.env.GLOBAL_AGENT_HTTP_PROXY = config.serverUrl
		process.env.GLOBAL_AGENT_HTTPS_PROXY = config.serverUrl
		process.env.GLOBAL_AGENT_NO_PROXY = "" // Proxy all requests
	}
}

/**
 * Check if a proxy is currently configured and active.
 *
 * @internal
 */
export function isProxyEnabled(): boolean {
	const config = getProxyConfig()
	// Active proxy is only applied in debug mode.
	return config.enabled && config.isDebugMode
}

/**
 * Check if we're running in debug mode.
 *
 * @internal
 */
export function isDebugMode(): boolean {
	if (!extensionContext) {
		return false
	}
	return extensionContext.extensionMode === vscode.ExtensionMode.Development
}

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

/**
 * Log a message to the output channel if available.
 */
function log(message: string): void {
	if (!loggingEnabled) {
		return
	}

	const logMessage = `[NetworkProxy] ${message}`
	if (outputChannel) {
		outputChannel.appendLine(logMessage)
	}
	if (consoleLoggingEnabled) {
		console.log(logMessage)
	}
}
