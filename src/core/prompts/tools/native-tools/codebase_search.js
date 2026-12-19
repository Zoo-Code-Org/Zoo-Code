const CODEBASE_SEARCH_DESCRIPTION = `Semantic search for code related to a query. Use this before other exploration tools for areas not yet examined; queries must be in English and should preserve the user's wording. Optionally limit the search to a workspace subdirectory.`;
const QUERY_PARAMETER_DESCRIPTION = `Meaning-based search query describing the information you need`;
const PATH_PARAMETER_DESCRIPTION = `Optional subdirectory (relative to the workspace) to limit the search scope`;
export default {
    type: "function",
    function: {
        name: "codebase_search",
        description: CODEBASE_SEARCH_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description: QUERY_PARAMETER_DESCRIPTION,
                },
                path: {
                    type: ["string", "null"],
                    description: PATH_PARAMETER_DESCRIPTION,
                },
            },
            required: ["query", "path"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=codebase_search.js.map