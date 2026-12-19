import { DEFERRED_BUILTIN_TOOL_CATALOG } from "../../../../shared/tools";
const deferredToolNames = DEFERRED_BUILTIN_TOOL_CATALOG.map((entry) => entry.name).join(", ");
const LOAD_TOOLS_DESCRIPTION = `Load deferred built-in tools for this task (available from your next request): ${deferredToolNames}. Pass exact tool names or search keywords.`;
export default {
    type: "function",
    function: {
        name: "load_tools",
        description: LOAD_TOOLS_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                names: {
                    type: ["array", "null"],
                    items: { type: "string" },
                    description: "Exact built-in tool names to attach, or null when searching by query",
                },
                query: {
                    type: ["string", "null"],
                    description: "Keywords describing the needed capability (e.g. 'chart widget', 'cron schedule', 'subagent', 'memory', 'skill'), or null when passing names",
                },
            },
            required: ["names", "query"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=load_tools.js.map