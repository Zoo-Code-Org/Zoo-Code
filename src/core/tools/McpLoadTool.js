import { BaseTool } from "./BaseTool";
const MAX_DESCRIPTION_LENGTH = 200;
export class McpLoadTool extends BaseTool {
    name = "mcp_load";
    async execute(params, task, callbacks) {
        const { handleError, pushToolResult } = callbacks;
        try {
            if (!params.query?.trim()) {
                task.consecutiveMistakeCount++;
                task.recordToolError("mcp_load");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("mcp_load", "query"));
                return;
            }
            task.consecutiveMistakeCount = 0;
            pushToolResult(formatMatches(await task.loadMcpTools(params.query)));
        }
        catch (error) {
            await handleError("loading MCP tools", error);
        }
    }
}
function formatMatches(matches) {
    if (!matches)
        return "The MCP tool selection is not built yet, for example after context condensation. If you still need a tool, call mcp_load again in your next request.";
    if (matches.length === 0)
        return "No MCP tools match this query. If no MCP tool fits the task, continue without one.";
    const lines = matches.map(({ name, description, added }) => `- ${name}${added ? "" : " (already attached)"}: ${oneLine(description) || "(no description)"}`);
    return `These MCP tools are attached. New tools are available from your next request.\n${lines.join("\n")}`;
}
function oneLine(text) {
    const line = text.trim().split("\n")[0].trim();
    return line.length > MAX_DESCRIPTION_LENGTH ? `${line.slice(0, MAX_DESCRIPTION_LENGTH)}...` : line;
}
export const mcpLoadTool = new McpLoadTool();
//# sourceMappingURL=McpLoadTool.js.map