const CODE_NAVIGATION_DESCRIPTION = `Query VS Code LSP: 'definition', 'references', 'hover', 'incoming_calls', 'outgoing_calls' (path + 1-based line/character), or 'symbols' (file outline with path or workspace search with query).`;
export default {
    type: "function",
    function: {
        name: "code_navigation",
        description: CODE_NAVIGATION_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ["definition", "references", "symbols", "hover", "incoming_calls", "outgoing_calls"],
                    description: "Navigation query type",
                },
                path: {
                    type: ["string", "null"],
                    description: "Relative file path (required for definition, references, and document symbols; null for workspace symbol search)",
                },
                line: {
                    type: ["integer", "null"],
                    description: "1-based line number for definition or references; pass null for symbols",
                },
                character: {
                    type: ["integer", "null"],
                    description: "1-based column number for definition or references (defaults to 1 if null)",
                },
                query: {
                    type: ["string", "null"],
                    description: "Search query when action='symbols' without path (workspace symbol search); pass null otherwise",
                },
            },
            required: ["action", "path", "line", "character", "query"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=code_navigation.js.map