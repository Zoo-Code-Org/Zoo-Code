const SCHEDULE_DESCRIPTION = `Schedule a one-shot delayed reminder/task (\`delay_seconds\`) or a recurring 5-field cron job (\`cron_expression\`) in VS Code, or list/cancel existing schedules.`;
export default {
    type: "function",
    function: {
        name: "schedule",
        description: SCHEDULE_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ["create", "list", "cancel"],
                    description: "Schedule operation to perform",
                },
                prompt: {
                    type: ["string", "null"],
                    description: "Prompt to execute when triggered (required for 'create', otherwise null)",
                },
                delay_seconds: {
                    type: ["integer", "null"],
                    description: "Seconds before a one-shot timer fires (mutually exclusive with cron_expression)",
                },
                cron_expression: {
                    type: ["string", "null"],
                    description: "5-field cron expression (e.g. '0 9 * * 1-5'); mutually exclusive with delay_seconds",
                },
                max_iterations: {
                    type: ["integer", "null"],
                    description: "Optional max triggers for a cron job, or null for unlimited",
                },
                schedule_id: {
                    type: ["string", "null"],
                    description: "Schedule ID to cancel (required for 'cancel', otherwise null)",
                },
            },
            required: ["action", "prompt", "delay_seconds", "cron_expression", "max_iterations", "schedule_id"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=schedule.js.map