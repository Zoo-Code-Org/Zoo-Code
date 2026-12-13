import type OpenAI from "openai"

const FETCH_URL_DESCRIPTION = `Fetch and extract readable text content from a public HTTP/HTTPS URL (HTML pages are converted to clean readable text; JSON and plain text are returned directly).

Security & limits:
- Blocks localhost, private/RFC1918 networks, link-local ranges, cloud metadata endpoints, and embedded credentials, including across HTTP redirects.
- Response body and output size are bounded for safety.`

export default {
	type: "function",
	function: {
		name: "fetch_url",
		description: FETCH_URL_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description: "Public http:// or https:// URL to fetch",
				},
				max_chars: {
					type: ["integer", "null"],
					description:
						"Optional max characters to return (defaults to 24000, max 60000); pass null for default",
				},
				raw: {
					type: ["boolean", "null"],
					description:
						"When true, return raw response text without HTML-to-text conversion; pass null for default (false)",
				},
			},
			required: ["url", "max_chars", "raw"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
