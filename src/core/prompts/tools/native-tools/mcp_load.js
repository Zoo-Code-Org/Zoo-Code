const MCP_LOAD_DESCRIPTION = `Attach more MCP tools to this task. Your tool list can omit some available MCP tools. Use this tool when you need an MCP tool that is not in your tool list.

Describe the task that the tool must do. The result lists the matching tools. Attached tools are available from your next request.

Example: Find tools to send a Slack message
{ "query": "send a message to a Slack channel" }`;
const QUERY_PARAMETER_DESCRIPTION = `Words that describe the tool you need, for example the service and the action`;
export default {
    type: "function",
    function: {
        name: "mcp_load",
        description: MCP_LOAD_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description: QUERY_PARAMETER_DESCRIPTION,
                },
            },
            required: ["query"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=mcp_load.js.map