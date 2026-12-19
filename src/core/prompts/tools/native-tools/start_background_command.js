const START_BG_DESCRIPTION = `Start a long-running shell command in the background (e.g. dev server, file watcher, test daemon) and return its process_id immediately so you can read logs via read_background_output or stop it via stop_background_command. Processes are terminated automatically when the task ends.`;
export default {
    type: "function",
    function: {
        name: "start_background_command",
        description: START_BG_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                command: {
                    type: "string",
                    description: "Shell command to start in the background",
                },
                cwd: {
                    type: ["string", "null"],
                    description: "Optional working directory relative to workspace; pass null to use workspace root",
                },
            },
            required: ["command", "cwd"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=start_background_command.js.map