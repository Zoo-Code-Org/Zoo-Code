import { formatResponse } from "../prompts/responses";
import { extractHtmlTitle, fetchSafeUrl, htmlToReadableText } from "../../services/network/ssrfGuard";
import { BaseTool } from "./BaseTool";
const DEFAULT_MAX_CHARS = 24_000;
const HARD_MAX_CHARS = 60_000;
function clampMaxChars(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return DEFAULT_MAX_CHARS;
    }
    return Math.max(500, Math.min(HARD_MAX_CHARS, Math.floor(value)));
}
export async function executeFetchUrl(url, options = {}) {
    const limit = clampMaxChars(options.maxChars);
    const result = await fetchSafeUrl(url, { fetchFn: options.fetchFn });
    const isHtml = /text\/html|application\/xhtml\+xml/i.test(result.contentType);
    const title = isHtml ? extractHtmlTitle(result.body) : undefined;
    const extracted = isHtml && !options.raw ? htmlToReadableText(result.body) : result.body;
    const truncated = result.truncated || extracted.length > limit;
    const content = extracted.length > limit ? extracted.slice(0, limit) : extracted;
    return {
        finalUrl: result.finalUrl,
        status: result.status,
        contentType: result.contentType,
        title,
        content,
        truncated,
    };
}
export class FetchUrlTool extends BaseTool {
    name = "fetch_url";
    async execute(params, task, callbacks) {
        const { url, max_chars, raw } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            if (!url || !url.trim()) {
                task.consecutiveMistakeCount++;
                task.recordToolError("fetch_url");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("fetch_url", "url"));
                return;
            }
            const trimmedUrl = url.trim();
            const payload = {
                tool: "fetchUrl",
                url: trimmedUrl,
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            const fetched = await executeFetchUrl(trimmedUrl, { maxChars: max_chars, raw });
            if (fetched.status >= 400) {
                pushToolResult(`URL: ${fetched.finalUrl}\nHTTP Status: ${fetched.status}\n\n${fetched.content || "(empty response)"}`);
                return;
            }
            const headerLines = [
                `URL: ${fetched.finalUrl}`,
                ...(fetched.title ? [`Title: ${fetched.title}`] : []),
                `Content-Type: ${fetched.contentType}`,
                ...(fetched.truncated ? [`[Truncated to ${fetched.content.length} chars]`] : []),
            ];
            pushToolResult(`${headerLines.join("\n")}\n\n${fetched.content || "(empty page)"}`);
        }
        catch (error) {
            task.recordToolError("fetch_url");
            task.didToolFailInCurrentTurn = true;
            await handleError("fetching URL", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "fetchUrl",
            url: block.nativeArgs?.url ?? block.params.url ?? "",
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const fetchUrlTool = new FetchUrlTool();
export { formatResponse };
//# sourceMappingURL=FetchUrlTool.js.map