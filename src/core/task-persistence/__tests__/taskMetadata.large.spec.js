import { combineApiRequests } from "../../../shared/combineApiRequests";
import { combineCommandSequences } from "../../../shared/combineCommandSequences";
import { getApiMetrics } from "../../../shared/getApiMetrics";
import { taskMetadata } from "../taskMetadata";
vi.mock("get-folder-size", () => ({ default: { loose: vi.fn().mockResolvedValue(0) } }));
vi.mock("../../../utils/storage", () => ({ getTaskDirectoryPath: vi.fn().mockResolvedValue("/metadata-test") }));
it("computes metrics without reading or joining command output bodies", async () => {
    let bodyReads = 0;
    const messages = [
        { ts: 0, type: "say", say: "text", text: "Task" },
        { ts: 1, type: "say", say: "api_req_started", text: '{"tokensIn":100,"tokensOut":20}' },
        { ts: 2, type: "ask", ask: "command", text: "run script" },
        ...Array.from({ length: 10_000 }, (_, i) => ({
            ts: i + 3,
            type: "say",
            say: "command_output",
            get text() {
                bodyReads++;
                return "large output".repeat(1_000);
            },
        })),
        { ts: 10_004, type: "say", say: "api_req_finished", text: '{"cost":0.5}' },
    ];
    const { tokenUsage } = await taskMetadata({
        messages,
        taskId: "task",
        taskNumber: 1,
        globalStoragePath: "/storage",
        workspace: "/workspace",
    });
    expect(tokenUsage).toMatchObject({ totalTokensIn: 100, totalTokensOut: 20, totalCost: 0.5, contextTokens: 120 });
    expect(bodyReads).toBe(0);
});
it("preserves the original metrics pipeline for condensation and the first row", async () => {
    const messages = [
        { ts: 0, type: "say", say: "api_req_started", text: '{"tokensIn":500,"tokensOut":200}' },
        { ts: 1, type: "say", say: "api_req_started", text: '{"tokensIn":100,"tokensOut":20}' },
        { ts: 2, type: "ask", ask: "command", text: "run script" },
        { ts: 3, type: "say", say: "command_output", text: "script output" },
        { ts: 4, type: "say", say: "api_req_finished", text: '{"cost":0.5}' },
        {
            ts: 5,
            type: "say",
            say: "condense_context",
            contextCondense: { cost: 0.25, prevContextTokens: 120, newContextTokens: 40, summary: "Earlier steps" },
        },
    ];
    const expected = getApiMetrics(combineApiRequests(combineCommandSequences(messages.slice(1))));
    const { tokenUsage } = await taskMetadata({
        messages,
        taskId: "metrics-parity",
        taskNumber: 1,
        globalStoragePath: "/storage",
        workspace: "/workspace",
    });
    expect(tokenUsage).toEqual(expected);
    expect(tokenUsage).toMatchObject({ totalTokensIn: 100, totalTokensOut: 20, totalCost: 0.75, contextTokens: 40 });
});
//# sourceMappingURL=taskMetadata.large.spec.js.map