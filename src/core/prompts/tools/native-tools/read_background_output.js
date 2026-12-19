const READ_BG_DESCRIPTION = `Read status and incremental stdout/stderr output from a background command started via start_background_command.`;
export default {
    type: "function",
    function: {
        name: "read_background_output",
        description: READ_BG_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                process_id: {
                    type: "string",
                    description: "Background process ID returned by start_background_command",
                },
                offset: {
                    type: ["integer", "null"],
                    description: "Character offset from previous read (nextOffset) for incremental logs; pass null to read buffered output from start",
                },
            },
            required: ["process_id", "offset"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=read_background_output.js.map