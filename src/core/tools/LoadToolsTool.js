import { BaseTool } from "./BaseTool";
export class LoadToolsTool extends BaseTool {
    name = "load_tools";
    async execute(params, task, callbacks) {
        const { handleError, pushToolResult } = callbacks;
        try {
            const cleanNames = Array.isArray(params.names)
                ? params.names.map((n) => String(n).trim()).filter(Boolean)
                : [];
            const cleanQuery = typeof params.query === "string" ? params.query.trim() : "";
            if (cleanNames.length === 0 && !cleanQuery) {
                task.consecutiveMistakeCount++;
                task.recordToolError("load_tools");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("load_tools", "names or query"));
                return;
            }
            task.consecutiveMistakeCount = 0;
            const matches = await task.loadBuiltinTools({ names: cleanNames, query: cleanQuery });
            pushToolResult(formatBuiltinMatches(matches));
        }
        catch (error) {
            await handleError("loading built-in tools", error);
        }
    }
}
function formatBuiltinMatches(matches) {
    if (matches.length === 0) {
        return "No available built-in tools matched that request. Check disabled/mode permissions or continue with the currently available tools.";
    }
    const lines = matches.map(({ name, description, added }) => `- ${name}${added ? "" : " (already attached)"}: ${description}`);
    return `Built-in tools attached (available from your next request):\n${lines.join("\n")}`;
}
export const loadToolsTool = new LoadToolsTool();
//# sourceMappingURL=LoadToolsTool.js.map