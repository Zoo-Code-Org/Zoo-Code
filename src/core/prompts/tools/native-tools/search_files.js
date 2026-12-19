const SEARCH_FILES_DESCRIPTION = `Search files recursively with a Rust-syntax regular expression and return matches with surrounding context. Provide the directory path, regex, and optional file glob filter.`;
const PATH_PARAMETER_DESCRIPTION = `Directory to search recursively, relative to the workspace`;
const REGEX_PARAMETER_DESCRIPTION = `Rust-compatible regular expression pattern to match`;
const FILE_PATTERN_PARAMETER_DESCRIPTION = `Optional glob to limit which files are searched (e.g., *.ts)`;
export default {
    type: "function",
    function: {
        name: "search_files",
        description: SEARCH_FILES_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: PATH_PARAMETER_DESCRIPTION,
                },
                regex: {
                    type: "string",
                    description: REGEX_PARAMETER_DESCRIPTION,
                },
                file_pattern: {
                    type: ["string", "null"],
                    description: FILE_PATTERN_PARAMETER_DESCRIPTION,
                },
            },
            required: ["path", "regex", "file_pattern"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=search_files.js.map