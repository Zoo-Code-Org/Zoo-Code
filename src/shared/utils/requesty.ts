export const REQUESTY_BASE_URL = "https://router.requesty.ai/v1"

type URLType = "router" | "app" | "api"

const REQUESTY_SERVICE_HOSTS = {
	app: "app.requesty.ai",
	api: "api.requesty.ai",
}

/** Resolve a Requesty service URL. Only an absent or blank URL uses the default. */
export const toRequestyServiceUrl = (baseUrl?: string | null, service: URLType = "router"): string => {
	if (baseUrl != null && typeof baseUrl !== "string") throw new Error("Invalid Requesty base URL")
	let url: URL
	try {
		url = new URL(baseUrl?.trim() || REQUESTY_BASE_URL)
	} catch {
		// Do not include the supplied URL: it can contain credentials.
		throw new Error("Invalid Requesty base URL")
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
		throw new Error("Invalid Requesty base URL")
	}

	if (service !== "router") {
		// Only the official HTTPS router can map to another origin. Custom origins can receive API keys.
		if (url.protocol === "https:" && url.host === "router.requesty.ai") {
			url.hostname = REQUESTY_SERVICE_HOSTS[service]
		}
		if (url.pathname.endsWith("/v1")) {
			url.pathname = url.pathname.slice(0, -3)
		}
	}

	return url.toString()
}
