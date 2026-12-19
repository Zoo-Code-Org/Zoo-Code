import { loadToolsTool } from "../LoadToolsTool";
function setup(matches) {
    const double = {
        consecutiveMistakeCount: 2,
        didToolFailInCurrentTurn: false,
        recordToolError: vi.fn(),
        sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing names or query"),
        loadBuiltinTools: vi.fn().mockResolvedValue(matches),
    };
    // The double provides the members LoadToolsTool reads.
    const task = double;
    const callbacks = {
        askApproval: vi.fn(),
        handleError: vi.fn(),
        pushToolResult: vi.fn(),
        toolCallId: "call_load_tools",
    };
    const run = (nativeArgs) => {
        const block = {
            type: "tool_use",
            name: "load_tools",
            params: {},
            partial: false,
            nativeArgs,
        };
        return loadToolsTool.handle(task, block, callbacks);
    };
    return { double, callbacks, run };
}
describe("load_tools tool", () => {
    it("records an error when both names and query are empty", async () => {
        const { double, callbacks, run } = setup([]);
        await run({ names: [], query: "  " });
        expect(double.loadBuiltinTools).not.toHaveBeenCalled();
        expect(double.consecutiveMistakeCount).toBe(3);
        expect(double.recordToolError).toHaveBeenCalledWith("load_tools");
        expect(double.didToolFailInCurrentTurn).toBe(true);
        expect(callbacks.pushToolResult).toHaveBeenCalledWith("missing names or query");
    });
    it("attaches matching built-in tools by names and query", async () => {
        const { double, callbacks, run } = setup([
            { name: "render_widget", description: "Render HTML widget", added: true },
            { name: "schedule", description: "Cron timers", added: false },
        ]);
        await run({ names: ["render_widget"], query: "cron" });
        expect(double.loadBuiltinTools).toHaveBeenCalledWith({ names: ["render_widget"], query: "cron" });
        expect(double.consecutiveMistakeCount).toBe(0);
        expect(callbacks.askApproval).not.toHaveBeenCalled();
        expect(vi.mocked(callbacks.pushToolResult).mock.calls[0][0]).toContain("Built-in tools attached (available from your next request):\n- render_widget: Render HTML widget\n- schedule (already attached): Cron timers");
    });
    it("handles zero matches gracefully", async () => {
        const { callbacks, run } = setup([]);
        await run({ names: null, query: "nonexistent" });
        expect(vi.mocked(callbacks.pushToolResult).mock.calls[0][0]).toContain("No available built-in tools matched");
    });
});
//# sourceMappingURL=loadToolsTool.spec.js.map