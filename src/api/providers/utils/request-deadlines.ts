import { Agent, EnvHttpProxyAgent, ProxyAgent, fetch as undiciFetch } from "undici"

import { getProxyConfig, getSystemProxyUrl, isProxyEnabled } from "../../../utils/networkProxy"
import { hasUsableTimeout } from "./abort-signal"

/** The dispatcher types that carry the idle deadlines. */
export type DeadlineDispatcher = Agent | ProxyAgent | EnvHttpProxyAgent

/**
 * The OpenAI client options that carry the deadline transport.
 *
 * The SDK `fetch` type follows the DOM lib `RequestInfo`, while undici
 * fetch requires `duplex` on a `Request` input. The same function value
 * passes the SDK type through an `unknown` cast at this one seam; the
 * SDK only calls it with a URL string and a plain init object.
 */
export type RequestDeadlineFetchOptions =
	{ fetch: typeof fetch; fetchOptions: { dispatcher: DeadlineDispatcher } } | Record<string, never>

const undiciFetchForSdk = undiciFetch as unknown as typeof fetch

/**
 * Read the proxy values from the environment. Empty strings count as unset.
 * `getSystemProxyUrl` applies the same trim rule to the values it resolves.
 */
function readEnvProxy(): { httpProxy?: string; httpsProxy?: string; noProxy?: string } {
	const httpsProxy = process.env.HTTPS_PROXY?.trim() || process.env.https_proxy?.trim() || undefined
	const httpProxy = process.env.HTTP_PROXY?.trim() || process.env.http_proxy?.trim() || undefined
	const noProxy = process.env.NO_PROXY?.trim() || process.env.no_proxy?.trim() || undefined

	return { httpProxy, httpsProxy, noProxy }
}

/**
 * The dispatcher whose idle deadlines follow the request budget.
 *
 * Node fetch keeps hidden 300 s `headersTimeout`/`bodyTimeout` defaults,
 * so a request that waits longer than 300 s for headers or body data dies
 * with "TypeError: terminated" even when the SDK `timeout` is larger
 * (#1407). The dispatcher moves both transport deadlines onto the budget.
 * Both deadlines are idle deadlines. A budget below the pause between
 * two stream chunks ends the stream. The setting description states it.
 *
 * The route follows the proxy that would handle the request without an
 * explicit dispatcher. The debug proxy keeps its proxy and gains the
 * deadlines. An environment proxy keeps its proxy through an
 * `EnvHttpProxyAgent`. A proxy from the `http.proxy` setting keeps its
 * proxy through a `ProxyAgent`. A host that `NO_PROXY` excludes, and a
 * request with no proxy at all, connect directly. Every route carries
 * the same deadlines, so proxied traffic keeps the deadline.
 *
 * Returns `undefined` for a budget that `hasUsableTimeout` rejects. The
 * client then keeps its plain init, so platform proxy resolution and the
 * platform deadlines stay in force for the degenerate case.
 */
export function createIdleDeadlineDispatcher(budgetMs: number, baseURL?: string): DeadlineDispatcher | undefined {
	if (!hasUsableTimeout(budgetMs)) {
		return undefined
	}

	if (isProxyEnabled()) {
		return new ProxyAgent({ uri: getProxyConfig().serverUrl, headersTimeout: budgetMs, bodyTimeout: budgetMs })
	}

	const proxyUrl = getSystemProxyUrl(baseURL)
	if (proxyUrl === undefined) {
		return new Agent({ headersTimeout: budgetMs, bodyTimeout: budgetMs })
	}

	const { httpProxy, httpsProxy, noProxy } = readEnvProxy()
	if (httpProxy !== undefined || httpsProxy !== undefined) {
		return new EnvHttpProxyAgent({
			httpProxy,
			httpsProxy,
			noProxy,
			headersTimeout: budgetMs,
			bodyTimeout: budgetMs,
		})
	}

	return new ProxyAgent({ uri: proxyUrl, headersTimeout: budgetMs, bodyTimeout: budgetMs })
}

/**
 * The OpenAI client options that carry the deadline transport.
 *
 * The `fetch` is undici fetch from this package. The SDK captures it at
 * client construction. A replacement of the global fetch, as the VS Code
 * extension host applies, cannot drop the dispatcher. Fetch and
 * dispatcher come from one undici copy, so the pairing stays valid on a
 * Node version whose built-in fetch uses a newer undici (#1407 review).
 *
 * Returns an empty object for a rejected budget, so call sites spread
 * the result unconditionally and keep the plain init.
 */
export function createRequestDeadlineFetchOptions(budgetMs: number, baseURL?: string): RequestDeadlineFetchOptions {
	const dispatcher = createIdleDeadlineDispatcher(budgetMs, baseURL)

	return dispatcher ? { fetch: undiciFetchForSdk, fetchOptions: { dispatcher } } : {}
}
