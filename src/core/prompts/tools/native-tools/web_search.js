const WEB_SEARCH_DESCRIPTION = `Search the live web for documentation, APIs, recent releases, error messages, or facts using the configured web search provider (DuckDuckGo by default without an API key, or Tavily/Brave if configured in settings). Returns concise titles, URLs, and snippets.`;
export default {
    type: "function",
    function: {
        name: "web_search",
        description: WEB_SEARCH_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description: "Concise search query",
                },
                max_results: {
                    type: ["integer", "null"],
                    description: "Maximum search results to return (1-10, defaults to 5); pass null for default",
                },
            },
            required: ["query", "max_results"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=web_search.js.map