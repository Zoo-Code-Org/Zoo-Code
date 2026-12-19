import { formatResponse } from "../prompts/responses";
import { ProjectMemoryService } from "../../services/memory/ProjectMemoryService";
import { BaseTool } from "./BaseTool";
export class MemorySaveTool extends BaseTool {
    name = "memory_save";
    async execute(params, task, callbacks) {
        const { action, category, content } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            const provider = task.providerRef.deref();
            const state = await provider?.getState();
            if (state?.autoMemoryEnabled === false) {
                pushToolResult(formatResponse.toolError("Project auto-memory is disabled in settings."));
                return;
            }
            if ((action === "save" || action === "delete") && (!content || !content.trim())) {
                task.consecutiveMistakeCount++;
                task.recordToolError("memory_save");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("memory_save", "content"));
                return;
            }
            const payload = {
                tool: "memorySave",
                action,
                memoryCategory: category ?? undefined,
                content: content?.trim(),
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            if (action === "list") {
                const entries = await ProjectMemoryService.readEntries(task.globalStoragePath, task.cwd);
                if (entries.length === 0) {
                    pushToolResult("No saved project memories for this workspace yet.");
                    return;
                }
                pushToolResult(entries.map((e) => `- [${e.id}] (${e.category}) ${e.content}`).join("\n"));
                return;
            }
            if (action === "delete") {
                const res = await ProjectMemoryService.deleteEntry({
                    globalStoragePath: task.globalStoragePath,
                    workspaceCwd: task.cwd,
                    idOrContent: content.trim(),
                });
                pushToolResult(res.removed
                    ? `Removed memory entry '${content.trim()}'. Remaining entries: ${res.total}.`
                    : `No memory entry matched '${content.trim()}'.`);
                return;
            }
            const saved = await ProjectMemoryService.saveEntry({
                globalStoragePath: task.globalStoragePath,
                workspaceCwd: task.cwd,
                category,
                content: content.trim(),
            });
            pushToolResult(`Saved project memory [${saved.entry.id}] (${saved.entry.category}): ${saved.entry.content}${saved.redacted ? " [sensitive patterns redacted]" : ""}`);
        }
        catch (error) {
            task.recordToolError("memory_save");
            task.didToolFailInCurrentTurn = true;
            await handleError("updating project memory", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "memorySave",
            action: block.nativeArgs?.action ?? block.params.action,
            content: block.nativeArgs?.content ?? block.params.content ?? undefined,
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const memorySaveTool = new MemorySaveTool();
//# sourceMappingURL=MemorySaveTool.js.map