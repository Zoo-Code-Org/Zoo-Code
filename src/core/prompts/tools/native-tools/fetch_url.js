const FETCH_URL_DESCRIPTION = `Fetch readable text/JSON from a public http(s) URL (blocks localhost/private/metadata IPs; response size bounded).`;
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
                    description: "Optional max characters to return (defaults to 24000, max 60000); pass null for default",
                },
                raw: {
                    type: ["boolean", "null"],
                    description: "When true, return raw response text without HTML-to-text conversion; pass null for default (false)",
                },
            },
            required: ["url", "max_chars", "raw"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=fetch_url.js.map