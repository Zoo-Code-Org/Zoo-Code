import { formatResponse } from "../prompts/responses";
import { getModeBySlug } from "../../shared/modes";
import { BaseTool } from "./BaseTool";
export class PresentPlanTool extends BaseTool {
    name = "present_plan";
    async execute(params, task, callbacks) {
        const { title, plan, target_mode } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            if (!title?.trim()) {
                task.consecutiveMistakeCount++;
                task.recordToolError("present_plan");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("present_plan", "title"));
                return;
            }
            if (!plan?.trim()) {
                task.consecutiveMistakeCount++;
                task.recordToolError("present_plan");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("present_plan", "plan"));
                return;
            }
            const cleanTitle = title.trim();
            const cleanPlan = plan.trim();
            const cleanTargetMode = target_mode?.trim() || undefined;
            const provider = task.providerRef.deref();
            const state = await provider?.getState();
            if (cleanTargetMode) {
                const targetModeConfig = getModeBySlug(cleanTargetMode, state?.customModes);
                if (!targetModeConfig) {
                    task.recordToolError("present_plan");
                    task.didToolFailInCurrentTurn = true;
                    pushToolResult(formatResponse.toolError(`Invalid target_mode '${cleanTargetMode}'.`));
                    return;
                }
            }
            task.consecutiveMistakeCount = 0;
            const payload = {
                tool: "presentPlan",
                planTitle: cleanTitle,
                content: cleanPlan,
                targetMode: cleanTargetMode,
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            let switchNote = "";
            if (cleanTargetMode) {
                const currentMode = await task.getTaskMode();
                if (currentMode !== cleanTargetMode) {
                    await provider?.handleModeSwitch(cleanTargetMode);
                    const targetModeConfig = getModeBySlug(cleanTargetMode, state?.customModes);
                    switchNote = ` Switched mode to '${targetModeConfig?.name ?? cleanTargetMode}'.`;
                }
            }
            pushToolResult(`Plan "${cleanTitle}" approved by the user.${switchNote} Proceed with implementation according to the approved plan.`);
        }
        catch (error) {
            task.recordToolError("present_plan");
            task.didToolFailInCurrentTurn = true;
            await handleError("presenting plan", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "presentPlan",
            planTitle: block.nativeArgs?.title ?? block.params.title ?? "",
            content: block.nativeArgs?.plan ?? block.params.plan ?? "",
            targetMode: block.nativeArgs?.target_mode ?? block.params.target_mode ?? undefined,
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const presentPlanTool = new PresentPlanTool();
//# sourceMappingURL=PresentPlanTool.js.map