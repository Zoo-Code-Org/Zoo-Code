import { describe, expect, it } from "vitest";
import { PRUNE_KEEP_RECENT_TOOL_RESULTS, PRUNE_MAX_OLD_TOOL_RESULT_CHARS, PRUNE_MIN_OLD_TOOL_RESULT_CHARS, PRUNE_TOTAL_OLD_TOOL_RESULT_CHARS, pruneOldToolResults, } from "../pruneToolResults";
function toolResultMessage(id, content, ts) {
    return {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content }],
        ts,
    };
}
describe("pruneOldToolResults", () => {
    it("bounds only older oversized tool results and keeps recent results intact", () => {
        const big = "x".repeat(PRUNE_MAX_OLD_TOOL_RESULT_CHARS + 5000);
        const messages = [];
        for (let i = 0; i < PRUNE_KEEP_RECENT_TOOL_RESULTS + 1; i++) {
            messages.push(toolResultMessage(`call_${i}`, `${i}:${big}`, i));
        }
        messages.push({ role: "assistant", content: [{ type: "text", text: "ok" }], ts: 99 });
        const pruned = pruneOldToolResults(messages);
        const oldBlock = pruned[0].content[0];
        expect(oldBlock.content.length).toBeLessThanOrEqual(PRUNE_MAX_OLD_TOOL_RESULT_CHARS);
        expect(oldBlock.content).toContain("characters pruned from older tool output");
        expect(oldBlock.content).toContain("0:");
        for (let i = 1; i < PRUNE_KEEP_RECENT_TOOL_RESULTS + 1; i++) {
            const block = pruned[i].content[0];
            expect(block.content).toBe(`${i}:${big}`);
        }
        // stored history must remain untouched
        expect(messages[0].content[0].content).toBe(`0:${big}`);
    });
    it("does not duplicate markers when called again on already pruned history", () => {
        const big = "y".repeat(PRUNE_MAX_OLD_TOOL_RESULT_CHARS + 1000);
        const messages = [1, 2, 3, 4].map((i) => toolResultMessage(`call_${i}`, big, i));
        messages.push(toolResultMessage("call_5", "small", 5));
        const once = pruneOldToolResults(messages);
        const twice = pruneOldToolResults(once);
        const text = twice[0].content[0].content;
        expect(text.match(/characters pruned from older tool output/g)?.length).toBe(1);
    });
    it("supports text-only array tool-result content", () => {
        const big = "z".repeat(PRUNE_MAX_OLD_TOOL_RESULT_CHARS + 2000);
        const messages = [1, 2, 3, 4].map((i) => toolResultMessage(`call_${i}`, [
            { type: "text", text: big },
            { type: "text", text: "tail" },
        ], i));
        messages.push(toolResultMessage("call_5", "recent", 5));
        const pruned = pruneOldToolResults(messages);
        const content = pruned[0].content[0].content;
        expect(content.length).toBeLessThanOrEqual(PRUNE_MAX_OLD_TOOL_RESULT_CHARS);
    });
    it("bounds the combined size of all older results by the total budget", () => {
        const perResult = 5000;
        const totalBudget = PRUNE_TOTAL_OLD_TOOL_RESULT_CHARS;
        const oldCount = 20;
        const messages = [];
        for (let i = 0; i < oldCount + PRUNE_KEEP_RECENT_TOOL_RESULTS; i++) {
            messages.push(toolResultMessage(`call_${i}`, "w".repeat(perResult), i));
        }
        const pruned = pruneOldToolResults(messages);
        let oldTotal = 0;
        for (let i = 0; i < oldCount; i++) {
            const block = pruned[i].content[0];
            oldTotal += block.content.length;
            expect(block.content.length).toBeLessThanOrEqual(Math.max(PRUNE_MIN_OLD_TOOL_RESULT_CHARS, Math.floor(totalBudget / oldCount)));
            expect(block.content).toContain("characters pruned from older tool output");
        }
        expect(oldTotal).toBeLessThanOrEqual(totalBudget);
        // The newest results stay intact.
        for (let i = oldCount; i < oldCount + PRUNE_KEEP_RECENT_TOOL_RESULTS; i++) {
            const block = pruned[i].content[0];
            expect(block.content).toBe("w".repeat(perResult));
        }
    });
    it("honors an explicit total budget and never trims below the per-result floor", () => {
        const messages = [1, 2, 3, 4, 5, 6].map((i) => toolResultMessage(`call_${i}`, "q".repeat(4000), i));
        const pruned = pruneOldToolResults(messages, { keepRecent: 1, totalBudgetChars: 1000 });
        const oldBlock = pruned[0].content[0];
        expect(oldBlock.content.length).toBeLessThanOrEqual(PRUNE_MIN_OLD_TOOL_RESULT_CHARS);
        // Each older result stays at or above the floor (never empty).
        for (let i = 0; i < 5; i++) {
            const block = pruned[i].content[0];
            expect(block.content.length).toBeGreaterThanOrEqual(PRUNE_MIN_OLD_TOOL_RESULT_CHARS);
        }
    });
    it("does not grow already-pruned blocks on repeated calls", () => {
        const messages = [1, 2, 3, 4, 5, 6].map((i) => toolResultMessage(`call_${i}`, "r".repeat(1500), i));
        const once = pruneOldToolResults(messages, { keepRecent: 1, totalBudgetChars: 2000 });
        const twice = pruneOldToolResults(once, { keepRecent: 1, totalBudgetChars: 2000 });
        for (let i = 0; i < 5; i++) {
            const before = once[i].content[0].content;
            const after = twice[i].content[0].content;
            expect(after.length).toBeLessThanOrEqual(before.length);
            expect(after.match(/characters pruned from older tool output/g)?.length).toBeLessThanOrEqual(1);
        }
    });
});
//# sourceMappingURL=pruneToolResults.spec.js.map