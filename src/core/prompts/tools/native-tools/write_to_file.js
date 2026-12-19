const WRITE_TO_FILE_DESCRIPTION = `Create a new file or fully overwrite an existing one; parent directories are created automatically. Always provide the COMPLETE file content without truncation or placeholders. Prefer editing tools for small changes to existing files.`;
const PATH_PARAMETER_DESCRIPTION = `The path of the file to write to (relative to the current workspace directory)`;
const CONTENT_PARAMETER_DESCRIPTION = `The content to write to the file. ALWAYS provide the COMPLETE intended content of the file, without any truncation or omissions. You MUST include ALL parts of the file, even if they haven't been modified. Do NOT include line numbers in the content.`;
export default {
    type: "function",
    function: {
        name: "write_to_file",
        description: WRITE_TO_FILE_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: PATH_PARAMETER_DESCRIPTION,
                },
                content: {
                    type: "string",
                    description: CONTENT_PARAMETER_DESCRIPTION,
                },
            },
            required: ["path", "content"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=write_to_file.js.map