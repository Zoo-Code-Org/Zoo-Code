const MESSAGE_SUBAGENT_DESCRIPTION = `Send a follow-up instruction or question to an existing background subagent session (preserving its prior conversation and isolated worktree if any). Use the subagent id returned by run_subagents.`;
export default {
    type: "function",
    function: {
        name: "message_subagent",
        description: MESSAGE_SUBAGENT_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                subagent_id: {
                    type: "string",
                    description: "The subagent session ID (e.g. 'sa-a1b2c3d4') returned by run_subagents",
                },
                message: {
                    type: "string",
                    description: "Follow-up instruction or question for this subagent",
                },
                max_turns: {
                    type: ["integer", "null"],
                    description: "Optional additional turn budget (1-25, defaults to 12); pass null for default",
                },
            },
            required: ["subagent_id", "message", "max_turns"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=message_subagent.js.map