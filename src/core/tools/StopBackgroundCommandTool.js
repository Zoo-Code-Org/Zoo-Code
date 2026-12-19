import { formatResponse } from "../prompts/responses";
import { BackgroundCommandManager } from "../../services/command/BackgroundCommandManager";
import { BaseTool } from "./BaseTool";
export class StopBackgroundCommandTool extends BaseTool {
    name = "stop_background_command";
    async execute(params, task, callbacks) {
        const { process_id } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            const cleanId = process_id?.trim();
            if (!cleanId) {
                task.consecutiveMistakeCount++;
                task.recordToolError("stop_background_command");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("stop_background_command", "process_id"));
                return;
            }
            const payload = {
                tool: "stopBackgroundCommand",
                processId: cleanId,
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            const stopped = BackgroundCommandManager.getInstance().stop(task.taskId, cleanId);
            pushToolResult(formatResponse.toolResult(`Background process '${stopped.id}' stopped (status=${stopped.status}).`));
        }
        catch (error) {
            task.recordToolError("stop_background_command");
            task.didToolFailInCurrentTurn = true;
            await handleError("stopping background command", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "stopBackgroundCommand",
            processId: block.nativeArgs?.process_id ?? block.params.process_id ?? "",
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const stopBackgroundCommandTool = new StopBackgroundCommandTool();
//# sourceMappingURL=StopBackgroundCommandTool.js.map