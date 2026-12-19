import { describe, expect, it } from "vitest";
import { Bm25Ranker } from "../Bm25Ranker";
import { jiraTools, searchTickets } from "./fixtures/jiraTools";
const tool = (serverName, toolName, description) => ({
    serverName,
    toolName,
    description,
});
describe("Bm25Ranker", () => {
    it("ranks matching MCP tools by BM25 relevance", () => {
        const items = [
            tool("postgres", "query", "Send data and query a Postgres database"),
            tool("jira", "createIssue", "Send messages and create Jira issues"),
            tool("slack", "postMessage", "Send a Slack message"),
        ];
        expect(new Bm25Ranker().rank("send slack message", items, 3)).toEqual([items[2], items[1], items[0]]);
    });
    it("returns an empty result for empty queries, empty items, and no matches", () => {
        const ranker = new Bm25Ranker();
        const items = [tool("slack", "postMessage", "Send a message")];
        expect(ranker.rank("   ", items, 10)).toEqual([]);
        expect(ranker.rank("message", [], 10)).toEqual([]);
        expect(ranker.rank("unrelated", items, 10)).toEqual([]);
    });
    it("truncates results to the requested top-k", () => {
        const items = [
            tool("one", "search", "Search records"),
            tool("two", "search", "Search records"),
            tool("three", "search", "Search records"),
        ];
        expect(new Bm25Ranker().rank("search", items, 2)).toEqual(items.slice(0, 2));
        expect(new Bm25Ranker().rank("search", items, 0)).toEqual([]);
    });
    it("preserves input order for equal scores", () => {
        const items = [tool("first", "lookup", "Find a record"), tool("second", "lookup", "Find a record")];
        expect(new Bm25Ranker().rank("record", items, 10)).toEqual(items);
    });
    it("tokenizes case-insensitively around punctuation", () => {
        const matching = tool("Slack-Server", "POST.Message", "Send a message");
        const nonMatching = tool("calendar", "createEvent", "Create a calendar event");
        expect(new Bm25Ranker().rank("SLACK post message", [nonMatching, matching], 10)).toEqual([matching]);
    });
    it("splits underscore-separated tool names into separate terms", () => {
        const matching = tool("github", "create_issue", "Open a ticket");
        const nonMatching = tool("calendar", "list_events", "Show upcoming events");
        expect(new Bm25Ranker().rank("create issue", [nonMatching, matching], 10)).toEqual([matching]);
    });
    it("preserves Unicode letters and numbers in tokens", () => {
        const russian = tool("погода-сервер", "прогноз", "Прогноз погоды");
        const arabic = tool("أدوات", "مقياس", "يدعم ٣ بروتوكولات");
        expect(new Bm25Ranker().rank("погода", [arabic, russian], 10)).toEqual([russian]);
        expect(new Bm25Ranker().rank("٣", [russian, arabic], 10)).toEqual([arabic]);
    });
    it("matches composed and decomposed forms of the same accented character", () => {
        const decomposed = tool("café", "menu", "Liste du café");
        const composed = tool("café", "menu", "Menu");
        const other = tool("calendar", "events", "Show events");
        expect(new Bm25Ranker().rank("café", [other, decomposed], 10)).toEqual([decomposed]);
        expect(new Bm25Ranker().rank("café", [other, composed], 10)).toEqual([composed]);
    });
    it("handles tools with empty descriptions", () => {
        const item = tool("GitHub", "listRepos", "");
        expect(new Bm25Ranker().rank("github repos", [item], 10)).toEqual([item]);
    });
    it.each([
        "jira_search_tickets",
        "load jira_search_tickets to list tickets",
        "mcp--mcplocker--jira_search_tickets",
        "mcp__mcplocker__jira_search_tickets",
    ])("ranks the tool that the query %j names first", (query) => {
        expect(new Bm25Ranker().rank(query, jiraTools, 2)[0]).toBe(searchTickets);
    });
    it("ranks a tool whose name matches the query above tools that only mention it", () => {
        const ranked = new Bm25Ranker().rank("search jira tickets", jiraTools, jiraTools.length).map((t) => t.toolName);
        const mentioners = jiraTools.filter((t) => !t.toolName.includes("search") && t.description.includes("jira_search_tickets"));
        expect(ranked).toContain("jira_search_tickets");
        expect(mentioners.length).toBeGreaterThan(2);
        for (const { toolName } of mentioners) {
            expect(ranked.indexOf("jira_search_tickets")).toBeLessThan(ranked.indexOf(toolName));
        }
    });
    it("does not let a prose word that equals a tool name outrank context", () => {
        const slackSearch = tool("slack", "search", "Search messages");
        expect(new Bm25Ranker().rank("search jira tickets", [slackSearch, searchTickets], 1)).toEqual([searchTickets]);
        expect(new Bm25Ranker().rank("mcp--slack--search", [searchTickets, slackSearch], 1)).toEqual([slackSearch]);
    });
    it.each(["mcp--slack--search", "mcp__slack__search"])("ranks only the tool of the server that the qualified name %j names first", (query) => {
        const slackSearch = tool("slack", "search", "Search messages");
        const bridgeSearch = tool("mcp-bridge", "search", "Search slack through mcp");
        expect(new Bm25Ranker().rank(query, [bridgeSearch, slackSearch], 1)).toEqual([slackSearch]);
    });
    it.each(["mcp--my__server--search", "mcp__my__server__search"])("ranks the tool of a server whose name contains __ first for %j", (query) => {
        const serverSearch = tool("my__server", "search", "Look up stored records by key in the local archive");
        const other = tool("mcp-my-server", "search", "Search my server");
        expect(new Bm25Ranker().rank("mcp my server search", [serverSearch, other], 1)).toEqual([other]);
        expect(new Bm25Ranker().rank(query, [other, serverSearch], 1)).toEqual([serverSearch]);
    });
    it.each([
        ["mcp--my__server--search", tool("my", "server__search", ""), tool("my__server", "search", "")],
        ["mcp--slack--search", tool("other", "mcp__slack__search", ""), tool("slack", "search", "")],
    ])("ranks the literal match of %j above a separator match", (query, separatorMatch, literalMatch) => {
        expect(new Bm25Ranker().rank(query, [separatorMatch, literalMatch], 2)).toEqual([literalMatch, separatorMatch]);
    });
    it("does not rank a tool first when the query only shares part of its name", () => {
        const items = [tool("jira", "get_ticket", "Get a ticket"), tool("jira", "get_ticket_history", "History")];
        expect(new Bm25Ranker().rank("get_ticket_history", items, 1)).toEqual([items[1]]);
        expect(new Bm25Ranker().rank("get_ticket", items, 1)).toEqual([items[0]]);
    });
    it("rebuilds only when the items array reference changes", () => {
        const items = [tool("slack", "send", "Send a message")];
        const ranker = new Bm25Ranker();
        ranker.rank("send", items, 10);
        items.push(tool("jira", "create", "Create an issue"));
        expect(ranker.rank("issue", items, 10)).toEqual([]);
        const newItems = items.slice();
        expect(ranker.rank("issue", newItems, 10)).toEqual([newItems[1]]);
    });
});
//# sourceMappingURL=Bm25Ranker.spec.js.map