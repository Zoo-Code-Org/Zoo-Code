const EDIT_FILE_DESCRIPTION = `Replace exact text in an existing file, or create a file by setting old_string to "" and putting the complete content in new_string. old_string must match exactly, including whitespace and indentation; include enough context to make a single replacement unique. Use expected_replacements to replace multiple occurrences. Do not include line-number prefixes.`;
const edit_file = {
    type: "function",
    function: {
        name: "edit_file",
        description: EDIT_FILE_DESCRIPTION,
        parameters: {
            type: "object",
            properties: {
                file_path: {
                    type: "string",
                    description: "The path to the file to modify or create. You can use either a relative path in the workspace or an absolute path. If an absolute path is provided, it will be preserved as is.",
                },
                old_string: {
                    type: "string",
                    description: "The exact literal text to replace (must match the file contents exactly, including all whitespace and indentation). For single replacements (default), include at least 3 lines of context BEFORE and AFTER the target text. Use empty string to create a new file. Do NOT include line-number prefixes (e.g. `137 | `) from `read_file` output — the file itself does not contain them.",
                },
                new_string: {
                    type: "string",
                    description: "The exact literal text to replace old_string with. When creating a new file (old_string is empty), this becomes the file content.",
                },
                expected_replacements: {
                    type: "number",
                    description: "Number of replacements expected. Must be 1 or greater. Defaults to 1 if not specified. Use when you want to replace multiple occurrences of the same text.",
                },
            },
            required: ["file_path", "old_string", "new_string"],
            additionalProperties: false,
        },
    },
};
export default edit_file;
//# sourceMappingURL=edit_file.js.map