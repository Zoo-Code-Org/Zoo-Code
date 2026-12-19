import { decodeHtmlEntities, fetchSafeUrl } from "../../services/network/ssrfGuard";
import { BaseTool } from "./BaseTool";
function clampMaxResults(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) {
        return 5;
    }
    return Math.max(1, Math.min(10, Math.floor(val)));
}
function stripTags(html) {
    return decodeHtmlEntities(html
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim());
}
function unwrapDuckDuckGoRedirect(rawHref) {
    const cleaned = decodeHtmlEntities(rawHref);
    try {
        const parsed = new URL(cleaned, "https://html.duckduckgo.com");
        const uddg = parsed.searchParams.get("uddg");
        if (uddg) {
            return uddg;
        }
        return parsed.toString();
    }
    catch {
        return cleaned;
    }
}
export function parseDuckDuckGoHtmlResults(html, maxResults) {
    const results = [];
    const linkRegex = /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/gi;
    const matches = [];
    let m;
    while ((m = linkRegex.exec(html)) !== null) {
        matches.push({
            index: m.index,
            href: unwrapDuckDuckGoRedirect(m[1]),
            title: stripTags(m[2]),
        });
    }
    const snippets = [];
    while ((m = snippetRegex.exec(html)) !== null) {
        snippets.push({
            index: m.index,
            text: stripTags(m[1]),
        });
    }
    for (let i = 0; i < matches.length && results.length < maxResults; i++) {
        const cur = matches[i];
        const nextIndex = i + 1 < matches.length ? matches[i + 1].index : Number.POSITIVE_INFINITY;
        if (!cur.title || !cur.href.startsWith("http")) {
            continue;
        }
        const snippet = snippets.find((s) => s.index > cur.index && s.index < nextIndex)?.text ?? "";
        results.push({
            title: cur.title,
            url: cur.href,
            snippet,
        });
    }
    return results;
}
export async function executeWebSearch(query, options = {}) {
    const limit = clampMaxResults(options.maxResults);
    const provider = options.provider ?? "duckduckgo";
    const apiKey = options.apiKey?.trim();
    if (provider === "tavily" && apiKey) {
        const res = await fetchSafeUrl("https://api.tavily.com/search", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                api_key: apiKey,
                query,
                max_results: limit,
                include_answer: false,
            }),
            fetchFn: options.fetchFn,
        });
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`Tavily search failed (HTTP ${res.status}): ${res.body.slice(0, 300)}`);
        }
        const parsed = JSON.parse(res.body);
        const results = (parsed.results ?? [])
            .slice(0, limit)
            .filter((r) => r.url)
            .map((r) => ({
            title: r.title?.trim() || r.url,
            url: r.url,
            snippet: (r.content ?? "").trim(),
        }));
        return { provider: "tavily", results };
    }
    if (provider === "brave" && apiKey) {
        const endpoint = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
        const res = await fetchSafeUrl(endpoint, {
            headers: {
                Accept: "application/json",
                "X-Subscription-Token": apiKey,
            },
            fetchFn: options.fetchFn,
        });
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`Brave search failed (HTTP ${res.status}): ${res.body.slice(0, 300)}`);
        }
        const parsed = JSON.parse(res.body);
        const results = (parsed.web?.results ?? [])
            .slice(0, limit)
            .filter((r) => r.url)
            .map((r) => ({
            title: r.title?.trim() || r.url,
            url: r.url,
            snippet: (r.description ?? "").trim(),
        }));
        return { provider: "brave", results };
    }
    const note = provider !== "duckduckgo" && !apiKey
        ? `No API key configured for ${provider}; fell back to DuckDuckGo.`
        : undefined;
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetchSafeUrl(ddgUrl, { fetchFn: options.fetchFn });
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`DuckDuckGo search failed (HTTP ${res.status})`);
    }
    return {
        provider: "duckduckgo",
        results: parseDuckDuckGoHtmlResults(res.body, limit),
        note,
    };
}
export class WebSearchTool extends BaseTool {
    name = "web_search";
    async execute(params, task, callbacks) {
        const { query, max_results } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            if (!query || !query.trim()) {
                task.consecutiveMistakeCount++;
                task.recordToolError("web_search");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("web_search", "query"));
                return;
            }
            const trimmedQuery = query.trim();
            const payload = {
                tool: "webSearch",
                query: trimmedQuery,
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            const provider = task.providerRef.deref();
            const state = await provider?.getState();
            const searchOut = await executeWebSearch(trimmedQuery, {
                provider: state?.webSearchProvider,
                apiKey: state?.webSearchApiKey,
                maxResults: max_results,
            });
            if (searchOut.results.length === 0) {
                pushToolResult(`${searchOut.note ? `${searchOut.note}\n\n` : ""}No search results found via ${searchOut.provider} for query: ${trimmedQuery}`);
                return;
            }
            const formatted = searchOut.results
                .map((r, idx) => `${idx + 1}. **${r.title}**\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
                .join("\n\n");
            pushToolResult(`${searchOut.note ? `${searchOut.note}\n\n` : ""}Web search results (${searchOut.provider}) for "${trimmedQuery}":\n\n${formatted}`);
        }
        catch (error) {
            task.recordToolError("web_search");
            task.didToolFailInCurrentTurn = true;
            await handleError("searching web", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "webSearch",
            query: block.nativeArgs?.query ?? block.params.query ?? "",
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const webSearchTool = new WebSearchTool();
//# sourceMappingURL=WebSearchTool.js.map