const APPLY_DIFF_DESCRIPTION = `Apply precise, targeted modifications to an existing file using one or more search/replace blocks. This tool is for surgical edits only; the 'SEARCH' block must exactly match the existing content, including whitespace and indentation. To make multiple targeted changes, provide multiple SEARCH/REPLACE blocks in the 'diff' parameter. Use the 'read_file' tool first if you are not confident in the exact content to search for.`;
const DIFF_PARAMETER_DESCRIPTION = `One or more search/replace blocks:
<<<<<<< SEARCH
:start_line:[line_number]
-------
[exact content to find]
=======
[new content to replace with]
>>>>>>> REPLACE

Rules: copy exact lines including whitespace and newlines. The SEARCH block must contain complete, whole lines — partial-line (substring) matching is not supported. The ':start_line:[integer]' header is recommended and must use that exact syntax (no ':220' shorthand); put '-------' on its own line right after :start_line.`;
export const apply_diff = {
    type: "function",
    function: {
        name: "apply_diff",
        description: APPLY_DIFF_DESCRIPTION,
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Workspace-relative file path to modify.",
                },
                diff: {
                    type: "string",
                    description: DIFF_PARAMETER_DESCRIPTION,
                },
            },
            required: ["path", "diff"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=apply_diff.js.map