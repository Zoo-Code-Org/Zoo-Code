import { formatResponse } from "../prompts/responses";
import { BaseTool } from "./BaseTool";
const MAX_HTML_CHARS = 64 * 1024;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 640;
const DEFAULT_HEIGHT = 300;
function clampHeight(raw) {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return DEFAULT_HEIGHT;
    }
    return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.floor(raw)));
}
export class RenderWidgetTool extends BaseTool {
    name = "render_widget";
    async execute(params, task, callbacks) {
        const { title, html, height } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            const cleanTitle = title?.trim();
            const cleanHtml = html?.trim();
            if (!cleanTitle) {
                task.consecutiveMistakeCount++;
                task.recordToolError("render_widget");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("render_widget", "title"));
                return;
            }
            if (!cleanHtml) {
                task.consecutiveMistakeCount++;
                task.recordToolError("render_widget");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("render_widget", "html"));
                return;
            }
            if (cleanHtml.length > MAX_HTML_CHARS) {
                task.recordToolError("render_widget");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError(`Widget HTML exceeds maximum allowed size (${MAX_HTML_CHARS} chars).`));
                return;
            }
            task.consecutiveMistakeCount = 0;
            const payload = {
                tool: "renderWidget",
                planTitle: cleanTitle,
                content: cleanHtml,
                widgetHeight: clampHeight(height),
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            pushToolResult(`Rendered interactive widget "${cleanTitle}" cleanly in chat.`);
        }
        catch (error) {
            task.recordToolError("render_widget");
            task.didToolFailInCurrentTurn = true;
            await handleError("rendering interactive widget", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "renderWidget",
            planTitle: block.nativeArgs?.title ?? block.params.title ?? "",
            content: block.nativeArgs?.html ?? block.params.html ?? "",
            widgetHeight: clampHeight(block.nativeArgs?.height ?? undefined),
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const renderWidgetTool = new RenderWidgetTool();
//# sourceMappingURL=RenderWidgetTool.js.map