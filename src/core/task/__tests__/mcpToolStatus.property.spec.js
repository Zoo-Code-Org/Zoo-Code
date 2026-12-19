import { McpToolStatusTracker } from "../mcpToolStatus";
const results = [
    { status: null, gated: false },
    { status: null, gated: true },
    { status: { attachedToolNames: ["mcp--s--a"], totalScoped: 60 }, gated: true },
    { status: { attachedToolNames: ["mcp--s--b"], totalScoped: 60 }, gated: true },
];
/** Every interleaving of three builds, with each possible result. */
function* schedules(steps = [], started = 0, pending = []) {
    if (started === 3 && pending.length === 0) {
        yield steps;
        return;
    }
    if (started < 3)
        yield* schedules([...steps, { kind: "begin" }], started + 1, [...pending, started]);
    for (const build of pending) {
        const rest = pending.filter((other) => other !== build);
        for (const result of results) {
            yield* schedules([...steps, { kind: "finish", build, result }], started, rest);
        }
    }
}
describe("McpToolStatusTracker", () => {
    it("keeps the newest result and publishes each change in every schedule", () => {
        let checked = 0;
        for (const schedule of schedules()) {
            let published = null;
            const tracker = new McpToolStatusTracker(() => (published = tracker.value));
            const reports = [];
            const finished = new Map();
            for (const step of schedule) {
                if (step.kind === "begin") {
                    reports.push(tracker.begin());
                }
                else {
                    const before = { status: tracker.value, gated: tracker.gated };
                    reports[step.build](step.result.status, step.result.gated);
                    finished.set(step.build, step.result);
                    // ObsoleteIgnored: it holds while the newest build is pending too.
                    if (step.build !== reports.length - 1)
                        expect({ status: tracker.value, gated: tracker.gated }).toEqual(before);
                }
                // LatestWins: it holds from the end of the newest build until the next build starts.
                const newest = reports.length - 1;
                if (finished.has(newest))
                    expect({ status: tracker.value, gated: tracker.gated }).toEqual(finished.get(newest));
                expect(published).toEqual(tracker.value);
            }
            checked++;
        }
        expect(checked).toBeGreaterThan(100);
    });
});
//# sourceMappingURL=mcpToolStatus.property.spec.js.map