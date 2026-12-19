const UPDATE_TODO_LIST_DESCRIPTION = `Replace the entire TODO list to track multi-step work. Provide the full single-level markdown checklist in execution order: "[ ]" pending, "[-]" in progress, "[x]" completed. Update statuses or add discovered items as work progresses; confirm completed items before marking them done. Skip for trivial or conversational tasks.`;
const TODOS_PARAMETER_DESCRIPTION = `Full markdown checklist in execution order, using [ ] for pending, [x] for completed, and [-] for in progress`;
export default {
    type: "function",
    function: {
        name: "update_todo_list",
        description: UPDATE_TODO_LIST_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                todos: {
                    type: "string",
                    description: TODOS_PARAMETER_DESCRIPTION,
                },
            },
            required: ["todos"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=update_todo_list.js.map