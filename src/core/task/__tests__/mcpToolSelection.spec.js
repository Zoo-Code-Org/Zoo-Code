import { DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS } from "@roo-code/types";
import { McpToolSelection } from "../mcpToolSelection";
import { ToolRouter } from "../../../services/tools/ToolRouter";
import { buildMcpToolName } from "../../../utils/mcp-name";
const limits = (initialK) => ({ initialK, searchTurns: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS });
const tools = ["a", "b"].map((toolName) => ({ serverName: "catalog", toolName, description: "search" }));
const names = tools.map((tool) => buildMcpToolName(tool.serverName, tool.toolName));
const scopes = [[], [tools[0]], [tools[1]], tools];
const selections = [undefined, [], [names[0]], [names[1]], names];
afterEach(() => vi.restoreAllMocks());
describe("MCP selection scope invariant", () => {
    it.each(["mcp--catalog--get-info", "mcp--catalog--get_info", "mcp__catalog__get_info"].flatMap((historical) => [[], ["get-info"], ["get_info"], ["get-info", "get_info"]].map((toolNames) => ({ historical, toolNames }))))("resolves history $historical against $toolNames and retains names on reconnection", async ({ historical, toolNames }) => {
        const scope = [tools[0], ...toolNames.map((toolName) => ({ ...tools[0], toolName }))];
        const rank = vi.fn();
        const persist = vi.fn().mockResolvedValue(undefined);
        const selection = new McpToolSelection([names[0]], persist, rank);
        const history = [
            {
                role: "assistant",
                content: [{ type: "tool_use", id: "historical", name: historical, input: {} }],
            },
        ];
        await selection.initialize(scope, limits(1), "search", history);
        const canonicalNames = toolNames.map((toolName) => buildMcpToolName("catalog", toolName));
        const expected = canonicalNames.includes(historical)
            ? historical
            : toolNames.length === 1
                ? canonicalNames[0]
                : historical.replace(/__/g, "--");
        expect([...selection.names]).toEqual([names[0], expected]);
        expect(persist).toHaveBeenCalledTimes(1);
        if (toolNames.length === 0) {
            await selection.initialize([tools[0], { ...tools[0], toolName: "get-info" }], limits(1), "search", history);
            expect(selection.names.has("mcp--catalog--get-info")).toBe(true);
            expect(selection.names.has(expected)).toBe(true);
        }
        expect(rank).not.toHaveBeenCalled();
    });
    it("keeps names and supplies a live selection through every pair of scopes", async () => {
        for (const saved of selections) {
            for (const first of scopes) {
                for (const second of scopes) {
                    const persist = vi.fn().mockResolvedValue(undefined);
                    const selection = new McpToolSelection(saved, persist);
                    for (const scope of [first, second]) {
                        const before = [...selection.names];
                        await selection.initialize(scope, limits(1), "search", []);
                        for (const name of before)
                            expect(selection.names.has(name)).toBe(true);
                        if (saved?.length !== 0 && scope.length > 0) {
                            expect(scope.some((tool) => selection.names.has(buildMcpToolName(tool.serverName, tool.toolName)))).toBe(true);
                        }
                    }
                }
            }
        }
    });
    it("checks a waiting caller's scope after an earlier rank completes", async () => {
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial").mockReturnValueOnce(gate);
        const persist = vi.fn().mockResolvedValue(undefined);
        const selection = new McpToolSelection(undefined, persist);
        const first = selection.initialize([tools[0]], limits(1), "search", []);
        const second = selection.initialize([tools[1]], limits(1), "search", []);
        release([names[0]]);
        await Promise.all([first, second]);
        expect(rank).toHaveBeenCalledTimes(2);
        expect([...selection.names]).toEqual(names);
    });
    it.each([false, true])("rechecks live scope after initialization (blank task: %s)", async (blank) => {
        const persist = vi.fn().mockResolvedValue(undefined);
        const selection = new McpToolSelection(undefined, persist);
        await selection.initialize([tools[0]], limits(1), blank ? "" : "search", []);
        await selection.initialize([tools[1]], limits(1), blank ? "" : "search", []);
        expect([...selection.names]).toEqual(names);
        expect(persist).toHaveBeenCalledTimes(2);
    });
    it("preserves an explicit empty selection without ranking", async () => {
        const rank = vi.spyOn(ToolRouter.getInstance(), "attachInitial");
        const selection = new McpToolSelection([], vi.fn());
        await selection.initialize(tools, limits(1), "search", []);
        expect(rank).not.toHaveBeenCalled();
        expect([...selection.names]).toEqual([]);
    });
});
describe("ranking on the latest user message", () => {
    const jiraTools = ["search", "get"].map((t) => ({
        serverName: "jira",
        toolName: t,
        description: "jira",
    }));
    const slackTools = ["read", "send"].map((t) => ({
        serverName: "slack",
        toolName: t,
        description: "slack",
    }));
    const allTools = [...jiraTools, ...slackTools];
    const jiraNames = jiraTools.map((t) => buildMcpToolName(t.serverName, t.toolName));
    const slackNames = slackTools.map((t) => buildMcpToolName(t.serverName, t.toolName));
    const tagged = (text) => `<user_message>\n${text}\n</user_message>`;
    const userTurn = (text) => ({ role: "user", content: [{ type: "text", text: tagged(text) }] });
    const toolTurn = (tag) => ({
        role: "user",
        content: [
            { type: "tool_result", tool_use_id: tag, content: "ok" },
            { type: "text", text: `<environment_details>\n${tag}\n</environment_details>` },
        ],
    });
    const usedTool = (name) => ({
        role: "assistant",
        content: [{ type: "tool_use", id: name, name, input: {} }],
    });
    const summary = { role: "user", content: [{ type: "text", text: tagged("summary") }], isSummary: true };
    function setup(saved, searchTurns = DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS) {
        const rank = vi.fn();
        const selection = new McpToolSelection(saved, vi.fn().mockResolvedValue(undefined), rank);
        const select = (history) => selection.initialize(allTools, { initialK: 5, searchTurns }, "search jira tickets", history);
        return { rank, selection, select };
    }
    it("derives the query and search window independently across bounded histories", async () => {
        const inputs = ["jira", "slack", "summary", "tool"];
        const histories = [
            [],
            ...inputs.map((a) => [a]),
            ...inputs.flatMap((a) => inputs.flatMap((b) => inputs.map((c) => [a, b, c]))),
        ];
        for (const entries of histories) {
            const history = entries.map((entry) => entry === "summary" ? summary : entry === "tool" ? toolTurn("result") : userTurn(entry));
            const users = entries.filter((entry) => entry === "jira" || entry === "slack");
            const latest = users.at(-1);
            const turns = entries
                .slice(entries.lastIndexOf("summary") + 1)
                .filter((entry) => entry === "jira" || entry === "slack").length;
            for (const saved of [undefined, jiraNames])
                for (const searchTurns of [1, 2]) {
                    const { rank, select } = setup(saved, searchTurns);
                    rank.mockResolvedValue([]);
                    await select(history);
                    const expectedQuery = latest ? tagged(latest) : "search jira tickets";
                    const expected = saved === undefined
                        ? [[expectedQuery, allTools, 5]]
                        : searchTurns > 1 && latest && turns <= searchTurns
                            ? [[expectedQuery, slackTools, 7]]
                            : [];
                    expect(rank.mock.calls).toEqual(expected);
                }
        }
    });
    // WindowReachable: window 1 keeps the initial topic after a summary; window 2 can add the new topic.
    it.each([1, 2])("keeps the topic contract after condensation with window %s", async (searchTurns) => {
        const { rank, selection, select } = setup(undefined, searchTurns);
        rank.mockResolvedValue(jiraNames);
        await select([userTurn("jira")]);
        selection.reset();
        await select([userTurn("jira"), summary]);
        expect([...selection.names]).toEqual(jiraNames);
        rank.mockResolvedValue(slackNames);
        await select([userTurn("jira"), summary, userTurn("slack")]);
        expect([...selection.names]).toEqual(searchTurns === 1 ? jiraNames : [...jiraNames, ...slackNames]);
        expect(rank).toHaveBeenCalledTimes(searchTurns === 1 ? 2 : 3);
    });
    it.each([undefined, []])("saves an empty initial rank only when selection is absent (%s)", async (saved) => {
        const persist = vi.fn(async () => { });
        const rank = vi.fn(async () => []);
        const selection = new McpToolSelection(saved, persist, rank);
        await selection.initialize(allTools, limits(5), "jira", []);
        expect(selection.initialized).toBe(true);
        expect([...selection.names]).toEqual([]);
        expect(persist).toHaveBeenCalledTimes(saved === undefined ? 1 : 0);
    });
    it("supplements once per new user message and ignores tool-result turns", async () => {
        const { rank, selection, select } = setup();
        rank.mockResolvedValueOnce(jiraNames).mockResolvedValueOnce(slackNames);
        await select([userTurn("search jira tickets")]);
        const history = [userTurn("search jira tickets"), userTurn("check slack messages")];
        await select(history);
        await select([...history, toolTurn("turn-1")]);
        await select([...history, toolTurn("turn-1"), toolTurn("turn-2")]);
        expect(rank.mock.calls).toEqual([
            [tagged("search jira tickets"), allTools, 5],
            [tagged("check slack messages"), slackTools, 7],
        ]);
        expect([...selection.names]).toEqual([...jiraNames, ...slackNames]);
    });
    it.each([2, 3, 7])("ranks identical text once per message across %s turns", async (count) => {
        const scope = Array.from({ length: 60 }, (_, i) => ({ ...tools[0], toolName: `tool_${i}` }));
        const rank = vi.fn(async (_query, candidates, k) => candidates.slice(0, k).map((tool) => buildMcpToolName(tool.serverName, tool.toolName)));
        const selection = new McpToolSelection(undefined, async () => { }, rank);
        const history = [];
        for (let turn = 1; turn <= count; turn++) {
            history.push(userTurn("continue"));
            await selection.initialize(scope, limits(1), "continue", history);
            await selection.initialize(scope, limits(1), "continue", [...history, toolTurn(`${turn}`)]);
            expect(rank).toHaveBeenCalledTimes(turn);
            expect(selection.names.size).toBe(1 + 7 * (turn - 1));
        }
    });
    it("uses the task text only for the first rank of a history without user text", async () => {
        const { rank, select } = setup();
        rank.mockResolvedValueOnce(jiraNames);
        await select([]);
        await select([toolTurn("turn-1")]);
        expect(rank.mock.calls).toEqual([["search jira tickets", allTools, 5]]);
    });
    it("supplements on a follow-up answer", async () => {
        const { rank, select } = setup(jiraNames);
        rank.mockResolvedValueOnce(slackNames);
        const answer = {
            role: "user",
            content: [
                { type: "tool_result", tool_use_id: "ask", content: [{ type: "text", text: tagged("slack") }] },
                { type: "text", text: tagged("slack") },
            ],
        };
        await select([userTurn("search jira tickets"), answer, toolTurn("turn-1")]);
        expect(rank.mock.calls).toEqual([[tagged("slack"), slackTools, 7]]);
    });
    // Review PR 2323 discussion_r4779685211: tool output does not use the search window.
    it.each([
        tagged("read jira"),
        `File: notes.md\n${tagged("read jira")}`,
        [{ type: "text", text: tagged("read jira") }],
        [{ type: "text", text: `File: notes.md\n${tagged("read jira")}` }],
    ])("does not count tool output %j as a user message", async (output) => {
        const { rank, select } = setup(jiraNames, 2);
        rank.mockResolvedValue([]);
        const toolOutput = {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "read", content: output }],
        };
        const mention = {
            role: "user",
            content: [
                { type: "text", text: tagged("check slack") },
                { type: "text", text: `[read_file for 'notes.md']\n${tagged("read jira")}` },
            ],
        };
        await select([userTurn("search jira tickets"), toolOutput, mention]);
        expect(rank.mock.calls).toEqual([[tagged("check slack"), slackTools, 7]]);
    });
    it("supplements on resume with a new user message", async () => {
        const { rank, selection, select } = setup(jiraNames);
        rank.mockResolvedValueOnce(slackNames);
        await select([userTurn("now check slack")]);
        expect(rank).toHaveBeenCalledWith(tagged("now check slack"), slackTools, 7);
        expect([...selection.names]).toEqual([...jiraNames, ...slackNames]);
    });
    it("re-ranks the latest real user message after reset and drops tools used before the summary", async () => {
        const { rank, selection, select } = setup([...jiraNames, slackNames[0]]);
        rank.mockResolvedValueOnce([slackNames[1]]);
        selection.reset();
        await select([userTurn("search jira tickets"), usedTool(jiraNames[0]), userTurn("send a slack dm"), summary]);
        expect(rank).toHaveBeenCalledWith(tagged("send a slack dm"), allTools, 5);
        expect([...selection.names]).toEqual([slackNames[1]]);
    });
    it("recovers tools used after the summary", async () => {
        const { rank, selection, select } = setup();
        rank.mockResolvedValueOnce([]);
        await select([usedTool(jiraNames[0]), summary, usedTool(slackNames[0])]);
        expect([...selection.names]).toEqual([slackNames[0]]);
    });
    it("stops supplementing after searchTurns user turns and restarts after a summary", async () => {
        const { rank, select } = setup(jiraNames, 2);
        rank.mockResolvedValue([]);
        const turns = ["one", "two", "three"].map(userTurn);
        await select(turns.slice(0, 2));
        await select(turns);
        await select([...turns, summary, userTurn("four")]);
        expect(rank.mock.calls.map(([query]) => query)).toEqual([tagged("two"), tagged("four")]);
    });
    it("does not supplement after the task message when searchTurns is 1", async () => {
        const { rank, select } = setup();
        rank.mockResolvedValueOnce(jiraNames).mockResolvedValue([]);
        await select([userTurn("search jira tickets")]);
        await select([userTurn("search jira tickets"), userTurn("check slack")]);
        expect(rank.mock.calls.map(([query]) => query)).toEqual([tagged("search jira tickets"), tagged("check slack")]);
        const sticky = setup(undefined, 1);
        sticky.rank.mockResolvedValueOnce(jiraNames);
        await sticky.select([userTurn("search jira tickets")]);
        await sticky.select([userTurn("search jira tickets"), userTurn("check slack")]);
        expect(sticky.rank.mock.calls.map(([query]) => query)).toEqual([tagged("search jira tickets")]);
    });
    it.each([
        { saved: 10, k: 7, warned: false },
        { saved: 58, k: 2, warned: true },
        { saved: 60, k: 0, warned: true },
        { saved: 70, k: 0, warned: true },
    ])("limits a supplement to the room under the attach cap ($saved saved)", async ({ saved, k, warned }) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
        const fillers = Array.from({ length: saved - jiraNames.length }, (_, i) => `mcp--other--t${i}`);
        const { rank, selection, select } = setup([...jiraNames, ...fillers]);
        rank.mockResolvedValue(slackNames.slice(0, k));
        await select([userTurn("check slack")]);
        expect(rank.mock.calls).toEqual(k ? [[tagged("check slack"), slackTools, k]] : []);
        expect(selection.names.size).toBe(saved + Math.min(k, slackNames.length));
        expect(warn).toHaveBeenCalledTimes(warned ? 1 : 0);
    });
});
describe("selection review invariants", () => {
    const user = (text) => ({ role: "user", content: `<user_message>${text}</user_message>` });
    it.each([1, 2, 7])("does not rank a saved message again with window %s", async (searchTurns) => {
        const rank = vi.fn(async () => [names[1]]);
        const persist = vi.fn(async () => { });
        const selection = new McpToolSelection([names[0]], persist, rank, 0, 0);
        await selection.initialize(tools, { initialK: 1, searchTurns }, "search", [user("same")]);
        expect(rank).not.toHaveBeenCalled();
        await selection.initialize(tools, { initialK: 1, searchTurns }, "search", [user("same"), user("same")]);
        expect(rank).toHaveBeenCalledTimes(searchTurns === 1 ? 0 : 1);
    });
    it("keeps a legacy restored selection when searchTurns is 1", async () => {
        const rank = vi.fn(async () => [names[1]]);
        const selection = new McpToolSelection([names[0]], async () => { }, rank);
        await selection.initialize(tools, { initialK: 1, searchTurns: 1 }, "search", [user("search")]);
        expect(rank).not.toHaveBeenCalled();
        expect([...selection.names]).toEqual([names[0]]);
    });
    it.each([false, true])("discards a rank across reset (supplement %s)", async (supplement) => {
        let release;
        const rank = vi.fn(() => new Promise((resolve) => {
            release = resolve;
        }));
        const persist = vi.fn(async () => { });
        const selection = new McpToolSelection(supplement ? [names[0]] : undefined, persist, rank);
        const pending = selection.initialize(tools, limits(1), "search", [user("search")]);
        selection.reset();
        release([names[1]]);
        await pending;
        expect([...selection.names]).toEqual([]);
        expect(selection.initialized).toBe(false);
        expect(selection.lastRankedMessage).toBe(-1);
        expect(persist).not.toHaveBeenCalled();
        rank.mockResolvedValue([names[0]]);
        await selection.initialize(tools, limits(1), "search", [user("search")]);
        expect(rank.mock.calls.at(-1)).toEqual(["<user_message>search</user_message>", tools, 1]);
        expect(persist).toHaveBeenCalledTimes(1);
    });
    // McpRankCursor EpochGuard (PR 2323 discussion_r4835874572): a rewind discards a pending rank.
    it("discards a rank that finishes after a rewind removes its message", async () => {
        let release;
        const rank = vi.fn(() => new Promise((resolve) => {
            release = resolve;
        }));
        const persist = vi.fn(async () => { });
        const selection = new McpToolSelection([names[0]], persist, rank);
        const pending = selection.initialize(tools, limits(1), "search", [user("old")]);
        selection.replaceHistory(1, 0);
        release([names[1]]);
        await pending;
        expect([...selection.names]).toEqual([names[0]]);
        expect(selection.lastRankedMessage).toBe(-1);
        expect(persist).not.toHaveBeenCalled();
        rank.mockResolvedValue([]);
        await selection.initialize(tools, limits(1), "search", [user("new")]);
        expect(rank.mock.calls.at(-1)).toEqual(["<user_message>new</user_message>", [tools[1]], 7]);
    });
    it.each([52, 58, 59, 60])("counts recovered names before ranking at size %s", async (size) => {
        vi.spyOn(console, "warn").mockImplementation(() => { });
        const saved = [names[0], ...Array.from({ length: size - 1 }, (_, i) => `mcp--other--t${i}`)];
        const third = { ...tools[0], toolName: "c" };
        const rank = vi.fn(async (_query, _scope, k) => ["mcp--catalog--c"].slice(0, k));
        const selection = new McpToolSelection(saved, async () => { }, rank);
        const history = [
            user("search"),
            { role: "assistant", content: [{ type: "tool_use", id: "used", name: names[1], input: {} }] },
        ];
        await selection.initialize([...tools, third], limits(1), "search", history);
        expect(selection.names.size).toBeLessThanOrEqual(Math.max(60, size + 1));
        expect(selection.names.has(names[1])).toBe(true);
        if (size < 59)
            expect(rank).toHaveBeenCalledWith("<user_message>search</user_message>", [third], Math.min(7, 59 - size));
        else
            expect(rank).not.toHaveBeenCalled();
    });
});
describe("mcp_load", () => {
    const jira = Array.from({ length: 70 }, (_, i) => ({
        serverName: "jira",
        toolName: `t${i}`,
        description: "jira",
    }));
    const slack = { serverName: "slack", toolName: "send", description: "slack\nsecond line" };
    const scope = [...jira, slack];
    const nameOf = (tool) => buildMcpToolName(tool.serverName, tool.toolName);
    const slackName = nameOf(slack);
    const byTopic = async (query, docs, k) => docs
        .filter((tool) => query.includes(tool.description.split("\n")[0]))
        .slice(0, k)
        .map(nameOf);
    const userTurn = (text) => ({
        role: "user",
        content: [{ type: "text", text: `<user_message>\n${text}\n</user_message>` }],
    });
    const limits = { initialK: 30, searchTurns: 7 };
    async function built(size, turns) {
        const history = Array.from({ length: turns }, () => userTurn("jira"));
        const rank = vi.fn(byTopic);
        const persist = vi.fn().mockResolvedValue(undefined);
        const selection = new McpToolSelection(jira.slice(0, size).map(nameOf), persist, rank, 0, turns - 1);
        await selection.initialize(scope, limits, "jira", history);
        return { rank, selection, persist, history };
    }
    // LoadReachable: the window and the cap do not limit a load.
    it.each([0, 59, 60, 70].flatMap((size) => [1, 7, 8].map((turns) => ({ size, turns }))))("attaches the requested tool with $size selected after $turns user messages", async ({ size, turns }) => {
        const { rank, selection, persist } = await built(size, turns);
        expect(rank).not.toHaveBeenCalled();
        const first = await selection.load("slack", 10);
        expect(first).toEqual([{ name: slackName, description: slack.description, added: true }]);
        expect(selection.names.size).toBe(size + 1);
        expect(rank.mock.calls[0][1]).toEqual(scope.slice(size));
        const again = await selection.load("slack", 10);
        expect(again).toEqual([{ name: slackName, description: slack.description, added: false }]);
        expect(selection.names.size).toBe(size + 1);
        expect(persist).toHaveBeenCalledTimes(1);
        expect(selection.lastRankedMessage).toBe(turns - 1);
    });
    it("leaves the next user message its supplemental rank", async () => {
        const { rank, selection, history } = await built(30, 1);
        await selection.load("slack", 10);
        await selection.initialize(scope, limits, "jira", [...history, userTurn("jira again")]);
        expect(rank).toHaveBeenCalledTimes(2);
        expect(rank.mock.calls[1][2]).toBe(7);
        expect(selection.lastRankedMessage).toBe(1);
    });
    it("returns undefined before the first gated build", async () => {
        const rank = vi.fn(byTopic);
        const selection = new McpToolSelection(undefined, vi.fn(), rank);
        expect(await selection.load("slack", 10)).toBeUndefined();
        expect(rank).not.toHaveBeenCalled();
    });
    it("returns undefined after a reset until the next build", async () => {
        const { rank, selection, persist } = await built(0, 1);
        selection.reset();
        expect(await selection.load("slack", 10)).toBeUndefined();
        expect(rank).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
        expect(selection.names.size).toBe(0);
    });
    it("ignores ranked names outside the scope", async () => {
        const selection = new McpToolSelection([], vi.fn().mockResolvedValue(undefined), async () => [
            "mcp--gone--tool",
            slackName,
        ]);
        await selection.initialize(scope, limits, "jira", []);
        expect((await selection.load("slack", 10))?.map((match) => match.name)).toEqual([slackName]);
        expect(selection.names.has("mcp--gone--tool")).toBe(false);
    });
    it("discards a load that completes after a reset", async () => {
        const persist = vi.fn().mockResolvedValue(undefined);
        let finish;
        const deferred = new McpToolSelection([], persist, () => new Promise((resolve) => {
            finish = resolve;
        }));
        await deferred.initialize(scope, limits, "jira", []);
        const load = deferred.load("slack", 10);
        await vi.waitFor(() => expect(finish).toBeDefined());
        deferred.reset();
        finish([slackName]);
        expect(await load).toBeUndefined();
        expect([...deferred.names]).toEqual([]);
        expect(persist).not.toHaveBeenCalled();
    });
    // LoadReported: a result lists only names that the selection holds.
    it.each([
        { resetDuringSave: false, expected: [slackName] },
        { resetDuringSave: true, expected: undefined },
    ])("reports the load when resetDuringSave is $resetDuringSave", async ({ resetDuringSave, expected }) => {
        const persist = vi.fn(async () => {
            if (resetDuringSave)
                selection.reset();
        });
        const selection = new McpToolSelection([], persist, byTopic);
        await selection.initialize(scope, limits, "jira", []);
        const result = await selection.load("slack", 10);
        expect(result?.map((match) => match.name)).toEqual(expected);
        expect(persist).toHaveBeenCalledTimes(1);
        if (result)
            for (const match of result)
                expect(selection.names.has(match.name)).toBe(true);
    });
    it("waits for a pending selection before it ranks", async () => {
        const order = [];
        let finish;
        const persist = vi.fn().mockResolvedValue(undefined);
        const selection = new McpToolSelection(undefined, persist, async (query, docs, k) => {
            order.push(query);
            if (query === "jira")
                return new Promise((resolve) => (finish = resolve));
            return byTopic(query, docs, k);
        });
        const build = selection.initialize(scope, limits, "jira", []);
        const load = selection.load("slack", 10);
        await vi.waitFor(() => expect(finish).toBeDefined());
        expect(order).toEqual(["jira"]);
        finish([nameOf(jira[0])]);
        await build;
        expect((await load)?.map((match) => match.name)).toEqual([slackName]);
        expect(order).toEqual(["jira", "slack"]);
    });
    // LoadAddsNew: attached tools do not take the slots of a relevant tool that is not attached.
    it.each([1, 2, 3].flatMap((k) => [0, 1, 2, 3].map((attached) => ({ k, attached }))))("attaches a new relevant tool with k $k and $attached of 4 relevant tools attached", async ({ k, attached }) => {
        const relevant = jira.slice(0, 4);
        const attachedFirst = async (_query, docs, limit) => docs
            .filter((tool) => relevant.includes(tool))
            .slice(0, limit)
            .map(nameOf);
        const selection = new McpToolSelection(relevant.slice(0, attached).map(nameOf), vi.fn().mockResolvedValue(undefined), attachedFirst, 0, 0);
        await selection.initialize(scope, limits, "jira", [userTurn("jira")]);
        const expected = relevant
            .slice(attached, attached + k)
            .map((tool) => ({ name: nameOf(tool), description: tool.description, added: true }));
        expect(await selection.load("jira", k)).toEqual(expected);
    });
    it("attaches the next relevant tool when the same query loads again", async () => {
        const relevant = jira.slice(0, 2);
        const attachedFirst = async (_query, docs, limit) => docs
            .filter((tool) => relevant.includes(tool))
            .slice(0, limit)
            .map(nameOf);
        const selection = new McpToolSelection([], vi.fn().mockResolvedValue(undefined), attachedFirst, 0, 0);
        await selection.initialize(scope, limits, "jira", [userTurn("jira")]);
        const added = (tool) => [{ name: nameOf(tool), description: tool.description, added: true }];
        expect(await selection.load("jira", 1)).toEqual(added(relevant[0]));
        expect(await selection.load("jira", 1)).toEqual(added(relevant[1]));
    });
    it("reports the attached matches when every relevant tool is attached", async () => {
        const selection = new McpToolSelection([slackName], vi.fn().mockResolvedValue(undefined), byTopic, 0, 0);
        await selection.initialize(scope, limits, "jira", [userTurn("jira")]);
        expect(await selection.load("slack", 2)).toEqual([
            { name: slackName, description: slack.description, added: false },
        ]);
    });
});
//# sourceMappingURL=mcpToolSelection.spec.js.map