const STOP_BG_DESCRIPTION = `Stop a background command previously started via start_background_command (sends SIGTERM, then SIGKILL if still running).`;
export default {
    type: "function",
    function: {
        name: "stop_background_command",
        description: STOP_BG_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                process_id: {
                    type: "string",
                    description: "Background process ID returned by start_background_command",
                },
            },
            required: ["process_id"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=stop_background_command.js.map