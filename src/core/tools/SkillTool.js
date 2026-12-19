import { formatResponse } from "../prompts/responses";
import { BaseTool } from "./BaseTool";
import { buildSkillApprovalMessage, buildSkillResult, resolveSkillContentForMode, } from "../../services/skills/skillInvocation";
export class SkillTool extends BaseTool {
    name = "skill";
    async execute(params, task, callbacks) {
        const { skill: skillName, args } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            // Validate skill name parameter
            if (!skillName) {
                task.consecutiveMistakeCount++;
                task.recordToolError("skill");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("skill", "skill"));
                return;
            }
            task.consecutiveMistakeCount = 0;
            // Get SkillsManager from provider
            const provider = task.providerRef.deref();
            const skillsManager = provider?.getSkillsManager();
            if (!skillsManager) {
                task.recordToolError("skill");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError("Skills Manager not available"));
                return;
            }
            // Resolve skills against the task's mode, not shared provider state.
            const currentMode = await task.getTaskMode();
            // Fetch skill content
            const skillContent = await resolveSkillContentForMode(skillsManager, skillName, currentMode);
            if (!skillContent) {
                // Get available skills for error message
                const availableSkills = skillsManager.getSkillsForMode(currentMode);
                const skillNames = availableSkills.map((s) => s.name);
                task.recordToolError("skill");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError(`Skill '${skillName}' not found. Available skills: ${skillNames.join(", ") || "(none)"}`));
                return;
            }
            // Build approval message
            const toolMessage = buildSkillApprovalMessage(skillName, args, skillContent);
            const didApprove = await askApproval("tool", toolMessage);
            if (!didApprove) {
                return;
            }
            pushToolResult(buildSkillResult(skillName, args, skillContent));
        }
        catch (error) {
            await handleError("executing skill", error);
        }
    }
    async handlePartial(task, block) {
        const skillName = block.params.skill;
        const args = block.params.args;
        const partialMessage = JSON.stringify({
            tool: "skill",
            skill: skillName,
            args: args,
        });
        await task.ask("tool", partialMessage, block.partial).catch(() => { });
    }
}
export const skillTool = new SkillTool();
//# sourceMappingURL=SkillTool.js.map