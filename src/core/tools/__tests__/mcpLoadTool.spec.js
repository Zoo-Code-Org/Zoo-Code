import { mcpLoadTool } from "../McpLoadTool";
function setup(matches) {
    const double = {
        consecutiveMistakeCount: 3,
        didToolFailInCurrentTurn: false,
        recordToolError: vi.fn(),
        sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing query"),
        loadMcpTools: vi.fn().mockResolvedValue(matches),
    };
    // The double provides the members that McpLoadTool reads. Task has many unrelated members.
    const task = double;
    const callbacks = {
        askApproval: vi.fn(),
        handleError: vi.fn(),
        pushToolResult: vi.fn(),
        toolCallId: "call_load",
    };
    const run = (query) => {
        const block = {
            type: "tool_use",
            name: "mcp_load",
            params: {},
            partial: false,
            nativeArgs: { query },
        };
        return mcpLoadTool.handle(task, block, callbacks);
    };
    return { double, callbacks, run };
}
describe("mcp_load tool", () => {
    it.each(["", "  "])("reports a missing query %j", async (query) => {
        const { double, callbacks, run } = setup([]);
        await run(query);
        expect(double.loadMcpTools).not.toHaveBeenCalled();
        expect(double.consecutiveMistakeCount).toBe(4);
        expect(double.recordToolError).toHaveBeenCalledWith("mcp_load");
        expect(double.didToolFailInCurrentTurn).toBe(true);
        expect(callbacks.pushToolResult).toHaveBeenCalledWith("missing query");
    });
    it.each([
        {
            matches: undefined,
            result: "The MCP tool selection is not built yet, for example after context condensation. If you still need a tool, call mcp_load again in your next request.",
        },
        { matches: [], result: "No MCP tools match this query. If no MCP tool fits the task, continue without one." },
        {
            matches: [
                { name: "mcp--slack--send", description: "Send a message.\nUse a channel ID.", added: true },
                { name: "mcp--slack--read", description: "", added: false },
                { name: "mcp--slack--long", description: "x".repeat(250), added: true },
            ],
            result: [
                "These MCP tools are attached. New tools are available from your next request.",
                "- mcp--slack--send: Send a message.",
                "- mcp--slack--read (already attached): (no description)",
                `- mcp--slack--long: ${"x".repeat(200)}...`,
            ].join("\n"),
        },
    ])("returns the load result for $matches.length matches", async ({ matches, result }) => {
        const { double, callbacks, run } = setup(matches);
        await run("send slack");
        expect(double.loadMcpTools).toHaveBeenCalledWith("send slack");
        expect(double.consecutiveMistakeCount).toBe(0);
        expect(callbacks.askApproval).not.toHaveBeenCalled();
        expect(vi.mocked(callbacks.pushToolResult).mock.calls[0][0]).toContain(result);
    });
    it("reports a load failure", async () => {
        const { double, callbacks, run } = setup([]);
        double.loadMcpTools.mockRejectedValue(new Error("rank failed"));
        await run("send slack");
        expect(callbacks.handleError).toHaveBeenCalledWith("loading MCP tools", new Error("rank failed"));
    });
});
//# sourceMappingURL=mcpLoadTool.spec.js.map