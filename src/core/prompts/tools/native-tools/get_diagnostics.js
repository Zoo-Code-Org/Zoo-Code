const GET_DIAGNOSTICS_DESCRIPTION = `Read live language server (TypeScript/ESLint/Pyright/etc.) errors and warnings from VS Code for a file, directory, or the whole workspace. Faster and more accurate than guessing compiler errors from terminal output.`;
export default {
    type: "function",
    function: {
        name: "get_diagnostics",
        description: GET_DIAGNOSTICS_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: ["string", "null"],
                    description: "Optional relative file or directory path to filter diagnostics; pass null for whole workspace",
                },
                severity: {
                    type: ["string", "null"],
                    enum: ["error", "warning", "info", "hint", null],
                    description: "Filter by minimum severity ('error', 'warning', 'info', 'hint'); pass null for errors & warnings",
                },
            },
            required: ["path", "severity"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=get_diagnostics.js.map