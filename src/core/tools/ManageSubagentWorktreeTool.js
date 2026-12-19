import { formatResponse } from "../prompts/responses";
import { discardSubagentWorktree, getSubagentSessionState, mergeSubagentWorktree } from "../subagents/SubagentManager";
import { BaseTool } from "./BaseTool";
export class ManageSubagentWorktreeTool extends BaseTool {
    name = "manage_subagent_worktree";
    async execute(params, task, callbacks) {
        const { subagent_id, action } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            if (!subagent_id?.trim()) {
                task.consecutiveMistakeCount++;
                task.recordToolError("manage_subagent_worktree");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("manage_subagent_worktree", "subagent_id"));
                return;
            }
            if (action !== "merge" && action !== "discard") {
                task.consecutiveMistakeCount++;
                task.recordToolError("manage_subagent_worktree");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError("Invalid action: expected 'merge' or 'discard'."));
                return;
            }
            const subagentId = subagent_id.trim();
            const existing = getSubagentSessionState(task.taskId, subagentId);
            const payload = {
                tool: "manageSubagentWorktree",
                subagentId,
                action,
                ...(existing?.branch ? { description: existing.branch } : {}),
                ...(existing?.worktreePath ? { path: existing.worktreePath } : {}),
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            const result = action === "merge"
                ? await mergeSubagentWorktree({ parentTaskId: task.taskId, subagentId })
                : await discardSubagentWorktree({ parentTaskId: task.taskId, subagentId });
            if (!result.ok) {
                task.recordToolError("manage_subagent_worktree");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError(result.message));
                return;
            }
            await task.updateSubagentWorktreeResolution(subagentId, action === "merge" ? "merged" : "discarded");
            pushToolResult(formatResponse.toolResult(result.message));
        }
        catch (error) {
            task.recordToolError("manage_subagent_worktree");
            task.didToolFailInCurrentTurn = true;
            await handleError("managing subagent worktree", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "manageSubagentWorktree",
            subagentId: block.nativeArgs?.subagent_id ?? block.params.subagent_id ?? "",
            action: block.nativeArgs?.action ?? block.params.action,
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const manageSubagentWorktreeTool = new ManageSubagentWorktreeTool();
//# sourceMappingURL=ManageSubagentWorktreeTool.js.map