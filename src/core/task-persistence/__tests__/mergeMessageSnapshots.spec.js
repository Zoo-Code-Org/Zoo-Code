import { ensureMessageIdentifiers, mergeApiMessageSnapshots, mergeClineMessageSnapshots, } from "../mergeMessageSnapshots";
describe("ensureMessageIdentifiers", () => {
    it("assigns the same upgrade identifiers to equivalent legacy snapshots", () => {
        const legacyMessages = [
            { ts: 1, role: "user" },
            { ts: 1, role: "assistant" },
            { role: "user" },
        ];
        const first = ensureMessageIdentifiers(structuredClone(legacyMessages));
        const second = ensureMessageIdentifiers(structuredClone(legacyMessages));
        expect(first.map(({ messageId }) => messageId)).toEqual(second.map(({ messageId }) => messageId));
        expect(new Set(first.map(({ messageId }) => messageId)).size).toBe(3);
    });
    it("assigns unique IDs in a partially upgraded snapshot with an existing legacy ID at the same timestamp", () => {
        const messages = [
            { messageId: "legacy:1:0", ts: 1, role: "user" },
            { ts: 1, role: "assistant" },
        ];
        ensureMessageIdentifiers(messages);
        expect(messages[0].messageId).toBe("legacy:1:0");
        expect(messages[1].messageId).toBe("legacy:1:1");
        expect(new Set(messages.map((m) => m.messageId)).size).toBe(2);
    });
    it("preserves existing messageIds and does not reassign them", () => {
        const messages = [
            { messageId: "stable-id", ts: 1, role: "user" },
        ];
        ensureMessageIdentifiers(messages);
        expect(messages[0].messageId).toBe("stable-id");
    });
    it("uses 'none' as the timestamp key for messages without a ts field", () => {
        const messages = [{ role: "user" }];
        ensureMessageIdentifiers(messages);
        expect(messages[0].messageId).toBe("legacy:none:0");
    });
});
describe("mergeClineMessageSnapshots", () => {
    it("matches many same-timestamp siblings by ID with bounded property reads", () => {
        let reads = 0;
        const existing = Array.from({ length: 3_000 }, (_, i) => ({
            ts: 1,
            type: "say",
            say: "text",
            text: "old",
            get messageId() {
                reads++;
                return `id-${i}`;
            },
        }));
        const incoming = Array.from({ length: 3_000 }, (_, i) => ({
            ts: 1,
            messageId: `id-${2_999 - i}`,
            type: "say",
            say: "text",
            text: "new",
        }));
        const merged = mergeClineMessageSnapshots(existing, incoming);
        expect(merged).toEqual(incoming);
        expect(reads).toBeLessThan(30_000);
    });
    const message = (text, messageId) => ({
        ts: 1,
        type: "say",
        say: "text",
        text,
        ...(messageId === undefined ? {} : { messageId }),
    });
    it.each([
        {
            name: "uses a legacy record when no ID matches",
            existing: [message("unrelated", "disk"), { ...message("legacy"), isAnswered: true }],
            incoming: [message("update", "new")],
            expected: [{ ...message("update", "new"), isAnswered: true }, message("unrelated", "disk")],
        },
        {
            name: "matches a missing incoming ID to a legacy record",
            existing: [message("unrelated", "disk"), { ...message("legacy"), isAnswered: true }],
            incoming: [message("update")],
            expected: [{ ...message("update"), isAnswered: true }, message("unrelated", "disk")],
        },
        {
            name: "consumes duplicate IDs in disk order",
            existing: [message("first", "duplicate"), message("second", "duplicate"), message("third", "duplicate")],
            incoming: [
                { ...message("stale first", "duplicate"), partial: true },
                { ...message("stale second", "duplicate"), partial: true },
            ],
            expected: [message("first", "duplicate"), message("second", "duplicate"), message("third", "duplicate")],
        },
        {
            name: "keeps a non-string disk ID separate from the legacy queue",
            existing: [message("numeric ID", 7), { ...message("legacy"), isAnswered: true }],
            incoming: [message("numeric incoming ID", 7)],
            expected: [{ ...message("numeric incoming ID", 7), isAnswered: true }, message("numeric ID", 7)],
        },
    ])("$name in a same-timestamp group", ({ existing, incoming, expected }) => {
        expect(mergeClineMessageSnapshots(existing, incoming)).toEqual(expected);
    });
    it.each([true, false])("preserves a large disk-only tail without a spread-argument overflow (timestamped=%s)", (timestamped) => {
        const existing = Array.from({ length: 200_000 }, (_, i) => timestamped ? { ts: 1, role: "user", content: String(i) } : { role: "user", content: String(i) });
        const merged = mergeApiMessageSnapshots(existing, []);
        expect(merged).toEqual(existing);
    });
    it("preserves disk-only messages and applies incoming updates in timestamp order", () => {
        const result = mergeClineMessageSnapshots([
            { ts: 1, type: "say", say: "text", text: "old" },
            { ts: 3, type: "say", say: "text", text: "newer disk suffix" },
        ], [
            { ts: 1, type: "say", say: "text", text: "updated" },
            { ts: 2, type: "say", say: "text", text: "incoming" },
        ]);
        expect(result).toEqual([
            expect.objectContaining({ ts: 1, text: "updated" }),
            expect.objectContaining({ ts: 2, text: "incoming" }),
            expect.objectContaining({ ts: 3, text: "newer disk suffix" }),
        ]);
    });
    it("does not regress completed or answered message state", () => {
        const result = mergeClineMessageSnapshots([{ ts: 1, type: "ask", ask: "tool", partial: false, isAnswered: true }], [{ ts: 1, type: "ask", ask: "tool", partial: true, isAnswered: false }]);
        expect(result).toEqual([expect.objectContaining({ ts: 1, partial: false, isAnswered: true })]);
    });
    it("preserves finalized disk text when the incoming match is a stale partial", () => {
        const result = mergeClineMessageSnapshots([{ messageId: "msg-1", ts: 1, type: "say", say: "text", text: "finalized text", partial: false }], [{ messageId: "msg-1", ts: 1, type: "say", say: "text", text: "stale partial", partial: true }]);
        expect(result).toEqual([expect.objectContaining({ ts: 1, text: "finalized text", partial: false })]);
    });
    it("preserves a disk message whose partial field is omitted when the incoming match is a stale partial", () => {
        const result = mergeClineMessageSnapshots([{ messageId: "msg-1", ts: 1, type: "say", say: "text", text: "finalized text" }], [{ messageId: "msg-1", ts: 1, type: "say", say: "text", text: "stale partial", partial: true }]);
        expect(result).toEqual([expect.objectContaining({ ts: 1, text: "finalized text" })]);
    });
    it("keeps incoming completed and answered state when disk state is stale", () => {
        const result = mergeClineMessageSnapshots([{ ts: 1, type: "ask", ask: "tool", partial: true, isAnswered: false }], [{ ts: 1, type: "ask", ask: "tool", partial: false, isAnswered: true }]);
        expect(result).toEqual([expect.objectContaining({ ts: 1, partial: false, isAnswered: true })]);
    });
    it("uses the incoming message when a timestamp is reused for a different message identity", () => {
        expect(mergeClineMessageSnapshots([{ ts: 1, type: "say", say: "text", text: "old" }], [{ ts: 1, type: "ask", ask: "followup", text: "new" }])).toEqual([{ ts: 1, type: "ask", ask: "followup", text: "new" }]);
    });
    it("preserves unrelated messages with the same timestamp", () => {
        expect(mergeClineMessageSnapshots([{ messageId: "disk", ts: 1, type: "say", say: "text", text: "disk message" }], [{ messageId: "incoming", ts: 1, type: "say", say: "text", text: "incoming message" }])).toEqual([
            { messageId: "incoming", ts: 1, type: "say", say: "text", text: "incoming message" },
            { messageId: "disk", ts: 1, type: "say", say: "text", text: "disk message" },
        ]);
    });
    it("keeps a disk childTaskId when the matching incoming message omits the key", () => {
        const result = mergeClineMessageSnapshots([{ messageId: "msg-1", ts: 1, type: "say", say: "subtask_result", text: "done", childTaskId: "child-1" }], [{ messageId: "msg-1", ts: 1, type: "say", say: "subtask_result", text: "done (updated)" }]);
        expect(result).toEqual([expect.objectContaining({ ts: 1, text: "done (updated)", childTaskId: "child-1" })]);
    });
    it("returns incoming data when either snapshot is not an array", () => {
        expect(mergeClineMessageSnapshots(null, [{ ts: 1 }])).toEqual([{ ts: 1 }]);
        expect(mergeClineMessageSnapshots([], "invalid")).toBe("invalid");
    });
});
describe("mergeApiMessageSnapshots", () => {
    it("preserves unrelated messages with the same timestamp", () => {
        expect(mergeApiMessageSnapshots([{ messageId: "disk", role: "user", content: "disk message", ts: 1 }], [{ messageId: "incoming", role: "user", content: "incoming message", ts: 1 }])).toEqual([
            { messageId: "incoming", role: "user", content: "incoming message", ts: 1 },
            { messageId: "disk", role: "user", content: "disk message", ts: 1 },
        ]);
    });
    it("retains equal-timestamp records and keeps tool calls before their results", () => {
        const result = mergeApiMessageSnapshots([
            { role: "assistant", content: "old", ts: 1 },
            { role: "user", content: "same timestamp sibling", ts: 1 },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }], ts: 3 },
        ], [
            { role: "assistant", content: "updated", ts: 1 },
            {
                role: "assistant",
                content: [{ type: "tool_use", id: "call-1", name: "read_file", input: {} }],
                ts: 2,
            },
        ]);
        expect(result).toEqual([
            expect.objectContaining({ role: "assistant", content: "updated", ts: 1 }),
            expect.objectContaining({ role: "user", content: "same timestamp sibling", ts: 1 }),
            expect.objectContaining({ role: "assistant", ts: 2 }),
            expect.objectContaining({ role: "user", ts: 3 }),
        ]);
    });
    it("preserves only the unmatched legacy disk tail", () => {
        const result = mergeApiMessageSnapshots([
            { role: "user", content: "old prefix" },
            { role: "assistant", content: "disk tail" },
        ], [{ role: "user", content: "updated prefix" }]);
        expect(result).toEqual([
            { role: "user", content: "updated prefix" },
            { role: "assistant", content: "disk tail" },
        ]);
    });
    it("keeps all incoming legacy messages when incoming has more than disk", () => {
        const result = mergeApiMessageSnapshots([{ role: "user", content: "disk prefix" }], [
            { role: "user", content: "updated prefix" },
            { role: "assistant", content: "incoming tail" },
        ]);
        expect(result).toEqual([
            { role: "user", content: "updated prefix" },
            { role: "assistant", content: "incoming tail" },
        ]);
    });
    it("linearly interleaves multiple disk-only messages while preserving equal-timestamp siblings", () => {
        const result = mergeApiMessageSnapshots([
            { role: "assistant", content: "disk one", ts: 1 },
            { role: "assistant", content: "matched old two", ts: 2 },
            { role: "user", content: "equal sibling", ts: 2 },
            { role: "assistant", content: "disk three", ts: 3 },
            { role: "assistant", content: "disk five", ts: 5 },
        ], [
            { role: "assistant", content: "incoming two", ts: 2 },
            { role: "assistant", content: "incoming four", ts: 4 },
        ]);
        expect(result).toEqual([
            expect.objectContaining({ content: "disk one", ts: 1 }),
            expect.objectContaining({ content: "incoming two", ts: 2 }),
            expect.objectContaining({ content: "equal sibling", ts: 2 }),
            expect.objectContaining({ content: "disk three", ts: 3 }),
            expect.objectContaining({ content: "incoming four", ts: 4 }),
            expect.objectContaining({ content: "disk five", ts: 5 }),
        ]);
    });
    it("keeps legacy prefixes ahead of newer timestamped messages", () => {
        const result = mergeApiMessageSnapshots([
            { role: "user", content: "legacy prefix" },
            { role: "assistant", content: "disk suffix", ts: 3 },
        ], [
            { role: "user", content: "updated legacy prefix" },
            { role: "assistant", content: "incoming", ts: 2 },
        ]);
        expect(result).toEqual([
            { role: "user", content: "updated legacy prefix" },
            expect.objectContaining({ content: "incoming", ts: 2 }),
            expect.objectContaining({ content: "disk suffix", ts: 3 }),
        ]);
    });
});
//# sourceMappingURL=mergeMessageSnapshots.spec.js.map