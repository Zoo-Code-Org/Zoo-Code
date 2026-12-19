import { DEFAULT_BROWSER_SETTINGS } from "@roo-code/types";
import { validatePressKey } from "../../services/browser/BrowserSession";
import { formatResponse } from "../prompts/responses";
import { BaseTool } from "./BaseTool";
const SENSITIVE_QUERY_PARAM = /(token|key|secret|password|passwd|auth|signature|sig|apikey|api_key|code|session)/i;
function redactUrlForHistory(rawUrl) {
    if (!rawUrl) {
        return undefined;
    }
    try {
        const parsed = new URL(rawUrl);
        if (!parsed.search) {
            return rawUrl;
        }
        for (const key of parsed.searchParams.keys()) {
            if (SENSITIVE_QUERY_PARAM.test(key)) {
                parsed.searchParams.set(key, "•••");
            }
        }
        return parsed.toString();
    }
    catch {
        return rawUrl;
    }
}
function maskBrowserInputText(action, text) {
    if (!text) {
        return undefined;
    }
    if (action === "type" || action === "fill") {
        return `••• (${text.length} chars)`;
    }
    return text;
}
function toImageMediaType(raw) {
    switch (raw) {
        case "image/jpeg":
        case "image/png":
        case "image/gif":
        case "image/webp":
            return raw;
        default:
            return undefined;
    }
}
function formatBrowserToolPayload(action, params, result) {
    const safeUrl = redactUrlForHistory(result?.currentUrl ?? params.url);
    const safeText = maskBrowserInputText(action, params.text);
    const payload = {
        tool: "browserAction",
        action,
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(params.coordinate ? { coordinate: params.coordinate } : {}),
        ...(safeText ? { text: safeText } : {}),
        ...(result?.logs ? { logs: result.logs } : {}),
    };
    return JSON.stringify(payload);
}
function buildToolResultBlocks(action, result, supportsImages) {
    const lines = [`Browser action '${action}' executed.`];
    if (result.currentUrl) {
        lines.push(`Current URL: ${result.currentUrl}`);
    }
    if (result.currentMousePosition) {
        lines.push(`Mouse position: ${result.currentMousePosition}`);
    }
    if (result.logs) {
        lines.push(`Console / page logs:\n${result.logs}`);
    }
    else {
        lines.push("Console logs: (none)");
    }
    if (!result.screenshot || !supportsImages) {
        return lines.join("\n");
    }
    const match = result.screenshot.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    const mediaType = match ? toImageMediaType(match[1]) : undefined;
    if (!match || !mediaType) {
        return lines.join("\n");
    }
    return [
        { type: "text", text: lines.join("\n") },
        {
            type: "image",
            source: {
                type: "base64",
                media_type: mediaType,
                data: match[2],
            },
        },
    ];
}
export class BrowserActionTool extends BaseTool {
    name = "browser_action";
    async execute(params, task, callbacks) {
        const { action, url, coordinate, text } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        const provider = task.providerRef.deref();
        const state = await provider?.getState();
        if (state?.browserToolEnabled === false) {
            pushToolResult(formatResponse.toolError("Browser automation is currently disabled in settings. Enable it in Settings or from the composer '+' menu."));
            return;
        }
        if (!action) {
            task.consecutiveMistakeCount++;
            task.recordToolError("browser_action");
            pushToolResult(await task.sayAndCreateMissingParamError("browser_action", "action"));
            return;
        }
        if (action === "launch" && !url) {
            task.consecutiveMistakeCount++;
            task.recordToolError("browser_action");
            pushToolResult(await task.sayAndCreateMissingParamError("browser_action", "url"));
            return;
        }
        if ((action === "click" || action === "hover") && !coordinate) {
            task.consecutiveMistakeCount++;
            task.recordToolError("browser_action");
            pushToolResult(await task.sayAndCreateMissingParamError("browser_action", "coordinate"));
            return;
        }
        if ((action === "type" || action === "fill" || action === "press_key") && text == null) {
            task.consecutiveMistakeCount++;
            task.recordToolError("browser_action");
            pushToolResult(await task.sayAndCreateMissingParamError("browser_action", "text"));
            return;
        }
        if ((action === "type" || action === "press_key") && text === "") {
            task.consecutiveMistakeCount++;
            task.recordToolError("browser_action");
            pushToolResult(await task.sayAndCreateMissingParamError("browser_action", "text"));
            return;
        }
        if (action === "press_key") {
            try {
                validatePressKey(text);
            }
            catch (error) {
                task.consecutiveMistakeCount++;
                task.recordToolError("browser_action");
                pushToolResult(formatResponse.toolError(error instanceof Error ? error.message : String(error)));
                return;
            }
        }
        try {
            const didApprove = await askApproval("tool", formatBrowserToolPayload(action, { url, coordinate, text }));
            if (!didApprove) {
                return;
            }
            const session = task.getBrowserSession();
            let result;
            switch (action) {
                case "launch":
                    await session.launchBrowser({
                        headless: state?.browserHeadless ?? DEFAULT_BROWSER_SETTINGS.browserHeadless,
                        useSystemChrome: state?.browserUseSystemChrome ?? DEFAULT_BROWSER_SETTINGS.browserUseSystemChrome,
                        viewportSize: state?.browserViewportSize ?? DEFAULT_BROWSER_SETTINGS.browserViewportSize,
                    });
                    result = await session.navigateToUrl(url);
                    break;
                case "click":
                    result = await session.click(coordinate);
                    break;
                case "hover":
                    result = await session.hover(coordinate);
                    break;
                case "type":
                    result = await session.type(text);
                    break;
                case "fill":
                    result = await session.fill(text, coordinate ?? undefined);
                    break;
                case "press_key":
                    result = await session.pressKey(text);
                    break;
                case "wait":
                    result = await session.wait(text ?? undefined);
                    break;
                case "scroll_down":
                    result = await session.scrollDown();
                    break;
                case "scroll_up":
                    result = await session.scrollUp();
                    break;
                case "close":
                    result = await session.closeBrowser();
                    break;
                default:
                    pushToolResult(formatResponse.toolError(`Unsupported browser action: ${String(action)}`));
                    return;
            }
            task.consecutiveMistakeCount = 0;
            await task.say("tool", formatBrowserToolPayload(action, { url, coordinate, text }, result), result.screenshot ? [result.screenshot] : undefined);
            const modelInfo = task.api?.getModel()?.info;
            const supportsImages = modelInfo?.supportsImages ?? false;
            pushToolResult(buildToolResultBlocks(action, result, supportsImages));
        }
        catch (error) {
            await handleError(`executing browser_action (${action})`, error);
        }
    }
}
export const browserActionTool = new BrowserActionTool();
//# sourceMappingURL=BrowserActionTool.js.map