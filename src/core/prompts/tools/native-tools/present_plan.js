const PRESENT_PLAN_DESCRIPTION = `Present an interactive Markdown implementation plan card to the user and wait for explicit approval or revision feedback before editing files.
Optionally switch modes (e.g. from 'architect' to 'code') automatically when the user clicks "Approve & Implement".`;
export default {
    type: "function",
    function: {
        name: "present_plan",
        description: PRESENT_PLAN_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                title: {
                    type: "string",
                    description: "Short descriptive title of the plan",
                },
                plan: {
                    type: "string",
                    description: "Structured Markdown implementation plan (goals, affected files, steps, verification)",
                },
                target_mode: {
                    type: ["string", "null"],
                    description: "Optional mode slug (e.g. 'code') to switch into when the user approves; pass null to keep current mode",
                },
            },
            required: ["title", "plan", "target_mode"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=present_plan.js.map