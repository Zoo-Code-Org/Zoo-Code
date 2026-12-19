/**
 * Native tool definition for read_command_output.
 *
 * This tool allows the LLM to retrieve full command output that was truncated
 * during execute_command. When command output exceeds the preview threshold,
 * the full output is persisted to disk and an artifact_id is provided. The
 * LLM can then use this tool to read the full content or search within it.
 */
const READ_COMMAND_OUTPUT_DESCRIPTION = `Read or search output from a command whose output was truncated in execute_command (the result shows "persisted. Artifact ID: cmd-XXXX.txt" or "[OUTPUT TRUNCATED - ... artifact: cmd-XXXX.txt]"). Pass \`search\` to filter lines; omit \`search\` to read from \`offset\`.`;
const ARTIFACT_ID_DESCRIPTION = `Artifact filename from the truncated command output (e.g. cmd-1706119234567.txt)`;
const SEARCH_DESCRIPTION = `Optional regex or literal pattern to filter lines (case-insensitive); omit entirely when reading`;
const OFFSET_DESCRIPTION = `Byte offset to start reading from (default: 0)`;
const LIMIT_DESCRIPTION = `Maximum bytes to return (default: 40KB)`;
export default {
    type: "function",
    function: {
        name: "read_command_output",
        description: READ_COMMAND_OUTPUT_DESCRIPTION,
        // Note: strict mode is intentionally disabled for this tool.
        // With strict: true, OpenAI requires ALL properties to be in the 'required' array,
        // which forces the LLM to always provide explicit values (even null) for optional params.
        // This creates verbose tool calls and poor UX. By disabling strict mode, the LLM can
        // omit optional parameters entirely, making the tool easier to use.
        parameters: {
            type: "object",
            properties: {
                artifact_id: {
                    type: "string",
                    description: ARTIFACT_ID_DESCRIPTION,
                },
                search: {
                    type: "string",
                    description: SEARCH_DESCRIPTION,
                },
                offset: {
                    type: "number",
                    description: OFFSET_DESCRIPTION,
                },
                limit: {
                    type: "number",
                    description: LIMIT_DESCRIPTION,
                },
            },
            required: ["artifact_id"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=read_command_output.js.map