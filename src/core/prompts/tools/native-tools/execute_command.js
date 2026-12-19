const EXECUTE_COMMAND_DESCRIPTION = `Execute a CLI command on the user's system. Tailor commands to the OS and shell, and explain what the command does. Prefer direct CLI commands over temporary scripts, and use relative paths where possible. A zero exit code alone does not prove success; verify the result with a small check before repeating expensive commands. For long-running processes, set a timeout so the command continues in the background and output so far is returned.`;
const COMMAND_PARAMETER_DESCRIPTION = `Shell command to execute`;
const CWD_PARAMETER_DESCRIPTION = `Optional working directory for the command, relative or absolute`;
const TIMEOUT_PARAMETER_DESCRIPTION = `Timeout in seconds. When exceeded, the command continues running in the background and output collected so far is returned. Use this for long-running processes like dev servers, file watchers, or any command that may not exit on its own`;
export default {
    type: "function",
    function: {
        name: "execute_command",
        description: EXECUTE_COMMAND_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                command: {
                    type: "string",
                    description: COMMAND_PARAMETER_DESCRIPTION,
                },
                cwd: {
                    type: ["string", "null"],
                    description: CWD_PARAMETER_DESCRIPTION,
                },
                timeout: {
                    type: ["number", "null"],
                    description: TIMEOUT_PARAMETER_DESCRIPTION,
                },
            },
            required: ["command", "cwd", "timeout"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=execute_command.js.map