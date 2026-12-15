export const REQUESTY_BASE_URL = "https://router.requesty.ai/v1"

type URLType = "router" | "app" | "api"

const REQUESTY_SERVICE_HOSTS = {
	app: "app.requesty.ai",
	api: "api.requesty.ai",
}

/**
 * Converts a base URL to a Requesty service URL with proper validation and fallback
 * @param baseUrl Optional custom base URL. Falls back to default if invalid or not provided
 * @param service The service type (router, app, or api). Defaults to 'router'
 * @returns A valid Requesty service URL
 */
export const toRequestyServiceUrl = (baseUrl?: string | null, service: URLType = "router"): string => {
	// Handle null, undefined, empty string, or non-string values
	const urlToUse = baseUrl && typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : REQUESTY_BASE_URL

	let url: URL
	try {
		url = new URL(urlToUse)
	} catch {
		// If the provided baseUrl is invalid, fall back to the default
		if (baseUrl && baseUrl !== REQUESTY_BASE_URL) {
			// Do not log the value. An untrusted deep-link URL can embed credentials.
			console.warn("Invalid base URL provided, falling back to default")
		}
		url = new URL(REQUESTY_BASE_URL)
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
