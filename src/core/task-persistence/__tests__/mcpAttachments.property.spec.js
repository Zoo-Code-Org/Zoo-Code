import { computeHistoryDelta, mergeHistoryDelta } from "../taskStoreConcurrency";
it("never removes a committed MCP name through any pair of delayed snapshots", () => {
    // MCP attachment union in check-task-store-concurrency.ts: late successful writes retain
    // every name already committed under the disk lock.
    const subsets = [[], ["mcp--catalog--a"], ["mcp--catalog--b"], ["mcp--catalog--a", "mcp--catalog--b"]];
    const base = { id: "task", number: 1, ts: 1, task: "search", tokensIn: 0, tokensOut: 0, totalCost: 0 };
    for (const first of subsets) {
        for (const second of subsets) {
            let disk = base;
            const committed = new Set();
            for (const snapshot of [first, second]) {
                const incoming = { ...base, attachedMcpToolNames: snapshot };
                disk = mergeHistoryDelta(disk, incoming, { attachedMcpToolNames: snapshot });
                for (const name of snapshot)
                    committed.add(name);
                expect(new Set(disk.attachedMcpToolNames)).toEqual(committed);
            }
        }
    }
});
it("keeps only current generation names through every order of reset and delayed saves", () => {
    const base = {
        id: "task",
        number: 1,
        ts: 1,
        task: "search",
        tokensIn: 0,
        tokensOut: 0,
        totalCost: 0,
        attachedMcpToolNames: ["mcp--catalog--old"],
        mcpToolSelectionMessageIndex: 4,
    };
    const snapshots = [
        { ...base, mcpToolSelectionEpoch: 1, mcpToolSelectionMessageIndex: -1, attachedMcpToolNames: undefined },
        {
            ...base,
            mcpToolSelectionEpoch: 1,
            mcpToolSelectionMessageIndex: 0,
            attachedMcpToolNames: ["mcp--catalog--new"],
        },
        { ...base, attachedMcpToolNames: ["mcp--catalog--stale"] },
    ];
    for (const first of snapshots)
        for (const second of snapshots)
            for (const third of snapshots) {
                let disk = base;
                let epoch = 0;
                let cursor = 4;
                let names = new Set(base.attachedMcpToolNames);
                for (const snapshot of [first, second, third]) {
                    const nextEpoch = snapshot.mcpToolSelectionEpoch ?? 0;
                    if (nextEpoch > epoch) {
                        epoch = nextEpoch;
                        names = new Set();
                        cursor = -1;
                    }
                    if (nextEpoch === epoch) {
                        cursor = Math.max(cursor, snapshot.mcpToolSelectionMessageIndex ?? -1);
                        for (const name of snapshot.attachedMcpToolNames ?? [])
                            names.add(name);
                    }
                    // Each host can retain the original cache after another host commits.
                    disk = mergeHistoryDelta(disk, snapshot, computeHistoryDelta(base, snapshot));
                    expect(disk.mcpToolSelectionEpoch ?? 0).toBe(epoch);
                    expect(disk.mcpToolSelectionMessageIndex ?? -1).toBe(cursor);
                    expect(new Set(disk.attachedMcpToolNames)).toEqual(names);
                }
            }
});
// MergeValid: invalid disk cursors cannot remove a valid snapshot cursor.
it.each([undefined, null, "bad", "99", {}, [], -2, 0.5, NaN, Infinity, -1, 0, 4])("preserves valid snapshot cursors when the raw disk cursor is %j", (rawCursor) => {
    const base = {
        id: "cursor",
        number: 1,
        ts: 1,
        task: "search",
        tokensIn: 0,
        tokensOut: 0,
        totalCost: 0,
    };
    for (const snapshotCursor of [-1, 0, 2, 5]) {
        const incoming = { ...base, mcpToolSelectionMessageIndex: snapshotCursor };
        const disk = { ...base, mcpToolSelectionMessageIndex: rawCursor };
        const result = mergeHistoryDelta(disk, incoming, computeHistoryDelta(base, incoming));
        const valid = typeof rawCursor === "number" && Number.isInteger(rawCursor) && rawCursor >= -1;
        expect(result.mcpToolSelectionMessageIndex).toBe(valid ? Math.max(rawCursor, snapshotCursor) : snapshotCursor);
    }
});
// McpRankCursor SavedCursor and PeerKept: the cursor generation orders cursors and never replaces names.
it("orders cursors by cursor generation and keeps same-epoch names", () => {
    const base = { id: "task", number: 1, ts: 1, task: "search", tokensIn: 0, tokensOut: 0, totalCost: 0 };
    for (const rawDiskGeneration of [undefined, "bad", 0, 1, 2])
        for (const snapshotGeneration of [0, 1, 2])
            for (const diskCursor of [-1, 1, 4])
                for (const snapshotCursor of [-1, 0, 3]) {
                    const disk = {
                        ...base,
                        attachedMcpToolNames: ["mcp--peer--a"],
                        mcpToolSelectionMessageIndex: diskCursor,
                        mcpToolSelectionCursorEpoch: rawDiskGeneration,
                    };
                    const incoming = {
                        ...base,
                        attachedMcpToolNames: ["mcp--local--b"],
                        mcpToolSelectionMessageIndex: snapshotCursor,
                        mcpToolSelectionCursorEpoch: snapshotGeneration,
                    };
                    const result = mergeHistoryDelta(disk, incoming, computeHistoryDelta(base, incoming));
                    const diskGeneration = typeof rawDiskGeneration === "number" ? rawDiskGeneration : 0;
                    const expected = snapshotGeneration < diskGeneration
                        ? diskCursor
                        : snapshotGeneration > diskGeneration
                            ? snapshotCursor
                            : Math.max(diskCursor, snapshotCursor);
                    expect(result.mcpToolSelectionMessageIndex).toBe(expected);
                    expect(result.attachedMcpToolNames).toEqual(["mcp--peer--a", "mcp--local--b"]);
                }
});
//# sourceMappingURL=mcpAttachments.property.spec.js.map