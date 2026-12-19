import { MAX_ATTACHED_DURING_ROLLING } from "@roo-code/types";
import { ToolRouter } from "../../services/tools/ToolRouter";
import { buildMcpToolName, isMcpTool, normalizeMcpToolName } from "../../utils/mcp-name";
import { resolveMcpToolFromCatalog } from "../prompts/tools/native-tools/mcp_server";
const SUPPLEMENTAL_K = 7;
const USER_MESSAGE_TAG = "<user_message>";
/** Spec: McpToolSelectionLifecycle. Only current declarations decide availability. */
export class McpToolSelection {
    persist;
    rank;
    epoch;
    lastRankedMessage;
    cursorEpoch;
    names;
    initialized;
    pending;
    scope = [];
    constructor(savedNames, persist, rank = (query, scope, k) => ToolRouter.getInstance().attachInitial(query, scope, k), epoch = 0, lastRankedMessage = -1, cursorEpoch = 0) {
        this.persist = persist;
        this.rank = rank;
        this.epoch = epoch;
        this.lastRankedMessage = lastRankedMessage;
        this.cursorEpoch = cursorEpoch;
        this.names = new Set(savedNames);
        this.initialized = savedNames !== undefined;
    }
    /** Spec: Condense. The next select runs a full rank. */
    reset() {
        this.epoch++;
        this.lastRankedMessage = -1;
        this.names.clear();
        this.initialized = false;
    }
    /** Spec: McpRankCursor. A removal or a stale cursor starts a cursor generation, so a save can move the cursor back. */
    replaceHistory(previousLength, length) {
        const staleCursor = this.lastRankedMessage >= length;
        if (length < previousLength || staleCursor)
            this.cursorEpoch++;
        if (staleCursor)
            this.lastRankedMessage = -1;
    }
    /** limits must come from resolveMcpDynamicLoadSettings. */
    async initialize(scope, limits, taskText, history) {
        await this.serialize(() => {
            this.scope = scope;
            return this.select(scope, limits, taskText.trim(), history);
        });
    }
    /**
     * Spec: Load, LoadAddsNew. Rank the unattached tools of the newest gated build, so attached tools cannot
     * take every slot. With no new match, rank the whole scope to report the attached matches.
     * Returns undefined after a reset. Spec: McpLoadScope.tla. Returns undefined when current turns false,
     * for example after an ungated build or a cancellation.
     */
    async load(query, k, current = () => true) {
        return this.serialize(async () => {
            if (!this.initialized)
                return undefined;
            const epoch = this.epoch;
            const live = () => this.epoch === epoch && current();
            const scope = this.scope;
            const unattached = scope.filter((tool) => !this.names.has(toolName(tool)));
            const newMatches = await this.rank(query, unattached, k);
            const ranked = newMatches.length > 0 ? newMatches : await this.rank(query, scope, k);
            if (!live())
                return undefined;
            const firstByName = new Map();
            for (const tool of scope)
                if (!firstByName.has(toolName(tool)))
                    firstByName.set(toolName(tool), tool);
            const matches = ranked.flatMap((name) => {
                const tool = firstByName.get(name);
                return tool ? [{ name, description: tool.description, added: !this.names.has(name) }] : [];
            });
            for (const match of matches)
                this.names.add(match.name);
            if (matches.some((match) => match.added))
                await this.persist();
            return live() ? matches : undefined;
        });
    }
    async serialize(work) {
        while (this.pending)
            await this.pending;
        const run = work();
        this.pending = run;
        try {
            return await run;
        }
        finally {
            this.pending = undefined;
        }
    }
    async select(scope, limits, taskText, history) {
        const { epoch, cursorEpoch } = this;
        let rankedMessage = this.lastRankedMessage;
        const catalog = buildCatalog(scope);
        if (catalog.length === 0 && !this.initialized)
            return;
        const selected = new Set(this.names);
        recoverSinceLastSummary(selected, catalog, history);
        const fullRank = !this.initialized || (this.names.size > 0 && !catalog.some((entry) => this.names.has(entry.name)));
        const { messageIndex, text, turnsSinceSummary } = readUserHistory(history);
        const query = text || (fullRank ? taskText : "");
        const { initialK, searchTurns } = limits;
        const supplement = !fullRank &&
            searchTurns > 1 &&
            query !== "" &&
            messageIndex !== this.lastRankedMessage &&
            turnsSinceSummary <= searchTurns;
        if (fullRank || supplement) {
            const k = fullRank ? initialK : this.supplementalK(selected.size);
            const candidates = fullRank ? scope : scope.filter((tool) => !selected.has(toolName(tool)));
            if (k > 0) {
                const ranked = await this.rankCandidates(candidates, query, k);
                if (this.epoch !== epoch || this.cursorEpoch !== cursorEpoch)
                    return;
                for (const name of ranked)
                    selected.add(name);
            }
            rankedMessage = messageIndex;
        }
        if (this.initialized && selected.size === this.names.size && rankedMessage === this.lastRankedMessage)
            return;
        for (const name of selected)
            this.names.add(name);
        this.lastRankedMessage = rankedMessage;
        this.initialized = true;
        await this.persist();
    }
    /** Spec: CapTo. The room is 0 when initialK already exceeds the cap. */
    supplementalK(selectedCount) {
        const room = Math.max(0, MAX_ATTACHED_DURING_ROLLING - selectedCount);
        if (room < SUPPLEMENTAL_K) {
            console.warn(`[McpToolSelection] Attach cap ${MAX_ATTACHED_DURING_ROLLING} reached; supplement limited to ${room}`);
        }
        return Math.min(SUPPLEMENTAL_K, room);
    }
    /** Spec: InitialRank ranks the whole scope. SupplementalRank ranks the unselected tools. */
    async rankCandidates(candidates, query, k) {
        if (candidates.length === 0)
            return [];
        if (query)
            return this.rank(query, candidates, k);
        return [...new Set(candidates.map(toolName))].slice(0, k);
    }
}
const toolName = (tool) => buildMcpToolName(tool.serverName, tool.toolName);
function buildCatalog(scope) {
    return scope.map((tool) => ({
        name: toolName(tool),
        serverName: tool.serverName,
        tool: { name: tool.toolName },
    }));
}
/** Re-resolves tool names from tool_use blocks the model still sees after the last condensation. */
function recoverSinceLastSummary(additions, catalog, history) {
    for (let i = history.length - 1; i >= 0 && !history[i].isSummary; i--) {
        const message = history[i];
        if (message.role !== "assistant" || !Array.isArray(message.content))
            continue;
        for (const block of message.content) {
            if (block.type === "tool_use" && typeof block.name === "string" && isMcpTool(block.name)) {
                const resolved = resolveMcpToolFromCatalog(catalog, block.name);
                additions.add(resolved?.name ?? normalizeMcpToolName(block.name));
            }
        }
    }
}
/** Spec: InWindow. Count turns after the summary, but allow an earlier user message to supply the query. */
function readUserHistory(history) {
    let messageIndex = -1;
    let text = "";
    let turnsSinceSummary = 0;
    let seenSummary = false;
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].isSummary) {
            seenSummary = true;
        }
        else {
            const candidate = userText(history[i]);
            if (candidate) {
                if (messageIndex === -1) {
                    messageIndex = i;
                    text = candidate;
                }
                if (!seenSummary)
                    turnsSinceSummary++;
            }
        }
        if (seenSummary && messageIndex !== -1)
            break;
    }
    return { messageIndex, text, turnsSinceSummary };
}
/** Task.userInputContent starts each user text block with the tag. Tool results and file contents are not user text. */
function userText(message) {
    if (message.role !== "user")
        return undefined;
    return textBlocks(message.content)
        .filter((text) => text.startsWith(USER_MESSAGE_TAG))
        .pop()
        ?.trim();
}
function textBlocks(content) {
    if (typeof content === "string")
        return [content];
    return content.flatMap((block) => (block.type === "text" ? [block.text] : []));
}
//# sourceMappingURL=mcpToolSelection.js.map