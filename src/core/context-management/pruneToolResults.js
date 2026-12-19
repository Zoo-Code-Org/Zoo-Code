export const PRUNE_KEEP_RECENT_TOOL_RESULTS = 4;
export const PRUNE_MAX_OLD_TOOL_RESULT_CHARS = 6000;
/** Total size budget for all pruned (older) tool results after the newest `keepRecent` ones. */
export const PRUNE_TOTAL_OLD_TOOL_RESULT_CHARS = 40_000;
/** Lower bound per old result so a block keeps a readable head/tail snippet. */
export const PRUNE_MIN_OLD_TOOL_RESULT_CHARS = 400;
const PRUNE_MARKER_RE = /\n\n\[\.\.\. [\d,]+ characters pruned from older tool output; re-read the file or rerun the command if needed \.\.\.\]\n\n/;
function trimToolOutput(text, maxChars) {
    // Already-pruned text keeps a single marker: strip it before re-measuring so a
    // second pass never stacks markers.
    const existingMarker = text.match(PRUNE_MARKER_RE);
    const body = existingMarker ? text.replace(PRUNE_MARKER_RE, "") : text;
    if (body.length <= maxChars) {
        return existingMarker ? text : body;
    }
    const marker = (removed) => `\n\n[... ${removed.toLocaleString("en-US")} characters pruned from older tool output; re-read the file or rerun the command if needed ...]\n\n`;
    const keep = Math.max(0, maxChars - marker(body.length).length);
    let head = body.slice(0, Math.ceil(keep / 2));
    let tail = body.slice(body.length - Math.floor(keep / 2));
    if (head.length > 0 && (head.charCodeAt(head.length - 1) & 0xfc00) === 0xd800) {
        head = head.slice(0, -1);
    }
    if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) {
        tail = tail.slice(1);
    }
    const removed = body.length - head.length - tail.length;
    return `${head}${marker(removed)}${tail}`;
}
function getToolResultText(block) {
    const raw = block.content;
    if (typeof raw === "string") {
        return raw;
    }
    if (Array.isArray(raw) && raw.every((part) => part.type === "text")) {
        return raw.map((part) => part.text ?? "").join("\n");
    }
    return undefined;
}
/**
 * Creates an API-only history view with the oldest tool results bounded in size.
 * The newest tool results stay byte-for-byte intact so the agent can keep working
 * with what it just read; stored task history is never mutated.
 *
 * Two bounds apply to results older than `keepRecent`:
 * - each result is trimmed to `maxChars`;
 * - if their combined size still exceeds `totalBudgetChars`, every older result
 *   is trimmed further (fair share of the budget, never below
 *   `PRUNE_MIN_OLD_TOOL_RESULT_CHARS`) so long sessions cannot grow the prompt
 *   without bound between condensations.
 */
export function pruneOldToolResults(messages, options = {}) {
    const keepRecent = Math.max(0, options.keepRecent ?? PRUNE_KEEP_RECENT_TOOL_RESULTS);
    const maxChars = Math.max(256, options.maxChars ?? PRUNE_MAX_OLD_TOOL_RESULT_CHARS);
    const totalBudgetChars = Math.max(PRUNE_MIN_OLD_TOOL_RESULT_CHARS * 2, options.totalBudgetChars ?? PRUNE_TOTAL_OLD_TOOL_RESULT_CHARS);
    const toPrune = new Set();
    let seen = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== "user" || !Array.isArray(message.content)) {
            continue;
        }
        for (const block of message.content) {
            if (block.type !== "tool_result") {
                continue;
            }
            seen++;
            if (seen > keepRecent) {
                toPrune.add(block);
            }
        }
    }
    if (toPrune.size === 0) {
        return messages;
    }
    // Total budget pass: if pruned blocks together exceed the budget, every block
    // gets an equal share (bounded by maxChars and the per-result floor).
    let totalOldChars = 0;
    for (const message of messages) {
        if (message.role !== "user" || !Array.isArray(message.content))
            continue;
        for (const block of message.content) {
            if (block.type !== "tool_result" || !toPrune.has(block))
                continue;
            const text = getToolResultText(block);
            if (text !== undefined) {
                totalOldChars += text.length;
            }
        }
    }
    const perBlockLimit = totalOldChars > totalBudgetChars
        ? Math.min(maxChars, Math.max(PRUNE_MIN_OLD_TOOL_RESULT_CHARS, Math.floor(totalBudgetChars / Math.max(1, toPrune.size))))
        : maxChars;
    let changed = false;
    const pruned = messages.map((message) => {
        if (message.role !== "user" || !Array.isArray(message.content)) {
            return message;
        }
        let messageChanged = false;
        const content = message.content.map((block) => {
            if (block.type !== "tool_result" || !toPrune.has(block)) {
                return block;
            }
            const raw = block.content;
            if (typeof raw === "string") {
                if (raw.length <= perBlockLimit) {
                    return block;
                }
                messageChanged = true;
                return { ...block, content: trimToolOutput(raw, perBlockLimit) };
            }
            if (Array.isArray(raw) && raw.every((part) => part.type === "text")) {
                const text = raw.map((part) => part.text ?? "").join("\n");
                if (text.length <= perBlockLimit) {
                    return block;
                }
                messageChanged = true;
                return { ...block, content: trimToolOutput(text, perBlockLimit) };
            }
            return block;
        });
        if (!messageChanged) {
            return message;
        }
        changed = true;
        return { ...message, content };
    });
    return changed ? pruned : messages;
}
//# sourceMappingURL=pruneToolResults.js.map