const MEMORY_SAVE_DESCRIPTION = `Save, list, or delete durable workspace notes across sessions (never store secrets or tokens).`;
export default {
    type: "function",
    function: {
        name: "memory_save",
        description: MEMORY_SAVE_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                action: {
                    type: "string",
                    enum: ["save", "delete", "list"],
                    description: "Action to perform on persistent project memory",
                },
                category: {
                    type: ["string", "null"],
                    enum: ["project_fact", "architecture", "convention", "user_preference", "command", null],
                    description: "Category when action='save'; pass null for list/delete",
                },
                content: {
                    type: ["string", "null"],
                    description: "Concise note to remember (for save, max 500 chars) or entry id (for delete); pass null for list",
                },
            },
            required: ["action", "category", "content"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=memory_save.js.map